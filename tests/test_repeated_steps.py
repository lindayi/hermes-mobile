"""Hermes saves steps again when it compresses a chat. Each step shows once, after its own call."""
import json
import sqlite3

import pytest

from backend.native_catalog import NativeCatalog
from test_chat_snapshot import admit, chat, latest, persist  # noqa: F401
from test_guidance_history import guidance

FULL = '{"output": "a long result", "exit_code": 0}'
SHORT = '[terminal] ran `ls` -> exit 0, 1 lines output'


def call(*ids, arguments='{"command": "ls"}', name='terminal'):
    return json.dumps([{'id': i, 'function': {'name': name, 'arguments': arguments}} for i in ids])


def page(tmp_path, rows, **options):
    """Rows are (role, content, calls or call ID, time, live)."""
    path = tmp_path / 'state.db'
    with sqlite3.connect(path) as db:
        db.execute('CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, source TEXT, started_at REAL)')
        db.execute("INSERT INTO sessions VALUES('s','Synthetic','cli',1)")
        db.execute('CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT,'
                   ' tool_call_id TEXT, tool_name TEXT, timestamp REAL, active INTEGER, compacted INTEGER)')
        for role, content, link, at, live in rows:
            tool = role == 'tool'
            db.execute('INSERT INTO messages(session_id,role,content,tool_calls,tool_call_id,tool_name,timestamp,active,compacted)'
                       " VALUES('s',?,?,?,?,?,?,?,?)", (role, content, None if tool else link, link if tool else None,
                                                       'terminal' if tool else None, at, live, 1 - live))
    before = path.read_bytes()
    body = NativeCatalog({'default': tmp_path}).messages('default', 's', **options)
    assert path.read_bytes() == before
    return body


def ids(body):
    return [item['id'] for item in body['items']]


def test_a_full_result_saved_after_the_answer_does_not_show_there(tmp_path):
    body = page(tmp_path, [('user', 'Ask', None, 1, 1), ('assistant', '', call('a'), 2, 1), ('tool', SHORT, 'a', 3, 1),
                           ('assistant', 'Answer', None, 4, 1), ('tool', FULL, 'a', 3, 0), ('user', 'Next', None, 5, 1)])
    assert ids(body) == [1, 2, 3, 4, 6] and body['total'] == 5
    assert body['items'][2]['status'] == 'success', 'the full copy still tells how the step ended'


def test_an_archived_result_stays_with_its_call_also_when_the_copy_is_equal(tmp_path):
    for name, text in (('equal', FULL), ('short', SHORT)):
        (tmp_path / name).mkdir()
        body = page(tmp_path / name, [('user', 'Ask', None, 1, 0), ('assistant', '', call('a'), 2, 0), ('tool', FULL, 'a', 3, 0),
                                      ('assistant', 'Answer', None, 4, 0), ('tool', text, 'a', 3, 0)])
        assert ids(body) == [1, 2, 3, 4]


def test_a_step_that_was_saved_again_with_shorter_arguments_shows_once(tmp_path):
    body = page(tmp_path, [('user', 'Ask', None, 1, 0), ('assistant', '', call('a', 'b'), 2, 0), ('tool', FULL, 'a', 3, 0),
                           ('tool', FULL, 'b', 3, 0), ('assistant', '', call('a', 'b', arguments='{}'), 2, 1),
                           ('tool', SHORT, 'a', 3, 1), ('tool', SHORT, 'b', 3, 1), ('assistant', 'Answer', None, 4, 1)])
    assert ids(body) == [1, 5, 6, 7, 8]
    assert [item['status'] for item in body['items'][2:4]] == ['success', 'success']


@pytest.mark.parametrize('change', ['time', 'two live', 'call', 'words'])
def test_steps_that_may_be_different_all_show(tmp_path, change):
    again = {'time': ('tool', FULL, 'a', 9, 0), 'two live': ('tool', FULL, 'a', 3, 1), 'call': ('tool', FULL, 'b', 3, 0),
             'words': ('assistant', 'Other words', call('a'), 2, 0)}[change]
    body = page(tmp_path, [('user', 'Ask', None, 1, 1), ('assistant', 'Words', call('a'), 2, 1), ('tool', SHORT, 'a', 3, 1),
                           ('assistant', 'Answer', None, 4, 1), again])
    assert ids(body) == [1, 2, 3, 4, 5]


