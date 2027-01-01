"""Attachments on queued messages: real SQLite, files and orchestrator, isolated native HTTP."""
import asyncio
import json
import logging
import os
import sqlite3
import time
from contextlib import closing

import httpx
import pytest

from backend.attachments import AttachmentError, AttachmentStore
from backend.hermes_client import GatewayClient, IntegrationUnavailable
from backend.orchestration import Orchestrator
from backend.runs import RunConflict, RunJournal
from test_message_queue import Bench, QueueGateway, live
from test_native_compression_admission import native_catalog, native_row
from test_orchestration import USER, until
from test_auth import BASE
from test_file_attachments import add_file, add_photo
from test_message_queue_routes import QUEUE, add, upstream, wait
from test_photo_attachments import png_fixture
from test_steering import environment


DAY = 86400
PHOTOS = {'version': 1, 'max_images': 4, 'max_image_bytes': 2 * 1024 * 1024,
          'max_request_bytes': 20_000_000, 'private_persistence': True}


class NativeGateway(QueueGateway, GatewayClient):
    """The real client builds and checks each request. Only the HTTP behind it is synthetic."""
    def __init__(self):
        GatewayClient.__init__(self, 'http://127.0.0.1:8642', 'synthetic-token', True,
                               transport=httpx.MockTransport(lambda request: httpx.Response(500)))
        QueueGateway.__init__(self)
        self.photos, self.probes, self.payloads = PHOTOS, 0, []

    async def start(self, session_id, text, history=None, **options):
        if self.building is not None:
            await self.building(text)
        return await GatewayClient.start(self, session_id, text, history, **options)

    async def request(self, method, path, **kwargs):
        if path == '/v1/capabilities':
            self.probes += 1
            if isinstance(self.photos, Exception):
                raise self.photos
            return {'mobile_photos': self.photos} if self.photos else {}
        if (method, path) != ('POST', '/v1/runs'):
            return await QueueGateway.request(self, method, path, **kwargs)
        payload = json.loads(kwargs['content'])
        text = payload['input'] if isinstance(payload['input'], str) else payload['input'][0]['content'][0]['text']
        if self.sending is not None:
            await self.sending(text)
        self.payloads.append(payload)
        return await QueueGateway.start(self, payload['session_id'], text)

    def sent(self, number=-1):
        """The text, and the pictures beside it, of one request."""
        content = self.payloads[number]['input']
        if isinstance(content, str):
            return content, []
        return content[0]['content'][0]['text'], [part['image_url']['url'] for part in content[0]['content'][1:]]


class AttachmentBench(Bench):
    def __init__(self, tmp_path, catalog):
        self.keys = 0
        super().__init__(tmp_path, catalog)
        self.gateway = NativeGateway()
        self.runtime = self.boot()

    def boot(self, gateway=None):
        journal = RunJournal(self.path)
        self.store = AttachmentStore(self.path, self.path.parent / 'attachments', min_free_bytes=0)
        runtime = Orchestrator(journal, gateway or self.gateway, self.catalog, history_loader=self.history,
                               attachments=self.store, photo_policy=self.store.photo_policy)
        runtime.recovery_interval = .01
        self.open.append(runtime)
        return runtime

    async def file(self, name='report.pdf', data=b'%PDF synthetic', sid='chat', user=USER):
        async def chunks():
            yield data
        self.keys += 1
        return (await self.store.upload_file(user, sid, f'upload-{self.keys}', name, chunks()))['id']

    async def photo(self, seed=0, sid='chat', user=USER):
        async def chunks():
            yield png_fixture(seed)
        self.keys += 1
        return (await self.store.upload(user, sid, f'upload-{self.keys}', chunks()))['id']

    def row(self, attachment_id):
        return self.rows('SELECT * FROM attachments WHERE id=?', (attachment_id,))[0]

    def states(self, *ids):
        return [self.row(attachment_id)['state'] for attachment_id in ids]

    def stored(self):
        return sorted(path.name for folder in (self.store.files, self.store.objects) for path in folder.iterdir())

    def used(self):
        with self.store.connection() as db:
            return self.store._usage(db)

    def sweep(self, now=None):
        """The normal cleanup, until nothing more is due."""
        for _ in range(4):
            self.store.cleanup(limit=256, now=now, rescan=True)


