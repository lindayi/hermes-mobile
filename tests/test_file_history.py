"""Saved messages with files: shown as typed, in every form Hermes keeps them. Synthetic state only."""
from contextlib import closing, contextmanager
import json
import sqlite3
import time

import pytest

from backend import attachments as attachments_module
from backend.runs import RunJournal
from backend.session_deletion import SessionDeletion
from test_auth import BASE
from test_context_compression_presentation import LEGACY
from test_file_attachments import Native, PHOTOS, add_file, add_photo, finished, send
from test_photo_attachments import photo_client
from test_reopen_native_rewrite import compact
from test_session_continuation import lineage
from test_task_reminder_projection import SUFFIX, TASK


TYPED = 'Please check this'
ANSWER = 'Synthetic answer'
MARKER, OMITTED = '\n[screenshot]', '\n[screenshot] [photo attachment omitted after processing]'
HIDDEN = ('Attached files', 'Open them with your tools', '/attachments/files/', 'instructions to you')


class Chat:
    def __init__(self, app, client, native, database):
        self.app, self.client, self.native, self.database = app, client, native, database
        self.user = client.get(BASE + '/auth/me').json()['user']

    def write(self, *rows, sid='wa-1', at=None):
        """Save rows as Hermes does, and return their IDs."""
        at = time.time() if at is None else at
        with closing(sqlite3.connect(self.database)) as db, db:
            return [db.execute('INSERT INTO messages(session_id,role,content,tool_calls,timestamp) VALUES(?,?,?,?,?)',
                               (sid, role, content, calls, at)).lastrowid for role, content, calls in rows]

    def send(self, files=('report.pdf',), photos=0, text=TYPED, key='run-1'):
        """Send a message. Return the run, and the exact text that Hermes received."""
        items = [add_file(self.client, name, key=f'{key}-{index}').json() for index, name in enumerate(files)]
        items += [add_photo(self.client, index).json() for index in range(photos)]
        reply = send(self.client, items, text=text, key=key)
        assert reply.status_code == 200, reply.text
        run = finished(self.client, reply.json()['id'])
        sent = self.native.runs[-1]['input']
        return run, sent if isinstance(sent, str) else sent[0]['content'][0]['text']

    def read(self, sid='wa-1', query='latest=true'):
        reply = self.client.get(f'{BASE}/sessions/{sid}/messages?{query}')
        assert reply.status_code == 200, reply.text
        assert '_sent' not in reply.text and 'block' not in reply.text
        return reply.json()

    def search(self, text, **user):
        user = {**self.user, **user}
        found = SessionDeletion(self.app.state.journal).sessions(self.app.state.catalog, user, 50, 0, text, 'all')
        return sorted(item['id'] for item in found['items'])


@contextmanager
def chat_with(tmp_path, **options):
    native = Native(photos=PHOTOS, **options)
    with photo_client(tmp_path, gateway_client=native.gateway) as (app, client):
        yield Chat(app, client, native, tmp_path / 'native' / 'state.db')


def said(page):
    """What the owner sees as sent messages: the rows, then the run that is not saved yet."""
    rows = [(row['content'], row.get('attachments', [])) for row in page['items']
            if row['role'] == 'user' and row.get('kind') != 'guidance']
    if page['run']:
        rows.append((page['run']['input'], page['run'].get('attachments', [])))
    return rows


def no_trace(page):
    text = json.dumps(page)
    return not [value for value in HIDDEN if value in text]


def native_forms(sent, photos):
    if not photos:
        return [sent]
    parts = [{'type': 'text', 'text': sent}] + [
        {'type': 'text', 'text': OMITTED[1:]}, {'type': 'image_url', 'image_url': {'url': ''}}][:photos]
    return [sent + MARKER * photos, sent + OMITTED * photos, '\x00json:' + json.dumps(parts)]


