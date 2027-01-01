"""A delivered result outlives its chat: pruned or deleted chats must not block a release."""
import json
import sqlite3

import pytest

from deploy import native_controls_release as release
from test_native_notification_release_callbacks import (
    activate, create_owned_ack, create_unacked_owned_receipt, probe_under_owned_lock,
    setup_controller_release, setup_release, under_owned_lock,
)


def scope_of(callbacks):
    return json.dumps(['default', str(callbacks.home)], separators=(',', ':'))


def remove_chat(app, callbacks, *, tombstone=False):
    """Hermes retention removes the native row; an owner deletion also leaves a tombstone."""
    with sqlite3.connect(callbacks.home / 'state.db') as db:
        assert db.execute("DELETE FROM sessions WHERE id='chat'").rowcount == 1
    if tombstone:
        add_tombstone(app)


def add_tombstone(app):
    with app.journal.connect() as db:
        db.execute('''INSERT INTO session_deletions
            (user_id,profile,session_id,operation_id,state,created_at)
            VALUES('owner','default','chat','synthetic-operation','deleted',1)''')


@pytest.mark.parametrize('tombstone', [False, True])
@pytest.mark.parametrize('removed_before', ['capture', 'handoff', 'probe', 'rollback'])
def test_delivered_result_of_a_removed_chat_passes_every_phase(tmp_path, removed_before, tombstone):
    app, outbox, native, paths, callbacks, baseline, old, candidate, event = setup_release(tmp_path)
    create_owned_ack(app, outbox, event, scope_of(callbacks))
    before = outbox.path.read_bytes()

    def reach(phase):
        if phase == removed_before:
            remove_chat(app, callbacks, tombstone=tombstone)

    with callbacks:
        reach('capture')
        under_owned_lock(paths, lambda: callbacks.capture(baseline))
        reach('handoff')
        under_owned_lock(paths, lambda: callbacks.handoff(candidate))
        reach('probe')
        activate(native, paths, candidate)
        assert probe_under_owned_lock(paths, callbacks, candidate) is True
        reach('rollback')
        activate(native, paths, old)
        results = []
        under_owned_lock(paths, lambda: results.append(callbacks.verify_rollback(old, baseline)))
        assert results == [True]
    assert outbox.path.read_bytes() == before


def test_controller_releases_with_a_delivered_result_of_a_removed_chat(tmp_path, monkeypatch):
    app, _, _, paths, callbacks, args, old, _ = setup_controller_release(tmp_path, monkeypatch)
    remove_chat(app, callbacks)
    with callbacks:
        release.deploy(paths, idle_timeout=0, **args)
    assert json.loads((paths.state / 'status.json').read_text())['status'] == 'succeeded'
    assert (paths.state / 'current').resolve() != old
    with sqlite3.connect(paths.database) as db:
        assert db.execute('SELECT COUNT(*) FROM deployment_gate').fetchone() == (0,)


def test_undelivered_result_of_a_removed_chat_still_blocks(tmp_path):
    app, _, _, paths, callbacks, baseline, _, _, _ = setup_release(tmp_path)
    remove_chat(app, callbacks)
    with callbacks, pytest.raises(RuntimeError, match='unknown or inconsistent'):
        under_owned_lock(paths, lambda: callbacks.capture(baseline))


@pytest.mark.parametrize('problem,error', [
    ('missing', 'receipt is unavailable'),
    ('another-chat', 'receipt is inconsistent'),
    ('unacknowledged', 'acknowledgement is still pending'),
])
def test_removed_chat_still_needs_its_exact_receipt(tmp_path, problem, error):
    app, outbox, _, paths, callbacks, baseline, _, _, event = setup_release(tmp_path)
    scope = scope_of(callbacks)
    if problem == 'unacknowledged':
        item, receipt_id = create_unacked_owned_receipt(app, outbox, event, scope)
        outbox.ack(event_id=item['event_id'], payload_sha256=item['payload_sha256'],
                   lease_token=item['lease_token'], receipt_id=receipt_id)
    else:
        create_owned_ack(app, outbox, event, scope)
        with app.notifications._db() as db:
            if problem == 'missing':
                db.execute('DELETE FROM background_receipts')
            else:
                db.execute("UPDATE inbox SET session_id='another-chat'")
    remove_chat(app, callbacks)
    callbacks.sleep = lambda _: None
    with callbacks, pytest.raises(RuntimeError, match=error):
        under_owned_lock(paths, lambda: callbacks.capture(baseline))


@pytest.mark.parametrize('problem', [
    'no-run', 'ambiguous-run', 'another-owner', 'another-origin', 'another-parent',
    'chat-still-exists'])
def test_removed_chat_needs_one_owner_run_and_one_chat_identity(tmp_path, problem):
    app, outbox, _, paths, callbacks, baseline, _, _, event = setup_release(
        tmp_path, with_event=False)
    changes = {'another-origin': {'origin_session_id': 'another-chat'},
               'another-parent': {'parent_session_id': 'another-chat'}}.get(problem, {})
    event = {**event, **changes}
    outbox.capture(event, {'summary': 'Synthetic result'}, route='owned')
    create_owned_ack(app, outbox, event, scope_of(callbacks))
    if problem == 'chat-still-exists':
        # A tombstone beside a surviving native row is an unfinished deletion.
        add_tombstone(app)
    else:
        remove_chat(app, callbacks)
    with app.journal.connect() as db:
        if problem == 'no-run':
            db.execute("UPDATE runs SET upstream_id='another-run'")
        elif problem == 'another-owner':
            db.execute("UPDATE runs SET user_id='member'")
    if problem == 'ambiguous-run':
        with app.journal.connect() as db:
            db.execute('''INSERT INTO runs(id,user_id,profile,session_id,input,idempotency_key,
                status,upstream_id,created_at,updated_at)
                SELECT 'second-run',user_id,profile,session_id,input,'second-key',
                status,upstream_id,created_at,updated_at FROM runs''')
    with callbacks, pytest.raises(RuntimeError, match='unknown or inconsistent'):
        under_owned_lock(paths, lambda: callbacks.capture(baseline))
