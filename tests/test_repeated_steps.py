"""Hermes saves steps again when it compresses a chat. Each step shows once, after its own call."""
import json
import sqlite3

import pytest

from backend.native_catalog import NativeCatalog
from test_chat_snapshot import admit, chat, latest, persist  # noqa: F401
from test_guidance_history import guidance

FULL = '{"output": "a long result", "exit_code": 0}'
SHORT = '[terminal] ran `ls` -> exit 0, 1 lines output'


def call(*ids, arguments='{"command": "ls"}'):
    return json.dumps([{'id': i, 'function': {'name': 'terminal', 'arguments': arguments}} for i in ids])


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