@pytest.fixture
def bench(tmp_path, native_catalog):
    for sid in ('chat', 'other'):
        native_row(native_catalog, sid)
    return AttachmentBench(tmp_path, native_catalog)


def queue_rows(bench, item_id, ids, *, same=lambda *_: True, user=USER):
    with bench.store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        bench.store.queue(db, user, item_id, ids, same)
        db.commit()


# -- storage: the state 'queued' ------------------------------------------------

@pytest.mark.asyncio
async def test_a_queued_attachment_never_expires_and_counts_in_the_quota(bench):
    photo, file = await bench.photo(), await bench.file(data=b'x' * 5000)
    used = bench.used()
    queue_rows(bench, 'item', [photo, file])
    assert [(row['state'], row['queue_item'], row['position'], row['run_id']) for row in map(bench.row, (photo, file))] == [
        ('queued', 'item', 0, None), ('queued', 'item', 1, None)]
    with closing(sqlite3.connect(bench.path)) as c, c:
        c.execute('UPDATE attachments SET created_at=1,expires_at=2,metadata_expires_at=3')
    bench.sweep()
    bench.sweep(now=time.time() + 400 * DAY)
    assert bench.states(photo, file) == ['queued', 'queued']
    assert len(bench.stored()) == 2 and bench.used() == used
    # The owner can still look at them, for the small picture and the download.
    for opened in (bench.store.open_image(USER, 'chat', photo), bench.store.open_file(USER, 'chat', file)):
        os.close(opened[0])
    assert bench.store.metadata(USER, 'chat', photo)['status'] == 'queued'


@pytest.mark.asyncio
async def test_an_attachment_belongs_to_one_message_only(bench):
    first, second, sent = await bench.file('a.txt'), await bench.file('b.txt'), await bench.file('c.txt')
    queue_rows(bench, 'item', [first])
    for other in ([first], [second, first]):
        with pytest.raises(AttachmentError, match='another message') as refused:
            queue_rows(bench, 'other item', other)
        assert refused.value.status == 409
    assert bench.states(first, second) == ['queued', 'pending'], 'a refusal takes none of them'
    run = await bench.runtime.submit(USER, dict(
        session_id='chat', input='x', idempotency_key='direct', attachments=[sent]))
    with pytest.raises(AttachmentError, match='another message'):
        queue_rows(bench, 'other item', [sent])
    # Nor can a direct message take what waits in the queue.
    with pytest.raises(AttachmentError, match='another message'):
        bench.store.prepare('owner', 'default', 'chat', [first])
    with pytest.raises(AttachmentError, match='another message'), bench.store.connection() as db:
        bench.store.bind(db, 'owner', 'default', 'chat', [first], run['id'])
    await bench.close()


@pytest.mark.asyncio
async def test_only_a_live_upload_of_this_user_and_chat_can_be_queued(bench):
    native_row(bench.catalog, 'third')
    good, late = await bench.file(), await bench.file('late.txt')
    elsewhere, foreign = await bench.file(sid='other'), await bench.file(user=dict(USER, id='stranger'))
    with closing(sqlite3.connect(bench.path)) as c, c:
        c.execute('UPDATE attachments SET expires_at=1 WHERE id=?', (late,))
    asked = []
    def same(*ids):
        asked.append(ids)
        return ids == ('chat',)
    for bad in (late, elsewhere, foreign, 'f' * 32, 'not an id'):
        with pytest.raises(AttachmentError, match='no longer available'):
            queue_rows(bench, 'item', [good, bad], same=same)
    assert ('other',) in asked and bench.states(good, late, elsewhere, foreign) == ['pending'] * 4


@pytest.mark.parametrize('kind', ['photo', 'file'])
@pytest.mark.asyncio
async def test_a_queued_attachment_cannot_be_deleted_on_its_own(bench, kind):
    attachment = await getattr(bench, kind)()
    queue_rows(bench, 'item', [attachment])
    with pytest.raises(AttachmentError, match='queued message') as refused:
        bench.store.release(USER, 'chat', attachment, kind)
    assert refused.value.status == 409 and bench.states(attachment) == ['queued'] and len(bench.stored()) == 1


