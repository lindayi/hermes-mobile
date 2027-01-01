"""Queue routes: real app, auth and SQLite; only the native HTTP is isolated."""
import sqlite3
import time
from contextlib import closing

import httpx
import pytest
from fastapi.testclient import TestClient

from backend.app import create_app
from backend.hermes_client import GatewayClient
from test_auth import BASE, ORIGIN
from test_steering import CAP, environment

QUEUE = BASE + '/sessions/wa-1/queue'


def wait(predicate, seconds=3):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(.01)
    return False


def upstream(posts):
    """Native HTTP: every accepted run gets its own ID and stays running."""
    def handler(request):
        if request.url.path == '/v1/runs' and request.method == 'POST':
            import json
            posts.append(json.loads(request.content))
            return httpx.Response(202, json={'run_id': f'native-{len(posts)}', 'status': 'started'})
        if request.url.path.endswith('/events'):
            return httpx.Response(503)
        if request.url.path.endswith('/messages'):
            return httpx.Response(200, json={'session_id': 'wa-1', 'data': []})
        if request.url.path == '/v1/capabilities':
            return httpx.Response(200, json=CAP)
        rid = request.url.path.rsplit('/', 1)[-1]
        return httpx.Response(200, json={'run_id': rid, 'status': 'running'})
    return handler


def add(client, text, key=None, **extra):
    return client.post(QUEUE, json={'input': text, 'idempotency_key': key or 'key-' + text, **extra})


def test_queue_can_be_listed_changed_and_is_sent_after_the_run(tmp_path):
    posts = []
    with environment(tmp_path, upstream(posts)) as (app, client, user, rid, _):
        app.state.orchestrator.recovery_interval = .02
        assert client.get(QUEUE).json() == {'items': [], 'revision': 0, 'limit': 20, 'paused': None, 'waiting': None, 'sent': None}
        first = add(client, 'one')
        assert first.status_code == 201
        add(client, 'two')
        third = add(client, 'three').json()['items'][2]
        edited = client.patch(QUEUE + '/' + third['id'], json={'input': 'changed', 'revision': 1})
        assert edited.status_code == 200 and edited.json()['items'][2]['input'] == 'changed'
        moved = client.post(QUEUE + '/' + third['id'] + '/next', json={'revision': 2})
        assert [i['input'] for i in moved.json()['items']] == ['changed', 'one', 'two']
        assert 'current run' in moved.json()['notice']
        one = first.json()['items'][0]
        assert client.request('DELETE', QUEUE + '/' + one['id'], json={'revision': 1}).status_code == 200
        assert [i['input'] for i in client.get(QUEUE).json()['items']] == ['changed', 'two']
        assert not posts
        app.state.journal.finish(user['id'], rid, 'completed')
        assert wait(lambda: posts)
        assert [body['input'] for body in posts] == ['changed']
        shown = client.get(BASE + '/sessions/wa-1/messages?latest=true').json()
        assert shown['run']['input'] == 'changed'
        assert [i['input'] for i in client.get(QUEUE).json()['items']] == ['two']


def test_conflicts_and_bad_requests_change_nothing(tmp_path):
    with environment(tmp_path, upstream([])) as (_, client, _, _, _):
        item = add(client, 'one').json()['items'][0]
        path = QUEUE + '/' + item['id']
        client.patch(path, json={'input': 'phone', 'revision': 1})
        stale = client.patch(path, json={'input': 'laptop', 'revision': 1})
        assert stale.status_code == 409 and 'another device' in stale.json()['detail']
        for response, status in (
                (add(client, ' '), 422), (add(client, 'x' * 100001, key='long'), 422),
                (add(client, 'photo', attachments=['a' * 32]), 409), (add(client, 'photo', attachments=['a']), 422),
                (add(client, 'photo', photos=['a' * 32]), 422),
                (client.post(QUEUE, content=b'not json'), 422), (client.post(QUEUE, json=[]), 422),
                (client.patch(path, json={'input': 'x'}), 422),
                (client.request('DELETE', path), 422),
                (client.patch(QUEUE + '/missing', json={'input': 'x', 'revision': 1}), 404),
                (client.post(BASE + '/sessions/unknown/queue', json={'input': 'x', 'idempotency_key': 'k'}), 404)):
            assert response.status_code == status, response.text
        assert [i['input'] for i in client.get(QUEUE).json()['items']] == ['phone']


