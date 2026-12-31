"""What the session list says about finished and running work; synthetic runs only."""
from contextlib import closing
import json
import sqlite3

from fastapi.testclient import TestClient
import pytest

from backend.runs import RunConflict, RunJournal
from test_auth import BASE, ORIGIN, enroll
from test_session_deletion import deletion_app  # noqa: F401  (fixture)
from test_session_telemetry import setup

ME = ('owner', 'default')


def finished(journal, key, *, session='cli-1', status='completed', user=ME):
    run, _ = journal.submit(*user, session, 'private input', key)
    journal.finish(user[0], run['id'], status, output='private output')
    return run['id']


def facts(journal, rid, user=ME):
    return journal.session_attention(*user, [rid])[rid]


def test_a_finished_run_is_unread_until_its_owner_sees_it(tmp_path):
    journal = RunJournal(tmp_path / 'runs.sqlite')
    first = finished(journal, 'one')
    assert facts(journal, first)['unread'] is True
    journal.mark_seen(*ME, first)
    assert facts(journal, first)['unread'] is False
    second = finished(journal, 'two')
    assert facts(journal, second)['unread'] is True
    journal.mark_seen(*ME, second)
    journal.mark_seen(*ME, first)  # A late request from another device.
    assert facts(journal, second)['unread'] is False, 'the mark never moves backwards'
    assert facts(RunJournal(journal.path), second)['unread'] is False, 'the mark survives a restart'


@pytest.mark.parametrize('status', ['failed', 'cancelled', 'unknown', 'waiting_for_approval'])
def test_only_a_completed_run_is_a_new_answer(tmp_path, status):
    journal = RunJournal(tmp_path / 'runs.sqlite')
    assert facts(journal, finished(journal, 'one', status=status))['unread'] is False


def test_answers_from_before_the_feature_are_not_unread(tmp_path):
    path = tmp_path / 'runs.sqlite'
    journal = RunJournal(path)
    old = finished(journal, 'old')
    with closing(journal.connect()) as c, c:  # The database as an earlier release left it.
        c.executescript('DROP TABLE session_seen; DROP TABLE session_seen_start;')
    journal = RunJournal(path)
    assert facts(journal, old)['unread'] is False
    assert facts(journal, finished(journal, 'new'))['unread'] is True


def test_marks_are_private_to_a_user_and_profile(tmp_path):
    journal = RunJournal(tmp_path / 'runs.sqlite')
    mine = finished(journal, 'mine')
    for user in (('other', 'default'), ('owner', 'other-profile')):
        with pytest.raises(KeyError):
            journal.mark_seen(*user, mine)
        assert journal.session_attention(*user, [mine]) == {}
    assert facts(journal, mine)['unread'] is True


def test_unfinished_work_cannot_be_marked_seen(tmp_path):
    journal = RunJournal(tmp_path / 'runs.sqlite')
    run, _ = journal.submit(*ME, 'cli-1', 'private', 'key')
    with pytest.raises(RunConflict):
        journal.mark_seen(*ME, run['id'])


def test_a_running_session_gives_its_latest_public_step_in_one_read(tmp_path, monkeypatch):
    journal = RunJournal(tmp_path / 'runs.sqlite')
    ids = []
    for index in range(2):
        run, _ = journal.submit(*ME, f's{index}', 'private', f'k{index}')
        journal.set_upstream('owner', run['id'], f'up{index}')
        ids.append(run['id'])
        journal.event('owner', run['id'], 'tool', {'event': 'tool.started', 'summary': f'read_file: old{index}.txt'})
        journal.event('owner', run['id'], 'tool', {'event': 'tool.started', 'summary': f'terminal: date {index}', 'arguments': 'SECRET'})
        journal.event('owner', run['id'], 'tool', {'event': 'tool.completed', 'status': 'completed'})
        journal.event('owner', run['id'], 'delta', {'text': 'SECRET "summary" text'})
    done = finished(journal, 'done', session='s9')
    journal.event('owner', done, 'tool', {'event': 'tool.started', 'summary': 'terminal: late'})
    statements, original = [], journal.connect

    def traced():
        connection = original()
        connection.set_trace_callback(statements.append)
        return connection
    monkeypatch.setattr(journal, 'connect', traced)
    result = journal.session_attention(*ME, [*ids, done])
    assert [result[rid]['step'] for rid in ids] == ['terminal: date 0', 'terminal: date 1']
    assert all(result[rid]['started_at'] > 0 and result[rid]['unread'] is False for rid in ids)
    assert result[done]['step'] is None, 'finished work has no current step'
    assert 'SECRET' not in json.dumps(result)
    assert len([s for s in statements if s.lstrip().upper().startswith('SELECT')]) == 2
    assert journal.session_attention(*ME, []) == {}


def test_a_step_with_an_unusable_summary_is_left_out(tmp_path):
    journal = RunJournal(tmp_path / 'runs.sqlite')
    run, _ = journal.submit(*ME, 'cli-1', 'private', 'key')
    journal.event('owner', run['id'], 'tool', {'event': 'tool.started', 'summary': {'nested': 'SECRET'}})
    assert facts(journal, run['id'])['step'] is None