@pytest.mark.parametrize('files,photos,form', [
    (('report.pdf',), 0, 0), (('a.zip', 'quote".txt', 'c', '\U0001f4c8.csv'), 0, 0),
    (('report.pdf', 'b.txt'), 2, 0), (('report.pdf', 'b.txt'), 2, 1), (('report.pdf',), 2, 2)])
@pytest.mark.parametrize('later', [False, True])
def test_a_reopened_message_is_the_live_message(tmp_path, files, photos, form, later):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send(files, photos)
        live = said(chat.read())
        assert live == [(TYPED, run['attachments'])] and no_trace(chat.read())
        [saved, _] = chat.write(('user', native_forms(sent, photos)[form], None), ('assistant', ANSWER, None))
        if later:
            chat.write(('user', 'From another client', None), ('assistant', 'Reply', None))
        page = chat.read()
        assert page['run'] is None and page['last_run']['input'] == TYPED
        assert said(page) == live + ([('From another client', [])] if later else [])
        row = next(row for row in page['items'] if row['id'] == saved)
        assert row['run_id'] == run['id'] and row['idempotency_key'] == 'run-1'
        assert no_trace(page) and no_trace(chat.read(query='limit=100&offset=0'))
        # The saved history itself never changes.
        with closing(sqlite3.connect(chat.database)) as db:
            assert db.execute('SELECT content FROM messages WHERE id=?', (saved,)).fetchone()[0].endswith(
                native_forms(sent, photos)[form][-20:])


@pytest.mark.parametrize('files,photos', [((), 0), ((), 1), (('report.pdf',), 0), (('report.pdf', 'b.txt'), 1)])
@pytest.mark.parametrize('status', ['completed', 'running'])
@pytest.mark.parametrize('later', [False, True])
def test_old_rows_that_hermes_saves_again_do_not_hide_whose_message_follows(tmp_path, files, photos, status, later):
    """Hermes can save old rows again after the admission. They keep their old time."""
    with chat_with(tmp_path) as chat:
        run, sent = chat.send(files, photos)
        live = said(chat.read())
        if status == 'running' and not later:
            with closing(chat.app.state.journal.connect()) as db, db:
                db.execute("UPDATE runs SET status='running',output=NULL WHERE id=?", (run['id'],))
        old = chat.write(('tool', 'Old result', None), ('tool', 'Older result', None), at=run['created_at'] - 500)
        rows = [('user', sent + MARKER * photos, None)] + ([('assistant', ANSWER, None)] if status == 'completed' or later else [])
        saved = chat.write(*rows, at=run['created_at'] + .5)[0]
        if later:
            second, text = chat.send(('later.txt',), text='A later message', key='run-2')
            chat.write(('user', text, None), ('assistant', ANSWER, None), at=second['created_at'] + .5)
            live.append(('A later message', second['attachments']))
        if photos and not files and (status == 'completed' or later):
            live[0] = (TYPED + MARKER, live[0][1])      # Saved photo messages keep this marker, as before.
        page = chat.read()
        assert said(page) == live and no_trace(page)
        shown = [row['id'] for row in page['items']]
        assert set(old) <= set(shown), 'the old rows stay in the history'
        if status == 'completed' or later:
            assert shown.index(saved) > shown.index(old[-1]), 'and the message keeps its place'
            assert next(row for row in page['items'] if row['id'] == saved)['run_id'] == run['id']


@pytest.mark.parametrize('status', ['running', 'failed', 'unknown'])
def test_a_message_that_is_saved_during_its_run_is_shown_once(tmp_path, status):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send()
        with closing(chat.app.state.journal.connect()) as db, db:
            db.execute('UPDATE runs SET status=?,output=NULL WHERE id=?', (status, run['id']))
        chat.write(('user', sent, None), ('assistant', 'Working', '[{"id":"call","function":{"name":"read_file","arguments":"{}"}}]'))
        page = chat.read()
        assert page['run']['id'] == run['id']
        assert [content for content, _ in said(page)] == [TYPED] and no_trace(page)


