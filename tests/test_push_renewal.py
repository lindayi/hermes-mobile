"""A browser keeps its push registration across sign-ins. Synthetic stores, no network."""
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.notification_policy import default_preferences
from backend.notifications import NotificationService, build_notifications_router
from test_auth import BASE, VirtualAuthenticator, enroll, login
from test_notifications import subscription

DAY = 86400


@pytest.fixture
def app():
    """Real auth, real router and a fake sender around one disposable database."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.auth import AuthService, build_auth_router
    from test_auth import BOOTSTRAP, ORIGIN
    with tempfile.TemporaryDirectory() as root:
        now, sent = [1800000000.0], []

        def send(**kwargs):
            sent.append(kwargs)
            return SimpleNamespace(status_code=201)

        auth = AuthService(Path(root) / 'auth.db', clock=lambda: now[0], bootstrap_secret=BOOTSTRAP)
        service = NotificationService(Path(root) / 'n.db', vapid_private_key='fixture', vapid_public_key='fixture',
                                      send_push=send, clock=lambda: now[0], session_validator=auth.is_session_active)
        api = FastAPI()
        api.include_router(build_auth_router(auth), prefix=BASE)
        api.include_router(build_notifications_router(service, auth), prefix=BASE)
        client = TestClient(api, base_url=ORIGIN)
        client.headers['Origin'] = ORIGIN
        authenticator, enrolled = enroll(client, authenticator=VirtualAuthenticator())
        yield SimpleNamespace(service=service, client=client, now=now, sent=sent, authenticator=authenticator,
                              user=enrolled.json()['user']['id'])


@pytest.fixture
def local(tmp_path):
    active, sent, now = {('alice', 'old'), ('alice', 'new'), ('bob', 'bob-phone')}, [], [1000.0]

    def send(**kwargs):
        sent.append(kwargs)
        return SimpleNamespace(status_code=201)

    service = NotificationService(tmp_path / 'n.db', 'private', 'public', send_push=send,
                                  clock=lambda: now[0], session_validator=lambda u, d: (u, d) in active)
    return SimpleNamespace(service=service, active=active, sent=sent, now=now)


def holders(service):
    with service._db() as db:
        return [tuple(row) for row in db.execute('SELECT user_id,device_id FROM subscriptions ORDER BY user_id')]


def save(service, user, device, **changes):
    return service.set_preferences(user, device, {**service.get_preferences(user, device), **changes})


def sign_in_again(app):
    result = login(app.client, app.authenticator)
    app.client.headers['X-CSRF-Token'] = result.json()['csrf_token']


def test_completion_reaches_the_phone_after_session_expiry_prune_and_new_sign_in(app):
    register = lambda: app.client.post(BASE + '/push/subscriptions', json=subscription())
    assert register().status_code == 201
    app.now[0] += 91 * DAY
    assert app.service.flush()['pruned'] == 1
    assert holders(app.service) == []
    sign_in_again(app)
    # Without renewal nothing is queued, which is the silent failure being fixed.
    app.service.ingest(app.user, 'before-renewal', 'Done', 'Lost', category='completion')
    assert app.service.flush()['sent'] == 0
    assert register().status_code == 201
    app.service.ingest(app.user, 'after-renewal', 'Done', 'The report is ready', category='completion')
    assert app.service.flush()['sent'] == 1
    assert len(app.sent) == 1


def test_renewal_still_needs_csrf_and_a_live_session(app):
    app.client.headers.pop('X-CSRF-Token')
    assert app.client.post(BASE + '/push/subscriptions', json=subscription()).status_code == 403
    app.client.cookies.clear()
    assert app.client.post(BASE + '/push/subscriptions', json=subscription()).status_code == 401


def test_a_session_revoked_while_it_waits_cannot_overwrite_a_newer_registration(app):
    from fastapi.testclient import TestClient
    from test_auth import ORIGIN
    newer = TestClient(app.client.app, base_url=ORIGIN)
    newer.headers['Origin'] = ORIGIN
    newer.headers['X-CSRF-Token'] = login(newer, app.authenticator).json()['csrf_token']
    auth_validator, raced = app.service.session_validator, []

    def validator(user, device):
        active = auth_validator(user, device)
        if not raced:  # The older request passed its check and now waits for the writer.
            raced.append(device)
            assert newer.post(BASE + '/push/subscriptions', json=subscription()).status_code == 201
            assert app.client.post(BASE + '/auth/logout').status_code < 300
        return active

    app.service.session_validator = validator
    stale = app.client.post(BASE + '/push/subscriptions', json=subscription())
    assert raced and stale.status_code == 401
    [(user, device)] = holders(app.service)
    assert (user, device != raced[0]) == (app.user, True)
    app.service.ingest(app.user, 'after', 'Done', 'Finished', category='completion')
    assert app.service.flush()['pruned'] == 0
    assert len(app.sent) == 1 and holders(app.service) == [(user, device)]


def test_new_session_takes_over_an_endpoint_the_old_session_still_holds(local):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    service.ingest('alice', 'queued', 'Done', 'Queued before the new sign-in', category='completion')
    service.subscribe('alice', 'new', subscription())
    assert holders(service) == [('alice', 'new')]
    local.active.discard(('alice', 'old'))
    assert service.flush()['sent'] == 1


@pytest.mark.parametrize('off', ['master', 'category'])
def test_a_move_drops_queued_notices_the_new_session_has_turned_off(local, off):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    categories = service.get_preferences('alice', 'new')['categories']
    disabled = {'enabled': False} if off == 'master' else {'categories': {**categories, 'completion': False}}
    save(service, 'alice', 'new', **disabled)
    service.ingest('alice', 'queued', 'Done', 'Finished before the move', category='completion')
    service.ingest('alice', 'other', 'Approve', 'Needs a decision', category='attention')
    service.subscribe('alice', 'new', subscription())
    save(service, 'alice', 'new', enabled=True, categories=categories)
    service.flush()
    bodies = ''.join(call['data'] for call in local.sent)
    assert 'Finished before the move' not in bodies
    assert ('Needs a decision' in bodies) == (off == 'category')


def test_another_users_endpoint_is_still_refused_and_left_alone(local):
    local.service.subscribe('alice', 'old', subscription())
    with pytest.raises(PermissionError):
        local.service.subscribe('bob', 'bob-phone', subscription())
    assert holders(local.service) == [('alice', 'old')]


@pytest.mark.parametrize('pruned', [False, True])
def test_old_preferences_follow_the_browser_and_a_disabled_master_stays_disabled(local, pruned):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    saved = save(service, 'alice', 'old', enabled=False, hide_details=True)
    if pruned:
        local.active.discard(('alice', 'old'))
        assert service.flush()['pruned'] == 1
    result = service.subscribe('alice', 'new', subscription())
    assert result['preferences'] == saved
    assert service.get_preferences('alice', 'new') == saved
    service.ingest('alice', 'quiet', 'Done', 'Must not be pushed', category='completion')
    assert service.flush()['sent'] == 0 and local.sent == []


@pytest.mark.parametrize('pruned', [False, True])
def test_choices_already_saved_on_the_new_session_win(local, pruned):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    save(service, 'alice', 'old', enabled=False)
    chosen = save(service, 'alice', 'new', hide_details=True)
    if pruned:
        local.active.discard(('alice', 'old'))
        service.flush()
    assert 'preferences' not in service.subscribe('alice', 'new', subscription())
    assert service.get_preferences('alice', 'new') == chosen


def test_preferences_never_cross_accounts_when_a_browser_changes_hands(local):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    kept = save(service, 'alice', 'old', enabled=False)
    local.active.discard(('alice', 'old'))
    service.flush()
    assert 'preferences' not in service.subscribe('bob', 'bob-phone', subscription())
    assert service.get_preferences('bob', 'bob-phone') == default_preferences()
    local.active.discard(('bob', 'bob-phone'))
    service.flush()
    assert service.subscribe('alice', 'new', subscription())['preferences'] == kept


def test_move_and_preferences_are_one_transaction(local):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    save(service, 'alice', 'old', enabled=False)
    with service._db() as db:
        db.execute('''CREATE TRIGGER reject_copy BEFORE INSERT ON push_preferences
                      BEGIN SELECT RAISE(ABORT,'simulated disk error'); END''')
    with pytest.raises(Exception, match='simulated disk error'):
        service.subscribe('alice', 'new', subscription())
    assert holders(service) == [('alice', 'old')]
    assert service.get_preferences('alice', 'new') == default_preferences()


def test_a_prune_that_started_earlier_cannot_delete_the_renewed_registration(local):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    service.ingest('alice', 'racing', 'Done', 'Finished while signing in', category='completion')
    checks = []

    def validator(user, device):
        if device == 'old':
            checks.append(device)
            if len(checks) == 2:  # The unlocked per-row check, after the first prune pass.
                service.session_validator = lambda u, d: d == 'new'
                service.subscribe('alice', 'new', subscription())
                service.session_validator = validator
                return False
        return True

    service.session_validator = validator
    assert service.flush()['pruned'] == 0
    assert holders(service) == [('alice', 'new')]
    assert service.flush()['sent'] == 1


@pytest.mark.parametrize('status', [404, 410])
def test_a_gone_answer_for_the_old_session_keeps_the_renewed_registration_and_its_notices(local, status):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    service.ingest('alice', 'racing', 'Done', 'Finished while signing in', category='completion')
    answers = [status, 201]

    def send(**kwargs):
        local.sent.append(kwargs)
        if len(local.sent) == 1:  # The browser signs in again while this send is in flight.
            service.subscribe('alice', 'new', subscription())
        return SimpleNamespace(status_code=answers[len(local.sent) - 1])

    service.send_push = send
    first = service.flush()
    assert first['pruned'] == 0
    assert holders(service) == [('alice', 'new')]
    assert first['sent'] + service.flush()['sent'] == 1
    assert len(local.sent) == 2


def test_a_gone_answer_still_removes_the_registration_it_was_sent_to(local):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    service.ingest('alice', 'gone', 'Done', 'Finished', category='completion')
    service.send_push = lambda **_: SimpleNamespace(status_code=410)
    assert service.flush()['pruned'] == 1
    assert holders(service) == []


def test_a_notice_claimed_during_a_move_uses_the_new_sessions_privacy_choice(local):
    service = local.service
    service.subscribe('alice', 'old', subscription())
    save(service, 'alice', 'new', hide_details=True)
    service.ingest('alice', 'racing', 'Done', 'Private result', category='completion')
    checks = []

    def validator(user, device):
        checks.append(device)
        if len(checks) == 2:
            service.session_validator = lambda *_: True
            service.subscribe('alice', 'new', subscription())
            service.session_validator = validator
        return True

    service.session_validator = validator
    service.flush()
    service.flush()
    assert len(local.sent) == 1
    assert 'Private result' not in local.sent[0]['data']