@pytest.mark.parametrize('archived', [False, True])
def test_a_chat_without_archived_steps_reads_no_bodies_for_this(tmp_path, archived):
    from backend.native_catalog import _repeated_steps
    page(tmp_path, [('user', 'Before', None, 0, 0), ('user', 'Ask', None, 1, 1), ('assistant', '', call('a'), 2, 1),
                    ('tool', SHORT, 'a', 3, 1), ('assistant', 'Answer', None, 4, 1), *([('tool', FULL, 'a', 3, 0)] if archived else [])])
    with sqlite3.connect(tmp_path / 'state.db') as db:
        db.row_factory, asked = sqlite3.Row, []
        columns = {row[1] for row in db.execute('PRAGMA table_info(messages)')}
        db.set_trace_callback(asked.append)
        found = _repeated_steps(db, 's', columns)
    assert bool(found) is archived
    assert any('content' in text or 'tool_calls' in text for text in asked) is archived


def test_pages_of_a_chat_with_repeated_steps_fit_together(tmp_path):
    rows = []
    for turn in range(30):
        at = turn * 10
        rows += [('user', f'Ask {turn}', None, at, 1), ('assistant', '', call(f'c{turn}'), at + 1, 1),
                 ('tool', SHORT, f'c{turn}', at + 2, 1), ('assistant', f'Answer {turn}', None, at + 3, 1),
                 ('tool', FULL, f'c{turn}', at + 2, 0)]
    body = page(tmp_path, rows, limit=500)
    catalog, found, offset = NativeCatalog({'default': tmp_path}), [], body['total']
    assert body['total'] == 120
    while offset:
        limit = min(25, offset)
        part = catalog.messages('default', 's', limit=limit, offset=offset - limit, turn_boundary=True)
        found, offset = ids(part) + found, part['offset']
    assert found == ids(body)


def test_a_turn_shows_once_when_compression_hid_the_message_before_it(chat):  # noqa: F811
    """Hermes can hide the live rows and save them again. The admission then names a hidden row."""
    app, _, user, path = chat
    with sqlite3.connect(path) as db:
        for column in ('active INTEGER DEFAULT 1', 'compacted INTEGER DEFAULT 0'):
            db.execute('ALTER TABLE messages ADD COLUMN ' + column)
    persist(chat, [('user', 'Earlier question', None), ('assistant', 'Earlier answer', None)])
    run = admit(chat)
    guidance(chat, run)
    persist(chat, [('user', 'Next turn', None), ('assistant', 'Working', call('a')), ('tool', FULL, None), ('assistant', 'Answer', None)])
    app.state.journal.finish(user['id'], run['id'], 'completed', output='Answer')
    with sqlite3.connect(path) as db:
        rows = db.execute("SELECT role,content,tool_calls,timestamp FROM messages WHERE session_id='wa-1' ORDER BY id").fetchall()
        db.execute("UPDATE messages SET active=0 WHERE session_id='wa-1'")
        db.executemany('INSERT INTO messages(session_id,role,content,tool_calls,timestamp,active,compacted)'
                       " VALUES('wa-1',?,?,?,?,0,1)", rows)
    later = admit(chat, text='Later turn', key='two')
    persist(chat, [('user', 'Later turn', None), ('assistant', 'Later answer', None)])
    app.state.journal.finish(user['id'], later['id'], 'completed', output='Later answer')
    body = latest(chat)
    words = [item['content'] for item in body['items']] + ([body['run']['input']] if body['run'] else [])
    assert [words.count(text) for text in ('Earlier question', 'Earlier answer', 'Next turn', 'Answer', 'Later turn')] == [1] * 5
    assert FULL not in words, 'the recorded turn has its own steps'


def test_a_call_that_was_saved_again_shows_once_without_a_second_result(tmp_path):
    again = ('assistant', '', call('a', arguments='{}'), 2, 1)
    for name, rows, shown in (
            ('no result', [again, ('assistant', 'Answer', None, 4, 1)], [1, 3, 4]),
            # The only result stays after the call that shows.
            ('one result', [('tool', FULL, 'a', 3, 0), again, ('assistant', 'Answer', None, 4, 1)], [1, 2, 3, 5])):
        (tmp_path / name).mkdir()
        body = page(tmp_path / name, [('user', 'Ask', None, 1, 1), ('assistant', '', call('a'), 2, 0), *rows])
        assert ids(body) == shown, name


@pytest.mark.parametrize('first,second', [
    (call('a'), call('a', name='web_search')), (call({'x': 1}), call({'x': 1}, arguments='{}')),
    (call(''), call('', arguments='{}')), (call(['a']), call(['a'], arguments='{}'))],
    ids=['other tool', 'object', 'empty', 'list'])
