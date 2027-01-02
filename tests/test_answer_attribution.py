"""The page names a run as answered only when it holds that run's proven answer."""
import pytest

from test_auth import BASE
from test_chat_snapshot import admit, chat, latest, persist  # noqa: F401  (fixture)


def finish(chat, run, output='OK'):  # noqa: F811
    chat[0].state.journal.finish(chat[2]['id'], run['id'], 'completed', output=output)


def turn(chat, text, answer='OK'):  # noqa: F811
    persist(chat, [('user', text, None), ('assistant', answer, None)])


def test_a_saved_answer_names_its_run(chat):  # noqa: F811
    run = admit(chat)
    turn(chat, 'Next turn')
    finish(chat, run)
    body = latest(chat)
    assert body['run'] is None and body['answered_run_id'] == run['id']


def test_an_equal_answer_in_a_later_turn_is_not_proof(chat):  # noqa: F811
    run = admit(chat)
    turn(chat, 'Next turn')
    finish(chat, run)
    for index in range(3):
        turn(chat, f'Later question {index}')
    page = latest(chat, '&limit=2')
    assert [row['content'] for row in page['items']] == ['Later question 2', 'OK']
    assert page['last_run']['id'] == run['id'] and page['answered_run_id'] is None
    older = chat[1].get(BASE + '/sessions/wa-1/messages?limit=100&offset=0').json()
    assert older['answered_run_id'] == run['id'], 'the older page holds the real answer'


def test_only_the_question_of_the_run_on_the_page_is_not_an_answer(chat):  # noqa: F811
    run = admit(chat)
    turn(chat, 'Next turn')
    finish(chat, run)
    page = chat[1].get(BASE + '/sessions/wa-1/messages?limit=1&offset=1').json()
    assert [row['content'] for row in page['items']] == ['Next turn']
    assert page['answered_run_id'] is None


def test_a_journal_answer_placed_before_a_later_turn_names_its_run(chat):  # noqa: F811
    app, _, user, _ = chat
    run = admit(chat)
    app.state.journal.event(user['id'], run['id'], 'delta', {'text': 'Checking.'})
    turn(chat, 'Next turn')
    finish(chat, run)
    turn(chat, 'Later question')
    body = latest(chat)
    assert body['run'] is None and body['answered_run_id'] == run['id']


@pytest.mark.parametrize('status', ['running', 'failed', 'cancelled'])
def test_a_run_without_a_completed_answer_is_never_named(chat, status):  # noqa: F811
    app, _, user, _ = chat
    run = admit(chat)
    turn(chat, 'Next turn')
    if status == 'running':
        app.state.journal.set_upstream(user['id'], run['id'], 'upstream')
    else:
        app.state.journal.finish(user['id'], run['id'], status)
    assert latest(chat)['answered_run_id'] is None


def test_an_answer_after_a_compression_in_its_own_turn_is_still_the_answer(chat):  # noqa: F811
    """Hermes then saves a summary that repeats the request. It is not a new question."""
    import sqlite3
    import time
    from test_context_compression_presentation import END, PREFIXES, RESTATED
    app, _, user, path = chat
    with sqlite3.connect(path) as db:
        for column in ('active INTEGER DEFAULT 1', 'compacted INTEGER DEFAULT 0', '_compressed_summary INTEGER DEFAULT 0'):
            db.execute('ALTER TABLE messages ADD COLUMN ' + column)
    run = admit(chat)
    app.state.journal.event(user['id'], run['id'], 'delta', {'text': 'Checking.'})
    at = time.time() + 1
    with sqlite3.connect(path) as db:
        for role, content, active, flag in (
                ('user', 'Next turn', 0, 0), ('assistant', 'First step', 0, 0),
                ('user', PREFIXES[0] + '\nBody\n\n' + END + RESTATED + 'Next turn', 1, 1),
                ('assistant', 'Last step', 1, 0), ('assistant', 'The answer', 1, 0)):
            db.execute('INSERT INTO messages(session_id,role,content,timestamp,active,compacted,_compressed_summary)'
                       " VALUES('wa-1',?,?,?,?,?,?)", (role, content, at, active, 1 - active, flag))
    finish(chat, run, 'The answer')
    body = latest(chat)
    assert body['run'] and (body['run']['id'], body['run']['status'], body['run']['output']) == (
        run['id'], 'completed', 'The answer')
    assert [row['content'] for row in body['items'] if row['role'] in ('user', 'assistant')] == ['Retained answer']