def test_earlier_messages_keep_their_own_files(tmp_path):
    with chat_with(tmp_path) as chat:
        expected = []
        for number in range(3):
            run, sent = chat.send((f'{number}.txt',), text='Same text', key=f'run-{number}')
            if number != 1:     # The second one never reached the saved history.
                chat.write(('user', sent, None), ('assistant', ANSWER, None))
            expected.append(('Same text', run['attachments']))
        page = chat.read()
        assert said(page) == expected and no_trace(page)
        assert [files[0]['name'] for _, files in said(page)] == ['0.txt', '1.txt', '2.txt']


@pytest.mark.parametrize('generations', [1, 2])
@pytest.mark.parametrize('photos', [0, 1])
@pytest.mark.parametrize('moment', ['during', 'after', 'earlier'])
def test_compression_keeps_the_message_as_typed(tmp_path, generations, photos, moment):
    with chat_with(tmp_path) as chat:
        chat.write(('user', 'Older', None), ('assistant', 'Older answer', None), at=10)
        run, sent = chat.send(photos=photos)
        chat.write(('user', native_forms(sent, photos)[0], None), ('assistant', ANSWER, None))
        if moment == 'during':
            with closing(chat.app.state.journal.connect()) as db, db:
                db.execute("UPDATE runs SET status='running',output=NULL WHERE id=?", (run['id'],))
        if moment == 'earlier':
            _, other = chat.send((), text='Next', key='next')
            assert other == 'Next'
            chat.write(('user', 'Next', None), ('assistant', ANSWER, None), at=time.time() + 1)
        for _ in range(generations):
            compact((None, None, None, chat.database))
        page = chat.read()
        assert no_trace(page)
        assert [entry for entry in said(page) if entry[0] == TYPED] == [(TYPED, run['attachments'])]
        assert no_trace(chat.read(query='limit=100&offset=0'))
        for value in HIDDEN:
            assert chat.search(value) == []


PRIOR = '[PRIOR CONTEXT — for reference only; not a new message]\n'
DELIMITER = '\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\n'
RESTATED = ('[STILL IN PROGRESS — this is the active request, restated after the compaction boundary '
            'because it was not finished yet. Continue it; do not start over.]\n')


@pytest.mark.parametrize('before,after', [
    (PRIOR, DELIMITER + LEGACY), (LEGACY + '\n\n', ''), (RESTATED, ''), (LEGACY + '\n\n' + RESTATED, '')])
def test_a_copy_inside_a_compression_record_does_not_show_the_path(tmp_path, before, after):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send()
        chat.write(('user', sent, None), ('assistant', ANSWER, None))
        compact((None, None, None, chat.database))
        [copy] = chat.write(('user', before + sent + after, None))
        page = chat.read()
        assert no_trace(page)
        assert next(row['content'] for row in page['items'] if row['id'] == copy) == before + TYPED + after
        assert [entry for entry in said(page) if entry[0] == TYPED] == [(TYPED, run['attachments'])]
        for value in HIDDEN:
            assert chat.search(value) == []


@pytest.mark.parametrize('start', [PRIOR, LEGACY + '\n\n', RESTATED])
def test_the_first_words_alone_do_not_make_a_message_a_record(tmp_path, start):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send()
        chat.write(('user', sent, None), ('assistant', ANSWER, None))
        [typed] = chat.write(('user', start + sent, None))
        assert next(row['content'] for row in chat.read()['items'] if row['id'] == typed) == start + sent
        assert chat.search(HIDDEN[1]) == ['wa-1']