def test_calls_without_one_clear_identity_all_show(tmp_path, first, second):
    body = page(tmp_path, [('user', 'Ask', None, 1, 1), ('assistant', '', first, 2, 0), ('tool', FULL, 'a', 3, 0),
                           ('assistant', '', second, 2, 1), ('assistant', 'Answer', None, 4, 1)])
    assert ids(body) == [1, 2, 3, 4, 5]


@pytest.mark.parametrize('broken', [
    lambda good: json.dumps({'x': json.loads(good)[0]}), lambda good: json.dumps([*json.loads(good), 5])], ids=['object', 'extra'])
def test_a_malformed_list_of_calls_never_hides_a_good_one(tmp_path, broken):
    body = page(tmp_path, [('user', 'Ask', None, 1, 1), ('assistant', '', call('a'), 2, 0), ('tool', FULL, 'a', 3, 0),
                           ('assistant', '', broken(call('a')), 2, 1), ('tool', SHORT, 'a', 3, 1), ('assistant', 'Answer', None, 4, 1)])
    assert {2, 4} <= set(ids(body))


def test_a_result_belongs_to_the_call_of_its_own_tool(tmp_path):
    body = page(tmp_path, [('user', 'Ask', None, 1, 0), ('assistant', '', call('a'), 2, 0), ('tool', FULL, 'a', 3, 0),
                           ('assistant', '', call('a', name='web_search'), 2.5, 0), ('assistant', 'Answer', None, 4, 0),
                           ('tool', SHORT, 'a', 3, 0)])
    assert ids(body) == [1, 2, 3, 4, 5]


def test_two_live_results_keep_every_row(tmp_path):
    body = page(tmp_path, [('user', 'Ask', None, 1, 1), ('assistant', '', call('a'), 2, 0), ('tool', FULL, 'a', 3, 1),
                           ('assistant', '', call('a', arguments='{}'), 2, 1), ('tool', SHORT, 'a', 3, 1), ('assistant', 'Answer', None, 4, 1)])
    assert ids(body) == [1, 2, 3, 4, 5, 6]


def test_a_step_stays_in_its_turn_when_its_live_copy_is_after_a_later_question(tmp_path):
    turn = [('user', 'Ask', None, 1, 0), ('assistant', '', call('a'), 2, 0), ('tool', FULL, 'a', 3, 0),
            ('assistant', 'Answer', None, 4, 0), ('user', 'Next', None, 5, 1)]
    for name, rows in (('pair', [('assistant', '', call('a', arguments='{}'), 2, 1), ('tool', SHORT, 'a', 3, 1)]),
                       ('result', [('tool', SHORT, 'a', 3, 1)]), ('equal', [('assistant', '', call('a'), 2, 1), ('tool', FULL, 'a', 3, 1)])):
        (tmp_path / name).mkdir()
        assert ids(page(tmp_path / name, [*turn, *rows, ('assistant', 'Done', None, 6, 1)])) == [1, 2, 3, 4, 5, 6 + len(rows)], name


def test_a_call_id_that_a_later_turn_uses_again_keeps_each_result_in_its_turn(tmp_path):
    body = page(tmp_path, [('user', 'Ask', None, 1, 0), ('assistant', '', call('a'), 2, 0), ('tool', FULL, 'a', 3, 0),
                           ('assistant', 'Answer', None, 4, 0), ('tool', FULL + ' ', 'a', 3, 0), ('user', 'Next', None, 5, 1),
                           ('assistant', '', call('a'), 6, 1), ('tool', FULL, 'a', 7, 1), ('assistant', 'Done', None, 8, 1)])
    assert ids(body) == [1, 2, 3, 4, 6, 7, 8, 9]


def test_results_show_when_two_calls_could_own_them(tmp_path):
    body = page(tmp_path, [('user', 'Ask', None, 1, 1), ('assistant', 'One', call('a'), 2, 1), ('assistant', 'Two', call('a'), 2, 1),
                           ('tool', SHORT, 'a', 3, 1), ('assistant', 'Answer', None, 4, 1), ('tool', FULL, 'a', 3, 0)])
    assert ids(body) == [1, 2, 3, 4, 5, 6]


