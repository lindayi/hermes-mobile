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
from test_photo_attachments import png_fixture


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
