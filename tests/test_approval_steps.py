"""A reopened run records where each approval was requested, without its action."""
import json

from test_chat_snapshot import admit, chat, latest  # noqa: F401
from test_latest_tool_replay import record_tool


def test_replay_places_approvals_by_identity_only(chat):
    app, _, user, _ = chat
    run = admit(chat)
    journal, uid, rid = app.state.journal, user['id'], run['id']
    record_tool(chat, run)
    first = journal.event(uid, rid, 'approval', {'id': 'one', 'run_id': rid, 'command': 'PRIVATE COMMAND'})
    record_tool(chat, run, name='web_search')
    second = journal.event(uid, rid, 'approval', {'id': 'two', 'run_id': rid})
    # A placeholder later filled with its details keeps its first position.
    cursor = journal.event(uid, rid, 'approval', {'id': 'one', 'run_id': rid, 'command': 'PRIVATE COMMAND'})
    replay = latest(chat)['tool_replay']
    assert replay['approval_steps'] == [{'id': first, 'approval_id': 'one'}, {'id': second, 'approval_id': 'two'}]
    assert replay['cursor'] == cursor
    assert {event['name'] for event in replay['events']} == {'tool'}
    assert 'PRIVATE' not in json.dumps(replay)


def test_replay_ignores_malformed_or_foreign_approval_events(chat):
    app, _, user, _ = chat
    run = admit(chat)
    for data in ({}, {'id': 7}, {'id': ''}, {'id': 'x' * 201}, ['one'], {'id': 'one', 'run_id': 'another-run'}):
        app.state.journal.event(user['id'], run['id'], 'approval', data)
    assert latest(chat)['tool_replay']['approval_steps'] == []