def test_the_list_carries_the_facts_and_the_request_is_guarded(tmp_path):
    app, _ = setup(tmp_path)
    with TestClient(app, base_url=ORIGIN) as client:
        client.headers['Origin'] = ORIGIN
        enroll(client)
        with app.state.auth.store.transaction() as db:
            uid = db.execute('SELECT id FROM users').fetchone()['id']
        rid = finished(app.state.journal, 'key', user=(uid, 'default'))

        def row():
            return next(x for x in client.get(BASE + '/sessions?q=CLI').json()['items'] if x['id'] == 'cli-1')
        assert row()['attention'] == {'unread': True, 'step': None, 'started_at': row()['attention']['started_at']}
        csrf = client.headers.pop('X-CSRF-Token', None) or client.get(BASE + '/auth/me').json()['csrf_token']
        assert client.put(f'{BASE}/runs/{rid}/seen').status_code == 403
        assert row()['attention']['unread'] is True
        headers = {'X-CSRF-Token': csrf}
        assert client.put(f'{BASE}/runs/{rid}/seen', headers=headers).json() == {'seen': rid}
        assert row()['attention']['unread'] is False
        assert client.put(f'{BASE}/runs/{"0" * 32}/seen', headers=headers).status_code == 404


def test_a_session_without_app_runs_has_no_facts(tmp_path):
    app, _ = setup(tmp_path)
    with TestClient(app, base_url=ORIGIN) as client:
        client.headers['Origin'] = ORIGIN
        enroll(client)
        items = client.get(BASE + '/sessions?kind=all').json()['items']
        assert items and all(x['attention'] is None for x in items)


def test_deleting_a_session_removes_its_mark(deletion_app):  # noqa: F811
    app, client, user, _, _ = deletion_app
    journal = app.state.journal
    rid = finished(journal, 'key', user=(user['id'], 'default'))
    keep = finished(journal, 'other', session='wa-1', user=(user['id'], 'default'))
    for run in (rid, keep):
        journal.mark_seen(user['id'], 'default', run)
    assert client.request('DELETE', BASE + '/sessions/cli-1', json={'confirm': True}).status_code == 200
    with closing(journal.connect()) as c:
        assert [row['session_id'] for row in c.execute('SELECT session_id FROM session_seen')] == ['wa-1']


def test_sessions_that_need_the_owner_or_run_come_before_newer_pages(tmp_path):
    app, home = setup(tmp_path)
    with closing(sqlite3.connect(home / 'state.db')) as db, db:
        db.executemany('INSERT INTO sessions(id,title,source,started_at,last_activity_at) VALUES(?,?,?,?,?)',
                       [(f'n{i:02}', f'Newer {i}', 'api_server', 10_000 + i, 10_000 + i) for i in range(35)]
                       + [(name, name, 'api_server', at, at) for name, at in (('asks', 50), ('works', 60), ('over', 70))])
    with TestClient(app, base_url=ORIGIN) as client:
        client.headers['Origin'] = ORIGIN
        enroll(client)
        with app.state.auth.store.transaction() as db:
            uid = db.execute('SELECT id FROM users').fetchone()['id']
        journal = app.state.journal
        for name, status in (('asks', 'waiting_for_approval'), ('works', 'running'), ('over', 'running')):
            run, _ = journal.submit(uid, 'default', name, 'private', name)
            journal.set_upstream(uid, run['id'], 'up-' + name)
            if status != 'running':
                journal.finish(uid, run['id'], status)
            if name == 'over':
                journal.finish(uid, run['id'], 'completed', output='done')
        journal.submit('someone-else', 'default', 'n03', 'private', 'theirs')

        def page(offset, query=''):
            return client.get(f'{BASE}/sessions?limit=30&offset={offset}{query}').json()
        first, second = page(0), page(30)
        ids = [item['id'] for item in first['items'] + second['items']]
        assert ids[:4] == ['asks', 'works', 'n34', 'n33'], 'finished work and other accounts change nothing'
        assert len(ids) == len(set(ids)) == first['total'], 'no session is lost or repeated between pages'
        assert ids.index('over') >= 30
        assert [item['id'] for item in page(0, '&q=Newer')['items']][:2] == ['n34', 'n33'], 'a search still filters'


@pytest.mark.asyncio
@pytest.mark.parametrize('saved', [False, True])
async def test_a_short_background_save_during_the_last_check_does_not_fail_the_list(tmp_path, monkeypatch, saved):
    from backend import session_deletion as module
    app, _ = setup(tmp_path)
    journal, reads, writers = app.state.journal, [], []
    original, pause = module.SessionDeletion._list_snapshot, module.asyncio.sleep

    def snapshot(self, *args):
        result = original(self, *args)
        reads.append(1)
        if len(reads) == 1:
            writer = sqlite3.connect(journal.path, isolation_level=None, check_same_thread=False)
            writer.execute('BEGIN EXCLUSIVE')
            if saved:
                writer.execute('CREATE TABLE synthetic_save(x)')
            writers.append(writer)
        return result

    async def save_ends(delay):
        while writers:
            writer = writers.pop()
            writer.execute('COMMIT')
            writer.close()
        await pause(0)

    monkeypatch.setattr(module.SessionDeletion, '_list_snapshot', snapshot)
    monkeypatch.setattr(module.asyncio, 'sleep', save_ends)
    try:
        page = await module.SessionDeletion(journal).read_list(
            app.state.catalog, dict(id='owner', role='owner', profile='default'), 30, 0, '', 'all')
    finally:
        for writer in writers:
            writer.close()
    assert page['items']
    assert len(reads) == (2 if saved else 1), 'a real change is still read again, once'