@pytest.mark.asyncio
async def test_released_attachments_lose_their_files_only_in_the_cleanup(bench):
    photo, file, kept = await bench.photo(), await bench.file(), await bench.file('kept.txt')
    queue_rows(bench, 'item', [photo, file])
    queue_rows(bench, 'kept item', [kept])
    with bench.store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        bench.store.release_queued(db, [photo, file])
        db.rollback()
    bench.sweep()
    assert bench.states(photo, file) == ['queued', 'queued'] and len(bench.stored()) == 3, 'the caller took it back'
    with bench.store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        bench.store.release_queued(db, [photo, file])
        assert len(bench.stored()) == 3, 'no file goes while the caller can still undo this'
        db.commit()
    for attachment, opened in ((photo, bench.store.open_image), (file, bench.store.open_file)):
        with pytest.raises(AttachmentError) as gone:
            opened(USER, 'chat', attachment)
        assert gone.value.status == 410
    with pytest.raises(AttachmentError):
        queue_rows(bench, 'another item', [file])
    bench.sweep()
    assert bench.states(photo, file, kept) == ['expired', 'expired', 'queued']
    assert bench.stored() == [kept + '.txt'] and bench.used() == bench.row(kept)['size']
    # What is left of them goes at the normal time, not at once and not never.
    bench.sweep(now=time.time() + 29 * DAY)
    assert len(bench.rows('SELECT * FROM attachments')) == 3
    bench.sweep(now=time.time() + 31 * DAY)
    assert [row['id'] for row in bench.rows('SELECT id FROM attachments')] == [kept]


@pytest.mark.asyncio
async def test_a_queued_attachment_goes_to_the_run_of_its_item(bench):
    """Under any ID of the chat, in order, and kept for 30 days from the start of the run."""
    file, photo = await bench.file(sid='other'), await bench.photo()
    queue_rows(bench, 'item', [file, photo])
    with closing(sqlite3.connect(bench.path)) as c, c:
        c.execute('UPDATE attachments SET created_at=?,expires_at=?', (time.time() - 90 * DAY, time.time() - 89 * DAY))
    for item in ('other item', None):
        with pytest.raises(AttachmentError):
            bench.store.prepare('owner', 'default', 'chat', [file, photo], queue_item=item)
    photos, block = bench.store.prepare('owner', 'default', 'chat', [file, photo], queue_item='item')
    assert photos == [photo] and str(bench.store.files.resolve() / (file + '.pdf')) in block
    assert bench.store.run_image_sizes('owner', 'default', 'chat', photos, queue_item='item') == [
        ('image/png', bench.row(photo)['size'])]
    [image] = bench.store.queued_images('owner', 'default', 'item', photos)
    assert image['image_url']['url'].startswith('data:image/png;base64,')
    with pytest.raises(AttachmentError):
        bench.store.queued_images('owner', 'default', 'other item', photos)
    with bench.store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        with pytest.raises(AttachmentError):
            bench.store.bind(db, 'owner', 'default', 'chat', [file, photo], 'run', queue_item='other item')
        assert bench.store.bind(db, 'owner', 'default', 'chat', [file, photo], 'run', queue_item='item') == [file, photo]
        assert bench.store.run_attachment_ids(db, 'run') == [file, photo]
        db.commit()
    for row in (bench.row(file), bench.row(photo)):
        assert (row['state'], row['run_id'], row['queue_item']) == ('bound', 'run', None)
        assert abs(row['expires_at'] - time.time() - 30 * DAY) < 60
        assert row['metadata_expires_at'] > row['expires_at']


# -- the list: add, edit, remove, delete ------------------------------------------

def kept(bench, item_id):
    """What is stored for one item: the column older code reads, and this code's own table."""
    [item] = bench.rows('SELECT input,state FROM message_queue_items WHERE id=?', (item_id,))
    own = bench.rows('SELECT input,attachments FROM message_queue_contents WHERE item_id=?', (item_id,))
    return item['input'], *([(own[0]['input'], json.loads(own[0]['attachments']))] if own else [None])


def compress(bench, sid='chat', tip='tip'):
    with closing(sqlite3.connect(bench.catalog.profiles['default'] / 'state.db')) as c, c:
        c.execute("UPDATE sessions SET end_reason='compression' WHERE id=?", (sid,))
    native_row(bench.catalog, tip, sid)
    bench.tips[sid] = tip