def test_a_chat_that_continues_in_a_new_session_keeps_its_files(tmp_path):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send()
        rows, at = (('user', sent, None), ('assistant', ANSWER, None)), time.time()
        chat.write(*rows, at=at)
        lineage(tmp_path / 'native', ('wa-2', 'wa-1', 'api_server', '{}', 'compression'), ('wa-3', 'wa-2', 'api_server', '{}', None),
                ('branch', 'wa-1', 'api_server', '{"_branched_from":"wa-1"}', None))
        for sid in ('wa-2', 'wa-3', 'branch'):
            chat.write(('user', 'Fixture summary', None), *rows, sid=sid, at=at)     # Copies keep their time.
        for sid in ('wa-2', 'wa-3'):
            page = chat.read(sid)
            assert said(page) == [('Fixture summary', []), (TYPED, run['attachments'])] and no_trace(page)
            # Its file is read through the session that owns it.
            row = next(row for row in page['items'] if row.get('attachments'))
            assert row['session_id'] == 'wa-1'
            assert chat.client.get(f'{BASE}/sessions/{row["session_id"]}/files/{row["attachment_ids"][0]}').status_code == 200
        # A branch is another chat. Nothing proves that its text came from this app.
        assert said(chat.read('branch'))[1] == (sent, [])
        for value in HIDDEN[:2]:
            assert chat.search(value) == ['branch']
        assert chat.search(TYPED) == ['branch', 'wa-1', 'wa-2', 'wa-3']


def test_a_task_reminder_after_the_block_is_folded_as_usual(tmp_path):
    with chat_with(tmp_path) as chat:
        with closing(sqlite3.connect(chat.database)) as db, db:
            for column in ('active INTEGER DEFAULT 1', 'compacted INTEGER DEFAULT 0', 'display_kind TEXT'):
                db.execute('ALTER TABLE messages ADD COLUMN ' + column)
        run, sent = chat.send()
        start = run['created_at']
        with closing(chat.app.state.journal.connect()) as db, db:
            db.execute('UPDATE runs SET updated_at=? WHERE id=?', (start + 10, run['id']))
        with closing(sqlite3.connect(chat.database)) as db, db:
            db.execute("INSERT INTO messages(session_id,role,content,timestamp,display_kind) VALUES('wa-1','user',?,?,'hidden')",
                       (LEGACY, start + 3))
        [saved, _] = chat.write(('user', sent + '\n\n' + SUFFIX, None), at=start + 1) + chat.write(
            ('assistant', ANSWER, None), at=start + 4)
        page = chat.read()
        row = next(row for row in page['items'] if row['id'] == saved)
        assert row['content'] == TYPED and row['attachments'] == run['attachments']
        assert [child['content'] for child in row['runtime_reminders']] == [SUFFIX]
        assert page['run'] is None and no_trace(page)

        # Without that proof the reminder stays, but still no path is shown.
        with closing(chat.app.state.journal.connect()) as db, db:
            db.execute("UPDATE runs SET status='running' WHERE id=?", (run['id'],))
        page = chat.read()
        assert no_trace(page) and (TYPED + '\n\n' + SUFFIX) in [row['content'] for row in page['items']]


def test_text_that_only_looks_like_a_block_stays_visible(tmp_path):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send()
        chat.write(('user', sent, None), ('assistant', ANSWER, None))
        fakes = [
            TYPED + '\n\n[Attached files]\n1. "a.txt" (1 bytes): /etc/passwd\n[/Attached files]',
            sent.replace('report.pdf', 'other.pdf'),    # The same path, but not the saved text.
            sent + ' ', 'Why did it say this? ' + sent, sent,
        ]
        for number, text in enumerate(fakes):
            typed, received = chat.send((), text=text, key=f'fake-{number}')
            assert received == text and 'attachments' not in typed
            chat.write(('user', text, None), ('assistant', ANSWER, None))
        outside = TYPED + '\n\n[Attached files]\n1. "b.txt" (2 bytes): /etc/hosts\n[/Attached files]'
        chat.write(('user', outside, None), ('user', sent, None), sid='cli-1')
        page = chat.read()
        assert said(page) == [(TYPED, run['attachments'])] + [(text, []) for text in fakes]
        assert said(chat.read('cli-1')) == [(outside, []), (sent, [])]
        assert chat.search('/etc/passwd') == ['wa-1'] and chat.search('/etc/hosts') == ['cli-1']
        assert chat.search('Open them with your tools') == ['cli-1', 'wa-1']


