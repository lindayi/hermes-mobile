"""A chat that continues in another native session after compression says so."""
from contextlib import closing
import sqlite3

import pytest

from backend import chat_snapshot
from test_auth import BASE
from test_photo_attachments import photo_client


def lineage(home, *children, ended='compression'):
    with closing(sqlite3.connect(home / 'state.db')) as db, db:
        db.execute('ALTER TABLE sessions ADD COLUMN end_reason TEXT')
        db.execute('ALTER TABLE sessions ADD COLUMN model_config TEXT')
        db.execute("UPDATE sessions SET end_reason=? WHERE id='wa-1'", (ended,))
        for sid, parent, source, config, reason in children:
            db.execute('INSERT INTO sessions(id,title,source,started_at,parent_session_id,model_config,end_reason) VALUES(?,?,?,?,?,?,?)',
                       (sid, sid, source, 9, parent, config, reason))


def latest(client, sid='wa-1', query='latest=true&limit=1'):
    response = client.get(f'{BASE}/sessions/{sid}/messages?{query}')
    assert response.status_code == 200, response.text
    return response.json()


def test_latest_read_names_the_newest_continuation(tmp_path):
    with photo_client(tmp_path) as (_, client):
        assert 'continued_in' not in latest(client)
        lineage(tmp_path / 'native', ('wa-2', 'wa-1', 'whatsapp', '{}', 'compression'), ('wa-3', 'wa-2', 'whatsapp', '{}', None),
                ('helper', 'wa-1', 'subagent', '{}', None))
        assert latest(client)['continued_in'] == 'wa-3'
        assert latest(client, 'wa-2')['continued_in'] == 'wa-3'
        assert 'continued_in' not in latest(client, 'wa-3')
        assert 'continued_in' not in latest(client, query='limit=1&offset=0'), 'an older page is not about now'


def test_a_reset_branch_or_unclear_line_is_not_a_continuation(tmp_path):
    for number, (ended, children) in enumerate((
            ('session_reset', [('wa-2', 'wa-1', 'whatsapp', '{}', None)]),
            ('compression', [('wa-2', 'wa-1', 'whatsapp', '{"_branched_from":"wa-1"}', None)]),
            ('compression', [('wa-2', 'wa-1', 'whatsapp', '{}', None), ('wa-3', 'wa-1', 'whatsapp', '{}', None)]),
            ('compression', [('wa-2', 'wa-1', 'whatsapp', 'not json', None)]))):
        with photo_client(tmp_path / str(number)) as (_, client):
            lineage(tmp_path / str(number) / 'native', *children, ended=ended)
            assert 'continued_in' not in latest(client)


def test_a_deleted_continuation_is_not_named(tmp_path):
    with photo_client(tmp_path) as (app, client):
        lineage(tmp_path / 'native', ('wa-2', 'wa-1', 'whatsapp', '{}', None))
        user = client.get(BASE + '/auth/me').json()['user']
        with closing(app.state.journal.connect()) as db, db:
            db.execute('INSERT INTO session_deletions VALUES(?,?,?,?,?,?)', (user['id'], 'default', 'wa-2', 'op', 'deleted', 1))
        assert 'continued_in' not in latest(client)


@pytest.mark.parametrize('moment', ['lineage', 'unclear lineage', 'photo details', 'photo details of an older page'])
def test_deletion_that_starts_during_a_late_lookup_stops_the_reply(tmp_path, monkeypatch, moment):
    """The transcript is read first. What is looked up after it must not outlive a deletion."""
    with photo_client(tmp_path) as (app, client):
        user, calls = client.get(BASE + '/auth/me').json()['user'], []

        def during(owner, name):
            original = getattr(owner, name)

            def deleted_meanwhile(*args, **kwargs):
                value = original(*args, **kwargs)
                calls.append(name)
                app.state.journal.claim_deletion(user['id'], 'default', 'wa-1')
                if moment == 'unclear lineage':
                    raise PermissionError('Ambiguous compression')
                return value
            monkeypatch.setattr(owner, name, deleted_meanwhile)

        if moment.startswith('photo'):
            read = chat_snapshot.conversation_snapshot

            def with_photo(*args, **kwargs):
                result = read(*args, **kwargs)
                result['items'][0]['attachment_ids'] = ['a' * 32]
                return result
            monkeypatch.setattr(chat_snapshot, 'conversation_snapshot', with_photo)
            during(app.state.attachments, 'metadata_for_history_batch')
        else:
            during(app.state.background_delivery, '_lineage')
        query = 'limit=100&offset=0' if moment.endswith('older page') else 'latest=true'
        response = client.get(f'{BASE}/sessions/wa-1/messages?{query}')
        assert len(calls) == 1
        assert response.status_code == 409, response.text
        assert 'items' not in response.json()