def no_orphans(bench):
    """Every stored file has a row, and every row that waits has an item that waits."""
    names = {row['stored_name'] for row in bench.rows('SELECT stored_name FROM attachments')} - {None}
    assert set(bench.stored()) == names
    waiting = {row['id'] for row in bench.rows("SELECT id FROM message_queue_items WHERE state IN ('queued','sending')")}
    for row in bench.rows("SELECT queue_item FROM attachments WHERE state='queued'"):
        assert row['queue_item'] in waiting
    assert {row['item_id'] for row in bench.rows('SELECT item_id FROM message_queue_contents')} <= waiting
    assert bench.rows('SELECT run_id FROM run_file_blocks WHERE run_id NOT IN (SELECT id FROM runs)') == []
    assert bench.rows("SELECT id FROM attachments WHERE state='bound' AND run_id NOT IN (SELECT id FROM runs)") == []


@pytest.mark.asyncio
async def test_an_item_shows_its_attachments_and_hides_its_text_from_older_code(bench):
    file, photo = await bench.file('Report May.pdf', b'x' * 2048), await bench.photo()
    plain = (await bench.queue('only words'))['items'][0]
    item = (await bench.queue('look at these', attachments=[file, photo]))['items'][1]
    assert plain['attachments'] == [] and item['input'] == 'look at these'
    shown = [{key: entry.get(key) for key in ('id', 'kind', 'name', 'size', 'status', 'session_id')} for entry in item['attachments']]
    assert shown == [
        dict(id=file, kind='file', name='Report May.pdf', size=2048, status='queued', session_id='chat'),
        dict(id=photo, kind='photo', name=None, size=bench.row(photo)['size'], status='queued', session_id='chat')]
    assert str(bench.path.parent) not in json.dumps(item) and 'stored_name' not in json.dumps(item)
    assert kept(bench, item['id']) == ('', ('look at these', [file, photo]))
    assert kept(bench, plain['id']) == ('only words', None)
    assert bench.states(file, photo) == ['queued', 'queued']


@pytest.mark.asyncio
async def test_the_request_key_covers_the_attachments_also_after_they_moved(bench):
    import hashlib
    first, second = await bench.file('a.txt'), await bench.file('b.txt')
    accepted = await bench.queue('two', key='same', attachments=[first, second])
    again = await bench.queue('two', key='same', attachments=[first, second])
    assert [item['id'] for item in again['items']] == [item['id'] for item in accepted['items']]
    for other in ([second, first], [first], []):
        with pytest.raises(RunConflict, match='already used'):
            await bench.queue('two', key='same', attachments=other)
    with pytest.raises(RunConflict, match='already used'):
        await bench.queue('two', key='same')
    # Keys from before this feature, and from messages without attachments, still match.
    await bench.queue('plain', key='plain')
    [row] = bench.rows("SELECT request_digest FROM message_queue_items WHERE request_key='plain'")
    assert row['request_digest'] == hashlib.sha256(
        json.dumps(['default', 'chat', 'plain', None, None]).encode()).hexdigest()
    assert len((await bench.queue('plain', key='plain', attachments=[]))['items']) == 2
    # Nothing that happens to the item later makes its request new.
    bench.runtime.queue_remove(USER, 'chat', accepted['items'][0]['id'], {'revision': 1})
    bench.sweep()
    assert [item['input'] for item in (await bench.queue('two', key='same', attachments=[first, second]))['items']] == ['plain']


@pytest.mark.parametrize('rival', ['queue', 'send'])
@pytest.mark.asyncio
async def test_two_messages_that_race_for_one_attachment_have_one_winner(bench, rival):
    shared, own = await bench.file('shared.txt'), await bench.file('own.txt')
    async def send():
        return await bench.runtime.submit(USER, dict(
            session_id='chat', input='direct', idempotency_key='direct', attachments=[shared]))
    results = await asyncio.gather(
        bench.queue('one', key='one', attachments=[own, shared]),
        bench.queue('two', key='two', attachments=[shared]) if rival == 'queue' else send(), return_exceptions=True)
    [refusal] = [result for result in results if isinstance(result, Exception)]
    assert isinstance(refusal, AttachmentError) and refusal.status == 409 and 'another message' in str(refusal)
    # The loser left nothing behind, and its other attachment is free again.
    messages = len(bench.rows()) + len(bench.rows('SELECT id FROM message_queue_items'))
    assert messages == 1 and bench.states(shared)[0] in ('queued', 'bound')
    if isinstance(results[0], Exception):
        assert bench.states(own) == ['pending']
    no_orphans(bench)
    await bench.close()