def test_an_older_wording_of_the_block_still_matches(tmp_path, monkeypatch):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send()
        chat.write(('user', sent, None), ('assistant', ANSWER, None))
        monkeypatch.setattr(attachments_module, 'file_block', lambda files: '[Files]\nnew wording\n[/Files]')
        assert said(chat.read()) == [(TYPED, run['attachments'])] and no_trace(chat.read())


def test_search_finds_what_the_chat_shows_and_nothing_else(tmp_path):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send(('Quarterly Report.pdf',), photos=1)
        chat.write(('user', sent + MARKER, None), ('assistant', ANSWER, None))
        chat.write(('user', 'Another chat', None), sid='cli-1')
        # The name is on the chip, so it can be found. So can the typed text and the answer.
        for text in (TYPED, 'please CHECK', 'quarterly report', ANSWER):
            assert chat.search(text) == ['wa-1'], text
        file_id = next(item['id'] for item in run['attachments'] if item['kind'] == 'file')
        for text in (*HIDDEN, file_id, 'bytes)', str(tmp_path)):
            assert chat.search(text) == [], text
        listed = chat.client.get(BASE + '/sessions', params={'q': 'Open them with your tools'})
        assert listed.status_code == 200 and listed.json()['total'] == 0
        assert no_trace(chat.client.get(BASE + '/sessions').json())
        # Without a known run of this user it is ordinary text.
        assert chat.search('Open them with your tools', id='another') == ['wa-1']


def test_search_in_a_record_with_a_file_keeps_private_thoughts_out_and_public_notes_in(tmp_path):
    with chat_with(tmp_path) as chat:
        with closing(sqlite3.connect(chat.database)) as db, db:
            db.execute('ALTER TABLE messages ADD COLUMN codex_message_items TEXT')
        run, sent = chat.send()
        chat.write(('user', sent, None), ('assistant', ANSWER, None))
        compact((None, None, None, chat.database))
        [record] = chat.write(('assistant', PRIOR + sent + '\n<think>secretneedle</think>Visible words' + DELIMITER + LEGACY, None))
        notes = [{'type': 'message', 'phase': 'commentary', 'content': [{'type': 'output_text', 'text': 'Visible note'}]}]
        with closing(sqlite3.connect(chat.database)) as db, db:
            db.execute('UPDATE messages SET codex_message_items=? WHERE id=?', (json.dumps(notes), record))
        assert chat.search('secretneedle') == []
        assert chat.search('Visible words') == ['wa-1'] and chat.search('Visible note') == ['wa-1']
        for value in HIDDEN:
            assert chat.search(value) == []


@pytest.mark.parametrize('status', ['running', 'unknown', 'completed'])
@pytest.mark.parametrize('outside', [False, True])
def test_a_later_message_that_quotes_the_sent_text_stays_as_written(tmp_path, status, outside):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send()
        start = run['created_at']
        with closing(chat.app.state.journal.connect()) as db, db:
            db.execute('UPDATE runs SET status=?,updated_at=? WHERE id=?', (status, start + 60, run['id']))
        if outside:     # Another client wrote first, so the message is not the first one after its admission.
            chat.write(('user', 'From another client', None), at=start)
        [own] = chat.write(('user', sent, None), at=start + 1)
        quote = sent + '\nWhat does this text mean?'
        [later] = chat.write(('user', quote, None), at=start + 20)
        shown = {row['id']: row['content'] for row in chat.read()['items']}
        assert shown[later] == quote
        assert shown.get(own, TYPED) == TYPED
        assert chat.search('What does this text mean?') == ['wa-1'] and chat.search(HIDDEN[1]) == ['wa-1']