def test_an_uncertain_effect_stays_uncertain(tmp_path):
    page(tmp_path, [('user', 'Ask', None, 1, 1), ('assistant', '', call('a'), 2, 1), ('tool', SHORT, 'a', 3, 1),
                    ('assistant', 'Answer', None, 4, 1), ('tool', FULL, 'a', 3, 0)])
    with sqlite3.connect(tmp_path / 'state.db') as db:
        db.execute('ALTER TABLE messages ADD COLUMN effect_disposition TEXT')
        db.execute("UPDATE messages SET effect_disposition='unknown' WHERE id=5")
    body = NativeCatalog({'default': tmp_path}).messages('default', 's')
    assert ids(body) == [1, 2, 3, 4] and body['items'][2]['status'] == 'unknown'
    with sqlite3.connect(tmp_path / 'state.db') as db:
        db.execute('UPDATE messages SET content=? WHERE id=3', (FULL,))
    assert NativeCatalog({'default': tmp_path}).messages('default', 's')['items'][2]['status'] == 'unknown', 'also when the shown one says success'


def compressed_chat(chat):  # noqa: F811
    """A finished turn with guidance, after an earlier one. Returns its database path."""
    app, _, user, path = chat
    with sqlite3.connect(path) as db:
        for column in ('active INTEGER DEFAULT 1', 'compacted INTEGER DEFAULT 0', 'platform_message_id TEXT'):
            db.execute('ALTER TABLE messages ADD COLUMN ' + column)
    persist(chat, [('user', 'Earlier question', None), ('assistant', 'Earlier answer', None)])
    run = admit(chat)
    guidance(chat, run)
    persist(chat, [('user', 'Next turn', None), ('assistant', 'Answer', None)])
    app.state.journal.finish(user['id'], run['id'], 'completed', output='Answer')
    return path


def texts(chat):  # noqa: F811
    body = latest(chat)
    return [item['content'] for item in body['items']] + ([body['run']['input']] if body['run'] else [])


@pytest.mark.parametrize('prior', [False, True])
def test_a_turn_that_is_still_at_its_first_place_is_found_there(chat, prior):  # noqa: F811
    path = compressed_chat(chat)
    with sqlite3.connect(path) as db:
        db.execute("UPDATE messages SET active=0,compacted=1 WHERE session_id='wa-1'")
        # Compression saves a question together with its answer.
        db.execute("UPDATE messages SET compacted=0 WHERE content LIKE 'Earlier %'")
        db.execute("INSERT INTO messages(session_id,role,content,timestamp,active,compacted)"
                   " SELECT session_id,role,content,timestamp,0,1 FROM messages WHERE content LIKE 'Earlier %' ORDER BY id")
    if prior:
        later = admit(chat, text='Later turn', key='two')
        persist(chat, [('user', 'Later turn', None), ('assistant', 'Later answer', None)])
        chat[0].state.journal.finish(chat[2]['id'], later['id'], 'completed', output='Later answer')
    words = texts(chat)
    assert [words.count(text) for text in ('Earlier question', 'Earlier answer', 'Next turn', 'Answer')] == [1] * 4


def test_a_different_message_with_equal_words_and_time_is_not_the_anchor(chat):  # noqa: F811
    from backend.native_catalog import _shown_anchor
    path = compressed_chat(chat)
    with sqlite3.connect(path) as db:
        db.row_factory = sqlite3.Row
        old = db.execute("SELECT id FROM messages WHERE content='Earlier answer'").fetchone()['id']
        db.execute("UPDATE messages SET active=0,platform_message_id='one' WHERE id=?", (old,))
        db.execute("UPDATE messages SET active=0 WHERE id>?", (old,))
        new = db.execute("INSERT INTO messages(session_id,role,content,timestamp,platform_message_id)"
                         " SELECT session_id,role,content,timestamp,'two' FROM messages WHERE id=?", (old,)).lastrowid
        columns = {row[1] for row in db.execute('PRAGMA table_info(messages)')}
        anchor, run = dict(message_id=old, session_id='wa-1', canonical_session_id='wa-1'), dict(input='Next turn', created_at=1)
        assert _shown_anchor(db, 'wa-1', columns, run, anchor)['message_id'] == old
        db.execute("UPDATE messages SET platform_message_id='one' WHERE id=?", (new,))
        assert _shown_anchor(db, 'wa-1', columns, run, anchor)['message_id'] == new
        # A question between them may only be one from before the admission, saved again.
        between = new + 1
        db.execute('UPDATE messages SET id=? WHERE id=?', (new + 2, new))
        db.execute("INSERT INTO messages(id,session_id,role,content,timestamp) VALUES(?,'wa-1','user','Other request',500)", (between,))
        assert _shown_anchor(db, 'wa-1', columns, run, anchor)['message_id'] == old
        db.execute("UPDATE messages SET content='Earlier question',timestamp=100 WHERE id=?", (between,))
        assert _shown_anchor(db, 'wa-1', columns, run, anchor)['message_id'] == new + 2