@pytest.mark.parametrize('failure,status', [('csrf', 403), ('origin', 403), ('anonymous', 401)])
def test_every_change_needs_the_same_authority_as_a_run(tmp_path, failure, status):
    with environment(tmp_path, upstream([])) as (_, client, _, _, _):
        item = add(client, 'one').json()['items'][0]
        path = QUEUE + '/' + item['id']
        cookies = dict(client.cookies)
        if failure == 'csrf':
            client.headers.pop('X-CSRF-Token')
        if failure == 'origin':
            client.headers['Origin'] = 'https://wrong.invalid'
        if failure == 'anonymous':
            client.cookies.clear()
        calls = [client.post(QUEUE, json={'input': 'x', 'idempotency_key': 'k'}),
                 client.patch(path, json={'input': 'x', 'revision': 1}),
                 client.request('DELETE', path, json={'revision': 1}),
                 client.post(path + '/next', json={'revision': 1}),
                 client.post(QUEUE + '/resume')]
        assert [response.status_code for response in calls] == [status] * 5
        if failure == 'anonymous':
            assert client.get(QUEUE).status_code == 401
            client.cookies.update(cookies)
        assert [i['input'] for i in client.get(QUEUE).json()['items']] == ['one']


def test_another_user_cannot_see_or_change_a_queue(tmp_path):
    with environment(tmp_path, upstream([])) as (app, client, user, _, _):
        item = add(client, 'one').json()['items'][0]
        with closing(sqlite3.connect(app.state.journal.path)) as c, c:
            c.execute("UPDATE message_queues SET user_id='someone'")
            c.execute("UPDATE message_queue_items SET user_id='someone'")
        assert client.get(QUEUE).json()['items'] == []
        assert client.patch(QUEUE + '/' + item['id'], json={'input': 'x', 'revision': 1}).status_code == 404
        assert client.request('DELETE', QUEUE + '/' + item['id'], json={'revision': 1}).status_code == 404


def test_a_request_key_tells_whether_that_message_was_accepted(tmp_path):
    """For a device that lost the reply. Asking changes nothing and shows no text."""
    with environment(tmp_path, upstream([])) as (app, client, user, _, _):
        assert client.get(QUEUE + '?key=key-one').json()['receipt'] == {'idempotency_key': 'key-one', 'state': None}
        item = add(client, 'one').json()['items'][0]
        before = client.get(QUEUE).json()
        assert client.get(QUEUE + '?key=key-one').json() == {
            **before, 'receipt': {'idempotency_key': 'key-one', 'state': 'queued'}}
        assert client.get(QUEUE + '?key=other').json()['receipt']['state'] is None
        client.request('DELETE', QUEUE + '/' + item['id'], json={'revision': 1})
        assert client.get(QUEUE + '?key=key-one').json()['receipt']['state'] == 'removed'
        with closing(sqlite3.connect(app.state.journal.path)) as c, c:
            c.execute("UPDATE message_queue_items SET state='sent'")
        assert client.get(QUEUE + '?key=key-one').json()['receipt']['state'] == 'sent'
        assert client.get(QUEUE + '?key=' + 'k' * 129).status_code == 422
        with closing(sqlite3.connect(app.state.journal.path)) as c, c:
            c.execute("UPDATE message_queue_items SET user_id='someone'")
        assert client.get(QUEUE + '?key=key-one').json()['receipt']['state'] is None


def test_deleted_chat_has_no_queue(tmp_path):
    with environment(tmp_path, upstream([])) as (app, client, user, rid, _):
        add(client, 'one')
        app.state.journal.finish(user['id'], rid, 'failed')
        app.state.orchestrator.claim_deletion(user, 'wa-1')
        assert client.get(QUEUE).status_code == 409
        assert add(client, 'late').status_code == 409


def test_a_disabled_account_pauses_the_queue_and_a_restart_keeps_it(tmp_path):
    posts = []
    with environment(tmp_path, upstream(posts)) as (app, client, user, rid, _):
        app.state.orchestrator.recovery_interval = .02
        add(client, 'one')
        with app.state.auth.store.transaction() as db:
            db.execute("UPDATE users SET status='disabled' WHERE id=?", (user['id'],))
        app.state.journal.finish(user['id'], rid, 'completed')
        time.sleep(.15)
        settings = app.state.settings
        assert posts == []
    restarted = create_app(settings, gateway_client=GatewayClient(
        'http://127.0.0.1:8642', 'test', True, transport=httpx.MockTransport(upstream(posts))))
    restarted.state.orchestrator.recovery_interval = .02
    with TestClient(restarted, base_url=ORIGIN):
        time.sleep(.15)
        with closing(sqlite3.connect(restarted.state.journal.path)) as c:
            assert c.execute('SELECT hold FROM message_queues').fetchone()[0] == 'account'
            assert c.execute("SELECT state FROM message_queue_items").fetchone()[0] == 'queued'
        assert posts == []