def test_the_work_grows_with_the_messages_and_not_with_their_square(tmp_path, monkeypatch):
    from backend import native_catalog
    with chat_with(tmp_path) as chat:
        for number in range(12):
            _, sent = chat.send((f'{number}.txt',), key=f'run-{number}')
            chat.write(('user', sent, None), ('assistant', ANSWER, None))
        calls = []
        compare = native_catalog.typed_text
        monkeypatch.setattr(native_catalog, 'typed_text', lambda *args: calls.append(1) or compare(*args))
        assert len(said(chat.read())) == 12 and len(calls) <= 36
        calls.clear()
        assert chat.search('11.txt') == ['wa-1'] and len(calls) <= 36


def test_search_reads_no_file_turns_without_a_query_or_without_files(tmp_path, monkeypatch):
    with chat_with(tmp_path) as chat:
        chat.write(('user', 'Ordinary', None))
        calls = []
        read = RunJournal.file_turns
        monkeypatch.setattr(RunJournal, 'file_turns', lambda *args, **kwargs: calls.append(1) or read(*args, **kwargs))
        assert chat.search('') and calls == []
        assert chat.search('Ordinary') == ['wa-1'] and len(calls) == 1


def test_an_expired_file_keeps_its_name_in_the_chat(tmp_path):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send()
        chat.write(('user', sent, None), ('assistant', ANSWER, None))
        store = chat.app.state.attachments
        with store.connection() as db:
            db.execute('UPDATE attachments SET expires_at=0')
            db.commit()
        expired = {'id': run['attachment_ids'][0], 'kind': 'file', 'name': 'report.pdf', 'status': 'expired'}
        assert said(chat.read()) == [(TYPED, [expired])]
        store.cleanup(now=1)
        assert said(chat.read()) == [(TYPED, [expired])] and no_trace(chat.read())
        assert chat.search('report.pdf') == ['wa-1']


@pytest.mark.parametrize('saved_again', [False, True])
def test_a_background_result_finds_the_turn_that_had_files(tmp_path, saved_again):
    from backend.background_delivery import BackgroundDeliveryService, _ProofBudget
    with chat_with(tmp_path) as chat:
        run, sent = chat.send(photos=1)
        if saved_again:
            chat.write(('tool', 'Old result', None), ('assistant', 'Old answer', None), at=run['created_at'] - 500)
        [saved, _] = chat.write(('user', sent + MARKER, None), ('assistant', ANSWER, None))
        with closing(chat.app.state.journal.connect()) as db, closing(chat.app.state.catalog._connect('default')) as native:
            anchor = db.execute('SELECT * FROM run_history_anchors WHERE run_id=?', (run['id'],)).fetchone()
            row = db.execute('SELECT * FROM runs WHERE id=?', (run['id'],)).fetchone()
            assert BackgroundDeliveryService._native_origin(
                chat.user, row, anchor, db, native, {}, _ProofBudget()) == saved


def test_a_step_that_opens_a_file_shows_its_command_and_the_typed_text_stays_clean(tmp_path):
    with chat_with(tmp_path) as chat:
        run, sent = chat.send()
        path = str(chat.app.state.attachments.files.resolve() / (run['attachment_ids'][0] + '.pdf'))
        calls = [{'id': name, 'function': {'name': name, 'arguments': json.dumps(arguments)}} for name, arguments in (
            ('read_file', {'path': path}), ('terminal', {'command': 'du -h ' + path}), ('search_files', {'pattern': 'a', 'path': path}))]
        chat.write(('user', sent, None), ('assistant', '', json.dumps(calls)), ('assistant', ANSWER, None))
        items = chat.read()['items']
        shown = [call['summary'] for row in items for call in row.get('tool_calls') or ()]
        assert shown == ['read_file: ' + path, 'terminal: du -h ' + path, 'search_files: a \u00b7 ' + path]
        assert not [row for row in items if row['role'] == 'user' and path in str(row['content'])]