@pytest.mark.asyncio
async def test_a_bad_list_of_attachments_changes_nothing(bench):
    ids = [await bench.file(f'{number}.txt') for number in range(5)]
    item = (await bench.queue('two'))['items'][0]
    for bad in (ids, [ids[0], ids[0]], ['../etc'], [1], 'text', None, {}):
        with pytest.raises(ValueError):
            await bench.queue('bad', attachments=bad)
        with pytest.raises(ValueError):
            await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'two', 'revision': 1, 'attachments': bad})
    assert bench.texts() == ['two'] and bench.states(*ids) == ['pending'] * 5
    assert len((await bench.queue('four', attachments=ids[3::-1]))['items'][1]['attachments']) == 4


@pytest.mark.asyncio
async def test_a_full_queue_takes_no_attachment(bench):
    for number in range(20):
        await bench.queue(f'words {number}')
    file = await bench.file()
    with pytest.raises(RunConflict, match='full'):
        await bench.queue('one more', attachments=[file])
    assert bench.states(file) == ['pending']


@pytest.mark.asyncio
async def test_an_edit_gives_the_complete_new_list(bench):
    async def edit(revision, text='words', **change):
        view = await bench.runtime.queue_edit(USER, 'chat', item, {'input': text, 'revision': revision, **change})
        return [entry['id'] for entry in view['items'][0]['attachments']], view['items'][0]['revision'], view['items'][0]['input']
    a, b, c, d = [await bench.file(name + '.txt', name.encode() * 100) for name in 'abcd']
    item = (await bench.queue('words', attachments=[a, b]))['items'][0]['id']
    # Without a list they stay, and the old column stays empty.
    assert await edit(1, 'new words') == ([a, b], 2, 'new words')
    assert kept(bench, item) == ('', ('new words', [a, b]))
    assert await edit(2, attachments=[c, b, d]) == ([c, b, d], 3, 'words')
    # A repeat after a lost reply has what it asked for. Another device must look first.
    assert await edit(2, attachments=[c, b, d]) == ([c, b, d], 3, 'words')
    with pytest.raises(RunConflict, match='another device'):
        await edit(2, attachments=[b])
    used = bench.used()
    bench.sweep()
    assert bench.states(a) == ['expired'] and bench.used() == used - 100
    assert bench.states(b, c, d) == ['queued'] * 3 and len(bench.stored()) == 3
    assert await edit(3, attachments=[b, c]) == ([b, c], 4, 'words'), 'only the order and one less'
    # A refused list changes nothing at all.
    with pytest.raises(AttachmentError):
        await edit(4, 'other', attachments=[a])
    assert kept(bench, item) == ('', ('words', [b, c])) and bench.states(b, c) == ['queued', 'queued']
    # Without any it is an ordinary message, also for older code, and it can get some again.
    assert await edit(4, attachments=[]) == ([], 5, 'words')
    assert kept(bench, item) == ('words', None)
    e = await bench.photo()
    assert await edit(5, attachments=[e]) == ([e], 6, 'words')
    assert kept(bench, item) == ('', ('words', [e]))
    bench.sweep()
    assert len(bench.stored()) == 1
    no_orphans(bench)


@pytest.mark.asyncio
async def test_a_compressed_chat_takes_attachments_under_both_of_its_ids(bench):
    before = await bench.file('before.txt')
    item = (await bench.queue('two', attachments=[before]))['items'][0]['id']
    late = await bench.file('late.txt')
    compress(bench)
    native_row(bench.catalog, 'fork', 'chat', config={'_branched_from': 'chat'})
    after, forked = await bench.file('after.txt', sid='tip'), await bench.file('forked.txt', sid='fork')
    view = await bench.runtime.queue_edit(USER, 'tip', item, {'input': 'two', 'revision': 1, 'attachments': [after, before]})
    assert [(entry['id'], entry['session_id']) for entry in view['items'][0]['attachments']] == [(after, 'tip'), (before, 'chat')]
    assert len((await bench.queue('three', sid='tip', attachments=[late]))['items']) == 2
    with pytest.raises(AttachmentError):
        await bench.runtime.queue_edit(USER, 'tip', item, {'input': 'two', 'revision': 2, 'attachments': [forked]})
    assert bench.states(after, before, late, forked) == ['queued'] * 3 + ['pending']
    # Each can be read under the session that its entry names.
    for entry in view['items'][0]['attachments']:
        os.close(bench.store.open_file(USER, entry['session_id'], entry['id'])[0])