@pytest.mark.parametrize('kind', ['selection', 'default_model'])
def test_a_restarted_app_sends_the_next_item_with_its_saved_model(tmp_path, monkeypatch, kind):
    """No request has to come in first: the dispatcher has its own model check."""
    from backend import model_controls
    posts, seen = [], []
    choice = {'model': 'fast', 'provider': 'maker'}
    async def options(client):
        seen.append('checked')
        return {'available': True, 'default': choice, 'models': [{'id': 'fast', 'provider': 'maker', 'reasoning_efforts': []}]}
    monkeypatch.setattr(model_controls, 'options', options)
    monkeypatch.setattr(model_controls, 'standalone_owner_verified', lambda: True)
    from backend import app as app_module
    monkeypatch.setattr(app_module, 'MODEL_OWNER_HOME', tmp_path / 'home')
    with environment(tmp_path, upstream(posts)) as (app, client, user, rid, _):
        app.state.gateway.client.base_url = httpx.URL('http://127.0.0.1:18642')
        assert add(client, 'one', **{kind: choice}).json()['items'][0][kind] == choice
        settings = app.state.settings
    restarted = create_app(settings, gateway_client=GatewayClient(
        'http://127.0.0.1:18642', 'test', True, transport=httpx.MockTransport(upstream(posts))))
    restarted.state.orchestrator.recovery_interval = .02
    seen.clear()
    with TestClient(restarted, base_url=ORIGIN):
        restarted.state.journal.finish(user['id'], rid, 'completed')
        assert wait(lambda: posts)
    assert seen and posts[0]['input'] == 'one' and posts[0]['model'] == 'fast' and posts[0]['provider'] == 'maker'
    assert len(posts) == 1


@pytest.mark.parametrize('account,reply', [('without', 201), ('ready', 201), ('unreadable', 422), ('unreachable', 422)])
def test_a_message_without_a_model_needs_a_default_that_can_be_checked(tmp_path, monkeypatch, account, reply):
    from backend import app as app_module, model_controls
    from backend.hermes_client import IntegrationUnavailable
    fast = {'model': 'fast', 'provider': 'maker'}
    async def options(client):
        if account == 'unreachable':
            raise IntegrationUnavailable('Hermes API unavailable or rejected this operation')
        if account == 'unreadable':
            return dict(model_controls.UNAVAILABLE)
        return {'available': True, 'default': fast, 'models': [{'id': 'fast', 'provider': 'maker', 'reasoning_efforts': []}]}
    monkeypatch.setattr(model_controls, 'options', options)
    monkeypatch.setattr(model_controls, 'standalone_owner_verified', lambda: True)
    if account != 'without':
        monkeypatch.setattr(app_module, 'MODEL_OWNER_HOME', tmp_path / 'home')
    with environment(tmp_path, upstream([])) as (app, client, _, _, _):
        app.state.gateway.client.base_url = httpx.URL('http://127.0.0.1:18642')
        answer = add(client, 'one')
        assert answer.status_code == reply
        items = client.get(QUEUE).json()['items']
        assert [item['default_model'] for item in items] == {'without': [None], 'ready': [fast]}.get(account, [])
        if reply == 422:
            assert 'default model is unavailable' in answer.json()['detail']


@pytest.mark.asyncio
@pytest.mark.parametrize('refuse', [False, True])
async def test_the_client_asks_last_and_sends_nothing_when_refused(refuse):
    """The run is written here, so nothing slow and no check may come after it."""
    steps = []
    def handler(request):
        steps.append('sent')
        return httpx.Response(202, json={'run_id': 'native-1', 'status': 'started'})
    gateway = GatewayClient('http://127.0.0.1:8642', 'test', True, transport=httpx.MockTransport(handler))
    build = gateway.client.build_request
    def built(*args, **kwargs):
        if kwargs.get('json') is not None:
            steps.append('built')
        return build(*args, **kwargs)
    gateway.client.build_request = built
    def before_send():
        steps.append('asked')
        if refuse:
            raise RuntimeError('refused')
    try:
        if refuse:
            with pytest.raises(RuntimeError, match='refused'):
                await gateway.start('wa-1', 'text', before_send=before_send)
        else:
            await gateway.start('wa-1', 'text', before_send=before_send)
    finally:
        await gateway.close()
    assert steps == ['built', 'asked'] + ([] if refuse else ['sent'])


@pytest.mark.asyncio
@pytest.mark.parametrize('status,code,outcome', [
    (400, 'model_selection_rejected', 'NativeModelRejected'), (400, None, 'NativeRunRejected'),
    (401, None, 'NativeRunRejected'), (413, 'body_too_large', 'NativeRunRejected'),
    (429, 'rate_limit_exceeded', 'NativeBusy'), (503, 'gateway_draining', 'NativeBusy'),
    # Hermes may have started, or still start, a run after any of these.
    (503, 'model_selection_rejected', 'IntegrationUnavailable'), (503, 'admission_queued', 'IntegrationUnavailable'), (503, 'storage_unavailable', 'IntegrationUnavailable'),
    (503, None, 'IntegrationUnavailable'), (500, None, 'IntegrationUnavailable'), (409, None, 'IntegrationUnavailable')])
async def test_only_answers_from_before_a_run_exists_count_as_a_refusal(status, code, outcome):
    from backend.hermes_client import IntegrationUnavailable
    gateway = GatewayClient('http://127.0.0.1:8642', 'test', True, transport=httpx.MockTransport(
        lambda request: httpx.Response(status, json={'error': {'code': code, 'message': 'private words'}})))
    try:
        with pytest.raises(IntegrationUnavailable) as error:
            await gateway.start('wa-1', 'text')
    finally:
        await gateway.close()
    assert type(error.value).__name__ == outcome and 'private words' not in str(error.value)


def test_an_ordinary_run_cannot_use_the_key_of_a_queued_message(tmp_path):
    posts = []
    with environment(tmp_path, upstream(posts)) as (_, client, _, _, _):
        item = add(client, 'one').json()['items'][0]
        reply = client.post(BASE + '/runs', json={
            'session_id': 'wa-1', 'input': 'one', 'idempotency_key': 'queue-' + item['id']})
        assert reply.status_code == 422 and posts == []
        assert [i['id'] for i in client.get(QUEUE).json()['items']] == [item['id']]


def test_an_open_stream_ends_when_hermes_refuses_a_queued_message(tmp_path):
    import asyncio
    import threading
    from test_sse_terminal_drain import capture_sse
    release, native = threading.Event(), upstream([])
    async def handler(request):
        if request.url.path == '/v1/runs' and request.method == 'POST':
            await asyncio.to_thread(release.wait, 5)
            return httpx.Response(400, json={'error': {'code': 'model_selection_rejected'}})
        return native(request)
    with environment(tmp_path, handler) as (app, client, user, rid, _):
        app.state.orchestrator.recovery_interval = .02
        add(client, 'one')
        app.state.journal.finish(user['id'], rid, 'completed')
        latest = lambda: app.state.journal.latest(user['id'], 'default', 'wa-1')['run']['id']
        assert wait(lambda: latest() != rid)
        run = latest()
        capture_sse(app, client, BASE + f'/runs/{run}/events', on_body=lambda body: release.set())
        assert client.get(BASE + f'/runs/{run}').status_code == 404
        assert client.get(QUEUE).json()['paused']['code'] == 'model' and latest() == rid


def test_turning_an_account_off_waits_for_a_start_that_is_being_written(tmp_path):
    with environment(tmp_path, upstream([])) as (app, _, user, _, _):
        store, runtime = app.state.auth.store, app.state.orchestrator
        with runtime.queue_authority(user['id']) as current:
            assert current['id'] == user['id'] and current['status'] == 'ready'
            with closing(sqlite3.connect(store.path, timeout=0)) as other, pytest.raises(sqlite3.OperationalError, match='locked'):
                other.execute("UPDATE users SET status='disabled' WHERE id=?", (user['id'],))
        with store.transaction() as db:
            db.execute("UPDATE users SET status='disabled' WHERE id=?", (user['id'],))
        with runtime.queue_authority(user['id']) as current:
            assert current is None