@pytest.mark.parametrize('way', ['remove', 'delete', 'older code deleted', 'older code removed', 'older code pruned'])
@pytest.mark.asyncio
async def test_attachments_of_a_message_that_is_gone_free_their_space(bench, way):
    from backend.session_deletion import SessionDeletion
    file, photo = await bench.file(data=b'x' * 9000), await bench.photo()
    other = await bench.file('other.txt', b'stays', sid='other')
    item = (await bench.queue('two', attachments=[file, photo]))['items'][0]['id']
    await bench.queue('elsewhere', sid='other', attachments=[other])
    if way == 'remove':
        assert bench.runtime.queue_remove(USER, 'chat', item, {'revision': 1})['items'] == []
        assert bench.runtime.queue_remove(USER, 'chat', item, {'revision': 1})['items'] == []
    elif way == 'delete':
        claim = bench.runtime.claim_deletion(USER, 'chat')
        SessionDeletion(bench.runtime.journal)._outcome(USER, claim['operation_id'], 'deleted', ['chat'])
    else:
        with closing(sqlite3.connect(bench.path)) as c, c:
            if way == 'older code deleted':
                c.execute("INSERT INTO session_deletions VALUES('owner','default','chat','op','deleted',1)")
            if way == 'older code removed':
                c.execute("UPDATE message_queue_items SET state='removed',input='' WHERE id=?", (item,))
            if way == 'older code pruned':
                c.execute('DELETE FROM message_queue_items WHERE id=?', (item,))
        bench.runtime = bench.boot()
    assert len(bench.stored()) == 3, 'files go in the cleanup, never inside a transaction that can fail'
    bench.sweep()
    assert bench.states(file, photo, other) == ['expired', 'expired', 'queued']
    assert bench.stored() == [other + '.txt'] and bench.used() == len(b'stays')
    assert [item['input'] for item in bench.view('other')['items']] == ['elsewhere']
    no_orphans(bench)


@pytest.mark.asyncio
async def test_a_refused_deletion_keeps_the_attachments(bench):
    from backend.session_deletion import SessionDeletion
    file = await bench.file()
    await bench.queue('two', attachments=[file])
    claim = bench.runtime.claim_deletion(USER, 'chat')
    SessionDeletion(bench.runtime.journal)._outcome(USER, claim['operation_id'], 'refused')
    bench.sweep()
    assert bench.view()['items'][0]['attachments'][0]['status'] == 'queued' and len(bench.stored()) == 1


@pytest.mark.asyncio
async def test_text_typed_in_older_code_wins_and_the_attachments_stay(bench):
    file = await bench.file()
    item = (await bench.queue('first words', attachments=[file]))['items'][0]['id']
    with closing(sqlite3.connect(bench.path)) as c, c:
        c.execute("UPDATE message_queue_items SET input='typed meanwhile',revision=revision+1 WHERE id=?", (item,))
    bench.runtime = bench.boot()
    [shown] = bench.view()['items']
    assert (shown['input'], shown['revision'], [entry['id'] for entry in shown['attachments']]) == ('typed meanwhile', 2, [file])
    assert kept(bench, item) == ('', ('typed meanwhile', [file])), 'and older code is stopped again'


@pytest.mark.asyncio
async def test_a_long_list_reads_all_attachments_at_once(bench):
    queries = []
    for number in range(8):
        await bench.queue(f'words {number}', attachments=[await bench.file(f'{number}-{part}.txt') for part in range(3)])
    connect = bench.runtime.journal.connect
    def traced():
        c = connect()
        c.set_trace_callback(queries.append)
        return c
    bench.runtime.journal.connect = traced
    view = bench.view()
    assert [[entry['name'] for entry in item['attachments']] for item in view['items']] == [
        [f'{number}-{part}.txt' for part in range(3)] for number in range(8)]
    reads = [sql for sql in queries if 'attachments' in sql and sql.startswith('SELECT')]
    assert len([sql for sql in reads if 'FROM attachments' in sql]) == 1, reads
    with closing(connect()) as c:
        plan = [row['detail'] for sql in reads if 'FROM attachments' in sql for row in c.execute('EXPLAIN QUERY PLAN ' + sql)]
    assert any('attachments_queue_item' in step for step in plan), plan


def test_a_database_without_an_attachment_store_still_has_its_queue(tmp_path, native_catalog):
    native_row(native_catalog, 'chat')
    plain = Bench(tmp_path, native_catalog)
    item = plain.runtime.queue.add(USER, 'chat', 'two', 'key')['items'][0]
    assert item['attachments'] == []
    plain.runtime.queue.remove(USER, 'chat', item['id'], 1)
    plain.boot()


# -- routes -----------------------------------------------------------------------

def test_attachments_are_queued_read_and_changed_through_the_routes(tmp_path):
    with environment(tmp_path, upstream([])) as (app, client, _, _, _):
        file, photo = add_file(client, 'notes.txt', b'plain notes').json(), add_photo(client).json()
        answer = add(client, 'look', attachments=[photo['id'], file['id']])
        assert answer.status_code == 201, answer.text
        [item] = answer.json()['items']
        assert [(entry['id'], entry['kind'], entry['status']) for entry in item['attachments']] == [
            (photo['id'], 'photo', 'queued'), (file['id'], 'file', 'queued')]
        assert client.get(QUEUE).json()['items'] == [item]
        # The owner can look at both while they wait, and removes them only with the message.
        assert client.get(file['url']).content == b'plain notes'
        assert client.get(photo['url']).headers['content-type'] == 'image/png'
        for entry in (file, photo):
            refused = client.delete(entry['url'])
            assert refused.status_code == 409 and 'queued message' in refused.json()['detail']
            assert client.get(entry['url']).status_code == 200
        path = QUEUE + '/' + item['id']
        edited = client.patch(path, json={'input': 'look again', 'revision': 1, 'attachments': [file['id']]})
        assert edited.status_code == 200
        assert [entry['id'] for entry in edited.json()['items'][0]['attachments']] == [file['id']]
        assert client.get(photo['url']).status_code == 410
        assert client.request('DELETE', path, json={'revision': 2}).json()['items'] == []
        assert client.get(file['url']).status_code == 410
        for _ in range(3):
            app.state.attachments.cleanup(limit=256, rescan=True)
        assert list(app.state.attachments.files.iterdir()) == list(app.state.attachments.objects.iterdir()) == []


def test_the_routes_refuse_attachments_plainly(tmp_path):
    with environment(tmp_path, upstream([])) as (app, client, _, _, _):
        files = [add_file(client, f'{number}.txt').json()['id'] for number in range(5)]
        foreign = add_file(client, 'foreign.txt').json()['id']
        with app.state.attachments.connection() as db:
            db.execute("UPDATE attachments SET user_id='someone' WHERE id=?", (foreign,))
            db.commit()
        item = add(client, 'one', attachments=files[:1]).json()['items'][0]
        path = QUEUE + '/' + item['id']
        for response, status, words in (
                (add(client, 'five', attachments=files), 422, 'Invalid'),
                (add(client, 'twice', attachments=[files[1]] * 2), 422, 'Invalid'),
                (add(client, 'unknown', attachments=['a' * 32]), 409, 'no longer available'),
                (add(client, 'foreign', attachments=[foreign]), 409, 'no longer available'),
                (add(client, 'taken', attachments=files[:2]), 409, 'another message'),
                (client.patch(path, json={'input': 'one', 'revision': 1, 'attachments': files}), 422, 'Invalid'),
                (client.patch(path, json={'input': 'one', 'revision': 1, 'attachments': [foreign]}), 409, 'no longer available'),
                (client.post(BASE + '/runs', json={'session_id': 'wa-1', 'input': 'x', 'idempotency_key': 'k',
                                                   'attachments': files[:1]}), 409, 'another message')):
            assert response.status_code == status and words in response.json()['detail'], response.text
        assert client.get(QUEUE).json()['items'] == [item]
        headers = dict(client.headers)
        client.headers.pop('X-CSRF-Token')
        assert add(client, 'no token', attachments=files[1:2]).status_code == 403
        client.headers.update(headers)
        assert add(client, 'two', attachments=files[1:2]).status_code == 201
