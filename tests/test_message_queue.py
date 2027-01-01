"""Server-owned message queue: real SQLite and orchestrator, isolated transport."""
import asyncio
import json
import logging
import sqlite3
from contextlib import closing

import pytest

from backend.orchestration import Orchestrator
from backend.runs import RunConflict, RunJournal
from backend.hermes_client import IntegrationUnavailable
from test_native_compression_admission import native_catalog, native_row
from test_orchestration import USER, until


class QueueGateway:
    """Each start is a new native run; nothing finishes until the test says so."""
    def __init__(self):
        self.starts, self.queues, self.stops, self.status = [], {}, [], {}
        self.available = True
        self.building = self.sending = None     # Hooks: before the run is written, and after it.

    def require_execution(self):
        if not self.available:
            raise IntegrationUnavailable('Hermes is not reachable')

    async def start(self, session_id, text, history=None, *, before_send=None, **selection):
        """As the real client: build the request, call before_send, then send."""
        if self.building is not None:
            await self.building(text)
        if before_send is not None:
            before_send()
        if self.sending is not None:
            await self.sending(text)
        rid = f'native-{len(self.starts) + 1}'
        self.starts.append((session_id, text, selection))
        self.queues[rid] = asyncio.Queue()
        return {'run_id': rid}

    async def events(self, rid):
        while True:
            event = await self.queues[rid].get()
            if isinstance(event, Exception):
                raise event
            yield event

    async def request(self, method, path, **kwargs):
        rid = path.rsplit('/', 1)[-1]
        return {'run_id': rid, 'status': self.status.get(rid, 'running')}

    async def stop(self, rid):
        self.stops.append(rid)

    async def finish(self, number, status='completed'):
        rid = f'native-{number}'
        self.status[rid] = status
        await self.queues[rid].put({'event': 'run.' + status, 'run_id': rid, 'output': 'done'})

    @property
    def texts(self):
        return [text for _, text, _ in self.starts]


class Bench:
    def __init__(self, tmp_path, catalog):
        self.path, self.catalog, self.gateway, self.open = tmp_path / 'runs.db', catalog, QueueGateway(), []
        self.tips = {}
        self.gate = None
        self.runtime = self.boot()

    async def history(self, profile, sid):
        if self.gate is not None:
            await self.gate()
        return dict(profile=profile, session_id=sid, complete=True, history=[],
                    canonical_session_id=self.tips.get(sid, sid))

    def boot(self, gateway=None):
        """A fresh process over the same database."""
        journal = RunJournal(self.path)
        runtime = Orchestrator(journal, gateway or self.gateway, self.catalog, history_loader=self.history)
        runtime.recovery_interval = .01
        self.open.append(runtime)
        return runtime

    def crash(self):
        """Drop the process without any of its cleanup."""
        runtime = self.runtime
        tasks = [task for task in (*runtime._tasks, runtime._recovery_task, runtime._queue_task) if task]
        runtime._closed = True
        for task in tasks:
            task.cancel()
        self.runtime = None
        return tasks

    def restart(self):
        self.runtime = self.boot()
        self.runtime.journal.recover()
        self.runtime.start_recovery()
        return self.runtime

    async def send(self, text, sid='chat', user=USER):
        run = await self.runtime.submit(user, dict(session_id=sid, input=text, idempotency_key='send-' + text))
        await until(lambda: self.runtime.get(user, run['id'])['status'] == 'running')
        return run

    async def queue(self, text, sid='chat', user=USER, key=None, **extra):
        return await self.runtime.queue_add(user, sid, dict(input=text, idempotency_key=key or 'queue-' + text, **extra))

    def view(self, sid='chat', user=USER):
        return self.runtime.queue_view(user, sid)

    def texts(self, sid='chat', user=USER):
        return [item['input'] for item in self.view(sid, user)['items']]

    def rows(self, sql='SELECT * FROM runs ORDER BY rowid', args=()):
        with closing(sqlite3.connect(self.path)) as c:
            c.row_factory = sqlite3.Row
            return [dict(row) for row in c.execute(sql, args)]

    async def settle(self):
        await asyncio.sleep(.08)

    async def close(self):
        for runtime in self.open:
            await runtime.close()


@pytest.fixture
def bench(tmp_path, native_catalog):
    for sid in ('chat', 'other'):
        native_row(native_catalog, sid)
    return Bench(tmp_path, native_catalog)


def live(test):
    """Run with the dispatcher on, and always close every process."""
    async def run(bench):
        bench.runtime.start_recovery()
        try:
            await test(bench)
        finally:
            await bench.close()
    run.__name__, run.__doc__ = test.__name__, test.__doc__
    return pytest.mark.asyncio(run)


@live
async def test_items_run_once_in_order_after_each_completed_run(bench):
    await bench.send('first')
    await bench.queue('two')
    view = await bench.queue('three')
    assert [item['input'] for item in view['items']] == ['two', 'three']
    assert view['paused'] is None and view['limit'] == 20
    await bench.settle()
    assert bench.gateway.texts == ['first']
    await bench.gateway.finish(1)
    await until(lambda: bench.gateway.texts == ['first', 'two'])
    assert bench.texts() == ['three']
    await bench.settle()
    assert bench.gateway.texts == ['first', 'two']
    await bench.gateway.finish(2)
    await until(lambda: bench.gateway.texts == ['first', 'two', 'three'])
    await bench.gateway.finish(3)
    await bench.settle()
    assert bench.gateway.texts == ['first', 'two', 'three']
    assert bench.texts() == []
    assert [row['input'] for row in bench.rows()] == ['first', 'two', 'three']
    assert len({row['idempotency_key'] for row in bench.rows()}) == 3


@live
async def test_the_list_names_the_run_of_the_last_item_only_while_it_is_the_latest(bench):
    await bench.send('first')
    view = await bench.queue('two')
    assert view['sent'] is None and view['items'][0]['idempotency_key'] == 'queue-two'
    await bench.gateway.finish(1)
    await until(lambda: len(bench.gateway.starts) == 2)
    sent = bench.view()['sent']
    assert sent == {'id': view['items'][0]['id'], 'run_id': bench.rows()[1]['id'], 'idempotency_key': 'queue-two'}
    await bench.gateway.finish(2)
    await until(lambda: bench.rows()[1]['status'] == 'completed')
    await bench.send('by hand')
    assert bench.view()['sent'] is None


@live
async def test_sent_and_removed_items_keep_no_copy_of_the_text(bench):
    await bench.send('first')
    view = await bench.queue('private queued words')
    removed = await bench.queue('private removed words')
    bench.runtime.queue_remove(USER, 'chat', removed['items'][1]['id'], {'revision': 1})
    await bench.gateway.finish(1)
    await until(lambda: len(bench.gateway.starts) == 2)
    rows = bench.rows('SELECT * FROM message_queue_items ORDER BY position')
    assert [(row['state'], row['input']) for row in rows] == [('sent', ''), ('removed', '')]
    assert rows[0]['id'] == view['items'][0]['id'] and rows[0]['run_id'] == bench.rows()[1]['id']


@live
async def test_same_request_key_queues_once_and_never_changes_meaning(bench):
    await bench.send('first')
    first = await bench.queue('two', key='same')
    again = await bench.queue('two', key='same')
    assert [i['id'] for i in again['items']] == [i['id'] for i in first['items']]
    with pytest.raises(RunConflict, match='already used'):
        await bench.queue('different', key='same')
    await bench.gateway.finish(1)
    await until(lambda: len(bench.gateway.starts) == 2)
    # A late retry of the same request must not queue the message again.
    assert (await bench.queue('two', key='same'))['items'] == []
    assert bench.gateway.texts == ['first', 'two']


@pytest.mark.parametrize('status,code', [('failed', 'failed'), ('cancelled', 'stopped')])
@pytest.mark.asyncio
async def test_a_run_that_did_not_complete_pauses_until_resume(bench, status, code):
    bench.runtime.start_recovery()
    try:
        await bench.send('first')
        await bench.queue('two')
        await bench.queue('three')
        await bench.gateway.finish(1, status)
        await until(lambda: bench.view()['paused'])
        assert bench.view()['paused']['code'] == code
        assert bench.view()['paused']['reason'].startswith('Paused because')
        await bench.settle()
        assert bench.gateway.texts == ['first']
        # A later message sent by hand must not restart the queue by itself.
        await bench.send('by hand')
        await bench.gateway.finish(2)
        await bench.settle()
        assert bench.gateway.texts == ['first', 'by hand'] and bench.view()['paused']['code'] == code
        assert (await bench.runtime.queue_resume(USER, 'chat'))['paused'] is None
        await until(lambda: bench.gateway.texts == ['first', 'by hand', 'two'])
        await bench.gateway.finish(3)
        await until(lambda: bench.gateway.texts[-1] == 'three')
    finally:
        await bench.close()


@live
async def test_stop_pauses_even_when_the_run_completes_anyway(bench):
    run = await bench.send('first')
    await bench.queue('two')
    await bench.runtime.stop(USER, run['id'])
    assert bench.view()['paused']['code'] == 'stopping'
    with pytest.raises(RunConflict, match='being stopped'):
        await bench.runtime.queue_resume(USER, 'chat')
    await bench.gateway.finish(1)
    await until(lambda: bench.runtime.get(USER, run['id'])['status'] == 'completed')
    await bench.settle()
    assert bench.gateway.texts == ['first'] and bench.view()['paused']['code'] == 'stopped'


@live
async def test_failure_between_two_looks_is_not_hidden_by_a_later_run(bench):
    await bench.send('first')
    await bench.queue('two')
    # No tick may run between the failure and the next message sent by hand.
    bench.runtime._queue_task.cancel()
    await asyncio.gather(bench.runtime._queue_task, return_exceptions=True)
    bench.runtime._queue_task = None
    await bench.gateway.finish(1, 'failed')
    await until(lambda: bench.rows()[0]['status'] == 'failed')
    await bench.send('by hand')
    await bench.gateway.finish(2)
    await until(lambda: bench.rows()[1]['status'] == 'completed')
    bench.runtime.start_recovery()
    await bench.settle()
    assert bench.gateway.texts == ['first', 'by hand'] and bench.view()['paused']['code'] == 'failed'


@live
async def test_unknown_run_pauses_and_resume_cannot_get_past_it(bench):
    run = await bench.send('first')
    await bench.queue('two')
    bench.runtime.recovery_interval = 60
    async def unreachable(*args, **kwargs):
        raise IntegrationUnavailable('Hermes is not reachable')
    bench.gateway.request = unreachable
    await bench.gateway.queues['native-1'].put(IntegrationUnavailable('lost'))
    await until(lambda: bench.runtime.get(USER, run['id'])['status'] == 'unknown')
    assert bench.view()['paused']['code'] == 'unresolved'
    with pytest.raises(RunConflict, match='no confirmed result'):
        await bench.runtime.queue_resume(USER, 'chat')
    await bench.settle()
    assert bench.gateway.texts == ['first'] and bench.texts() == ['two']
    # Native proof of completion makes it a completed run, so the next item starts.
    bench.runtime.journal.finish('owner', run['id'], 'completed')
    bench.runtime._queue_wake.set()
    await until(lambda: bench.gateway.texts == ['first', 'two'])


@live
async def test_waiting_for_approval_keeps_the_queue_waiting(bench):
    run = await bench.send('first')
    bench.runtime.journal.finish('owner', run['id'], 'waiting_for_approval')
    view = await bench.queue('two')
    await bench.settle()
    assert view['paused'] is None and bench.gateway.texts == ['first']


@live
async def test_move_to_top_changes_the_order_and_never_stops_the_active_run(bench):
    await bench.send('first')
    await bench.queue('two')
    view = await bench.queue('three')
    moved = bench.runtime.queue_next(USER, 'chat', view['items'][1]['id'], {'revision': 1})
    assert [i['input'] for i in moved['items']] == ['three', 'two']
    assert 'first' in moved['notice'] and 'current run' in moved['notice']
    await bench.settle()
    assert bench.gateway.stops == [] and bench.gateway.texts == ['first']
    await bench.gateway.finish(1)
    await until(lambda: bench.gateway.texts == ['first', 'three'])


@live
async def test_move_to_top_on_a_paused_queue_starts_nothing(bench):
    await bench.send('first')
    await bench.queue('two')
    view = await bench.queue('three')
    await bench.gateway.finish(1, 'failed')
    await until(lambda: bench.view()['paused'])
    moved = bench.runtime.queue_next(USER, 'chat', view['items'][1]['id'], {'revision': 1})
    assert [i['input'] for i in moved['items']] == ['three', 'two']
    assert moved['paused']['code'] == 'failed' and 'notice' not in moved, 'the reason of the pause stays on screen'
    await bench.settle()
    assert bench.gateway.texts == ['first'] and bench.view()['paused']['code'] == 'failed'
    await bench.runtime.queue_resume(USER, 'chat')
    await until(lambda: bench.gateway.texts == ['first', 'three'])
    await bench.gateway.finish(2)
    await until(lambda: bench.gateway.texts == ['first', 'three', 'two'])


@live
async def test_a_pause_for_a_message_that_is_no_longer_first_says_what_resume_does(bench):
    fast, slow = ({'model': name, 'provider': 'maker'} for name in ('fast', 'slow'))
    bench.runtime.model_options = model_options('fast', 'slow')
    await bench.send('first')
    await bench.queue('two', selection=fast)
    view = await bench.queue('three', selection=slow)
    bench.runtime.model_options = model_options('slow')
    await bench.gateway.finish(1)
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'model')
    assert 'next message' in bench.view()['paused']['reason']
    paused = bench.runtime.queue_next(USER, 'chat', view['items'][1]['id'], {'revision': 1})['paused']
    assert paused['item_id'] == view['items'][0]['id'] and 'no longer first' in paused['reason'] and 'Resume' in paused['reason']
    await bench.settle()
    assert bench.gateway.texts == ['first']
    await bench.runtime.queue_resume(USER, 'chat')
    await until(lambda: bench.gateway.texts == ['first', 'three'])


@live
async def test_an_item_moved_to_the_top_waits_after_a_stop(bench):
    first = await bench.send('first')
    view = await bench.queue('two')
    bench.runtime.queue_next(USER, 'chat', view['items'][0]['id'], {'revision': 1})
    await bench.runtime.stop(USER, first['id'])
    await bench.gateway.finish(1, 'cancelled')
    await bench.settle()
    assert bench.gateway.texts == ['first'] and bench.view()['paused']['code'] == 'stopped'


@live
async def test_edit_and_remove_need_the_revision_the_device_saw(bench):
    await bench.send('first')
    item = (await bench.queue('two'))['items'][0]
    edited = await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'phone', 'revision': 1})
    assert edited['items'][0]['input'] == 'phone' and edited['items'][0]['revision'] == 2
    assert edited['revision'] > item['revision']
    with pytest.raises(RunConflict, match='another device'):
        await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'laptop', 'revision': 1})
    with pytest.raises(RunConflict, match='another device'):
        bench.runtime.queue_remove(USER, 'chat', item['id'], {'revision': 1})
    # A retry after a lost reply already has the result it asked for.
    again = await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'phone', 'revision': 1})
    assert again['items'][0]['revision'] == 2
    assert bench.runtime.queue_remove(USER, 'chat', item['id'], {'revision': 2})['items'] == []
    assert bench.runtime.queue_remove(USER, 'chat', item['id'], {'revision': 2})['items'] == []
    with pytest.raises(RunConflict, match='removed'):
        await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'late', 'revision': 2})
    await bench.gateway.finish(1)
    await bench.settle()
    assert bench.gateway.texts == ['first']


@live
async def test_changes_lose_cleanly_while_an_item_is_starting(bench):
    entered, release = asyncio.Event(), asyncio.Event()
    await bench.send('first')
    item = (await bench.queue('two'))['items'][0]
    async def gate():
        entered.set()
        await release.wait()
    bench.gate = gate
    await bench.gateway.finish(1)
    await entered.wait()
    assert bench.view()['items'][0]['state'] == 'sending'
    for change in (lambda: bench.runtime.queue_remove(USER, 'chat', item['id'], {'revision': 1}),
                   lambda: bench.runtime.queue_next(USER, 'chat', item['id'], {'revision': 1})):
        with pytest.raises(RunConflict, match='starting'):
            change()
    with pytest.raises(RunConflict, match='starting'):
        await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'late', 'revision': 1})
    release.set()
    await until(lambda: bench.gateway.texts == ['first', 'two'])
    with pytest.raises(RunConflict, match='already started'):
        await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'late', 'revision': 1})
    with pytest.raises(RunConflict, match='already started'):
        bench.runtime.queue_remove(USER, 'chat', item['id'], {'revision': 1})


def test_run_and_item_commit_together_or_not_at_all(bench):
    journal, queue = bench.runtime.journal, bench.runtime.queue
    queue.add(USER, 'chat', 'two', 'key')
    item = queue.claim('default')
    with closing(journal.connect()) as c, c:
        c.execute("UPDATE message_queue_items SET state='removed'")
    with pytest.raises(RunConflict, match='changed'):
        journal.submit('owner', 'default', 'chat', 'two', item['run_key'], queue_item=item['id'])
    assert bench.rows() == []


@pytest.mark.parametrize('step', ['claimed', 'loading', 'building', 'committed', 'started'])
@pytest.mark.asyncio
async def test_a_crash_at_any_step_neither_repeats_nor_loses_an_item(bench, step):
    bench.runtime.start_recovery()
    try:
        await bench.send('first')
        await bench.queue('two')
        await bench.queue('three')
        reached = asyncio.Event()
        async def hang(*args, **kwargs):
            reached.set()
            await asyncio.Event().wait()
        if step == 'claimed':
            bench.runtime.submit = hang
        if step == 'loading':
            bench.gate = hang
        if step == 'building':
            bench.gateway.building = hang
        if step == 'committed':
            bench.gateway.sending = hang
        if step == 'started':
            started = bench.gateway.start
            async def start(*args, **kwargs):
                await started(*args, **kwargs)
                await hang()
            bench.gateway.start = start
        await bench.gateway.finish(1)
        await reached.wait()
        await asyncio.gather(*bench.crash(), return_exceptions=True)
        # The cancelled process may tidy up. Put back what a killed one leaves.
        unsent = step in ('claimed', 'loading', 'building')
        if unsent:
            assert len(bench.rows()) == 1, 'a run exists only once its request may have left'

            with closing(sqlite3.connect(bench.path)) as c, c:
                assert c.execute("UPDATE message_queue_items SET state='sending' WHERE position=0").rowcount == 1
        bench.gate = bench.gateway.building = bench.gateway.sending = None
        if step == 'started':
            bench.gateway.start = started
        bench.restart()
        if unsent:
            await until(lambda: bench.gateway.texts == ['first', 'two'])
            await bench.gateway.finish(2)
            await until(lambda: bench.gateway.texts == ['first', 'two', 'three'])
        else:
            await bench.settle()
            # It may have reached Hermes, so it is shown as unresolved and never repeated.
            assert bench.gateway.texts.count('two') == (1 if step == 'started' else 0)
            assert bench.view()['paused']['code'] == 'unresolved'
            assert bench.texts() == ['three']
        assert [row['input'] for row in bench.rows()].count('two') == 1
        assert bench.rows("SELECT run_id FROM message_queue_items WHERE position=0")[0]['run_id'] == bench.rows()[1]['id']
    finally:
        await bench.close()


def busy_profile(bench, count=250):
    """Finished runs of other chats, newer than everything there is now."""
    with closing(bench.runtime.journal.connect()) as c, c:
        c.executemany("INSERT INTO runs(id,user_id,profile,session_id,input,idempotency_key,status,created_at,updated_at)"
                      " VALUES(?,'owner','default',?,'x',?,'completed',1,1)",
                      [(f'busy-run-{n}', f'busy-chat-{n}', f'busy-key-{n}') for n in range(count)])


@pytest.mark.parametrize('sid', ['chat', 'tip'])
@pytest.mark.asyncio
async def test_a_run_older_than_many_others_still_counts_for_its_own_chat(bench, sid):
    bench.runtime.start_recovery()
    try:
        await bench.send('first')
        busy_profile(bench)
        if sid == 'tip':
            with closing(sqlite3.connect(bench.catalog.profiles['default'] / 'state.db')) as c, c:
                c.execute("UPDATE sessions SET end_reason='compression' WHERE id='chat'")
            native_row(bench.catalog, 'tip', 'chat')
        await bench.queue('two', sid=sid)
        await bench.gateway.finish(1, 'failed')
        await until(lambda: bench.rows()[0]['status'] == 'failed')
        await bench.settle()
        assert bench.gateway.texts == ['first']
        assert bench.view(sid)['paused']['code'] == 'failed'
    finally:
        await bench.close()


@live
async def test_a_chat_without_runs_starts_at_once_in_a_busy_profile(bench):
    busy_profile(bench)
    await bench.queue('one')
    await until(lambda: bench.gateway.texts == ['one'])


def only_the_first(entered, release):
    """Hold the queue worker while it loads, but let a direct message pass."""
    async def gate():
        if not entered.is_set():
            entered.set()
            await release.wait()
    return gate


@pytest.mark.parametrize('ending,code', [('failed', 'failed'), ('stopped', 'stopped')])
@pytest.mark.asyncio
async def test_a_direct_run_that_ends_badly_while_an_item_loads_pauses_the_queue(bench, ending, code):
    bench.runtime.start_recovery()
    try:
        entered, release = asyncio.Event(), asyncio.Event()
        await bench.send('first')
        await bench.queue('two')
        bench.gate = only_the_first(entered, release)
        await bench.gateway.finish(1)
        await entered.wait()
        run = await bench.send('by hand')
        if ending == 'stopped':
            await bench.runtime.stop(USER, run['id'])
        await bench.gateway.finish(2, 'failed' if ending == 'failed' else 'completed')
        await until(lambda: bench.runtime.get(USER, run['id'])['status'] in ('failed', 'completed'))
        release.set()
        await bench.settle()
        assert bench.gateway.texts == ['first', 'by hand']
        assert bench.view()['paused']['code'] == code and bench.texts() == ['two']
        await bench.runtime.queue_resume(USER, 'chat')
        await until(lambda: bench.gateway.texts == ['first', 'by hand', 'two'])
        await bench.settle()
        assert bench.gateway.texts.count('two') == 1
    finally:
        await bench.close()


@live
async def test_move_to_top_wins_over_an_item_that_is_still_loading(bench):
    entered, release = asyncio.Event(), asyncio.Event()
    await bench.send('first')
    await bench.queue('two')
    view = await bench.queue('three')
    bench.gate = only_the_first(entered, release)
    await bench.gateway.finish(1)
    await entered.wait()
    bench.runtime.queue_next(USER, 'chat', view['items'][1]['id'], {'revision': 1})
    release.set()
    await until(lambda: len(bench.gateway.starts) == 2)
    await bench.settle()
    assert bench.gateway.texts == ['first', 'three'] and bench.texts() == ['two']
    await bench.gateway.finish(2)
    await until(lambda: bench.gateway.texts == ['first', 'three', 'two'])


@live
async def test_an_account_disabled_while_the_request_is_built_keeps_the_item(bench):
    accounts = {'owner': dict(USER)}
    bench.runtime.queue_user = accounts.get
    await bench.send('first')
    await bench.queue('two')
    async def disable(text):
        accounts.clear()
    bench.gateway.building = disable
    await bench.gateway.finish(1)
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'account')
    await bench.settle()
    assert bench.gateway.texts == ['first'] and len(bench.rows()) == 1
    assert bench.texts() == ['two']


@live
async def test_the_account_cannot_change_until_the_start_is_written(bench):
    """Turning an account off is either before the start, or waits until after it."""
    from contextlib import contextmanager
    written = []
    @contextmanager
    def authority(user_id):
        yield dict(USER)
        written.append(len(bench.rows()))
    bench.runtime.queue_authority = authority
    await bench.send('first')
    await bench.queue('two')
    await bench.gateway.finish(1)
    await until(lambda: bench.gateway.texts == ['first', 'two'])
    assert written == [2], 'the run was on disk before the account was released'


@live
async def test_a_closed_app_leaves_an_unsent_item_in_the_queue(bench):
    entered = asyncio.Event()
    async def hang(text):
        entered.set()
        await asyncio.Event().wait()
    await bench.send('first')
    await bench.queue('two')
    bench.gateway.building = hang
    await bench.gateway.finish(1)
    await entered.wait()
    await bench.runtime.close()
    assert len(bench.rows()) == 1
    assert [row['state'] for row in bench.rows('SELECT state FROM message_queue_items')] == ['queued']
    bench.gateway.building = None
    bench.restart()
    await until(lambda: bench.gateway.texts == ['first', 'two'])


@live
async def test_a_request_refused_before_it_leaves_pauses_that_item(bench):
    from backend.hermes_client import NativeRunRejected
    await bench.send('first')
    await bench.queue('two')
    async def too_large(text):
        raise NativeRunRejected('too large')
    bench.gateway.building = too_large
    await bench.gateway.finish(1)
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'refused')
    assert bench.gateway.texts == ['first'] and bench.texts() == ['two'] and len(bench.rows()) == 1


@pytest.mark.parametrize('change', ['edit', 'remove'])
@pytest.mark.parametrize('ending,code', [('failed', 'failed'), ('cancelled', 'stopped')])
@pytest.mark.asyncio
async def test_a_bad_ending_replaces_a_pause_that_belongs_to_one_item(bench, ending, code, change):
    fast, slow = ({'model': name, 'provider': 'maker'} for name in ('fast', 'slow'))
    bench.runtime.start_recovery()
    try:
        bench.runtime.model_options = model_options('fast', 'slow')
        await bench.send('first')
        await bench.queue('held', selection=fast)
        items = (await bench.queue('later', selection=slow))['items']
        bench.runtime.model_options = model_options('slow')
        await bench.gateway.finish(1)
        await until(lambda: (bench.view()['paused'] or {}).get('code') == 'model')
        await bench.send('now')     # A paused queue does not block a direct message.
        assert bench.gateway.texts == ['first', 'now']
        await bench.gateway.finish(2, ending)
        await until(lambda: bench.rows()[1]['status'] == ending)
        await bench.settle()    # The worker has judged that run now.
        assert bench.view()['paused'] == {**bench.view()['paused'], 'code': code, 'item_id': None}
        if change == 'edit':
            await bench.runtime.queue_edit(USER, 'chat', items[0]['id'], {'input': 'held', 'revision': 1, 'selection': slow})
        else:
            bench.runtime.queue_remove(USER, 'chat', items[0]['id'], {'revision': 1})
        await bench.settle()
        assert bench.gateway.texts == ['first', 'now'] and bench.view()['paused']['code'] == code
        await bench.runtime.queue_resume(USER, 'chat')
        await until(lambda: len(bench.gateway.starts) == 3)
        assert bench.gateway.texts[2] == ('held' if change == 'edit' else 'later')
    finally:
        await bench.close()


@live
async def test_a_late_refusal_of_one_item_does_not_stop_the_one_moved_before_it(bench):
    fast, slow = ({'model': name, 'provider': 'maker'} for name in ('fast', 'slow'))
    entered, release = asyncio.Event(), asyncio.Event()
    bench.runtime.model_options = model_options('fast', 'slow')
    await bench.send('first')
    await bench.queue('two', selection=fast)
    view = await bench.queue('three', selection=slow)
    bench.gate = only_the_first(entered, release)
    await bench.gateway.finish(1)
    await entered.wait()
    bench.runtime.queue_next(USER, 'chat', view['items'][1]['id'], {'revision': 1})
    bench.runtime.model_options = model_options('slow')
    release.set()
    await until(lambda: bench.gateway.texts == ['first', 'three'])
    assert bench.view()['paused'] is None and bench.texts() == ['two']
    # Its turn comes next, and only then its own problem pauses the queue.
    await bench.gateway.finish(2)
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'model')
    assert bench.view()['paused']['item_id'] == view['items'][0]['id'] and bench.gateway.texts == ['first', 'three']


@live
async def test_the_keys_of_queued_messages_are_not_for_ordinary_runs(bench):
    item = (await bench.queue('two'))['items'][0]
    for key in ('queue-' + item['id'], 'queue-anything'):
        with pytest.raises(ValueError, match='Invalid run request'):
            await bench.runtime.submit(USER, dict(session_id='other', input='two', idempotency_key=key))
    await until(lambda: bench.gateway.texts == ['two'])


@pytest.mark.parametrize('left', ['queued', 'sending'])
@pytest.mark.asyncio
async def test_a_run_that_only_shares_the_key_never_stands_for_the_item(bench, left):
    """Older code does not know that these keys are reserved."""
    journal, queue = bench.runtime.journal, bench.runtime.queue
    item = queue.add(USER, 'chat', 'two', 'key')['items'][0]
    run, _ = journal.submit('owner', 'default', 'chat', 'two', 'queue-' + item['id'])
    journal.finish('owner', run['id'], 'completed')
    with closing(journal.connect()) as c, c:
        c.execute('UPDATE message_queue_items SET state=?', (left,))
    bench.runtime.start_recovery()
    try:
        await until(lambda: bench.view()['paused'])
        assert bench.view()['paused']['code'] == 'refused' and bench.texts() == ['two']
        assert bench.gateway.texts == [] and len(bench.rows()) == 1
    finally:
        await bench.close()


@pytest.mark.parametrize('kind,code', [('request', 'refused'), ('model', 'model')])
@pytest.mark.asyncio
async def test_a_message_that_hermes_refused_to_start_comes_back_to_the_queue(bench, kind, code):
    from backend.hermes_client import NativeModelRejected, NativeRunRejected
    error = NativeModelRejected if kind == 'model' else NativeRunRejected
    bench.runtime.start_recovery()
    try:
        await bench.send('first')
        item = (await bench.queue('two'))['items'][0]
        await bench.queue('three')
        async def refuse(text):
            assert bench.rows()[-1]['input'] == 'two', 'the run is on disk when the request leaves'
            raise error('refused')
        bench.gateway.sending = refuse
        await bench.gateway.finish(1)
        await until(lambda: (bench.view()['paused'] or {}).get('code') == code)
        assert bench.view()['paused']['item_id'] == item['id'] and bench.view()['sent'] is None
        assert [(i['id'], i['input'], i['state']) for i in bench.view()['items']][0] == (item['id'], 'two', 'queued')
        assert bench.texts() == ['two', 'three']
        # No failed run is left in the chat, and none of its parts.
        assert [row['input'] for row in bench.rows()] == ['first']
        for table in ('events', 'run_history_anchors', 'run_selections'):
            assert bench.rows(f'SELECT * FROM {table} WHERE run_id NOT IN (SELECT id FROM runs)') == []
        await bench.settle()
        assert bench.gateway.texts == ['first']
        bench.gateway.sending = None
        await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'two again', 'revision': 1})
        await until(lambda: bench.gateway.texts == ['first', 'two again'])
        await bench.gateway.finish(2)
        await until(lambda: bench.gateway.texts == ['first', 'two again', 'three'])
        assert [row['input'] for row in bench.rows()] == ['first', 'two again', 'three']
    finally:
        await bench.close()


async def native_answer(status, code):
    """The error that the real client makes of this answer to a start."""
    import httpx
    from backend.hermes_client import GatewayClient
    gateway = GatewayClient('http://127.0.0.1:8642', 'test', True, transport=httpx.MockTransport(
        lambda request: httpx.Response(status, json={'error': {'code': code, 'message': 'busy'}})))
    try:
        await gateway.start('chat', 'text')
    except IntegrationUnavailable as exc:
        return exc
    finally:
        await gateway.close()


@pytest.mark.parametrize('status,code', [(429, 'rate_limit_exceeded'), (503, 'gateway_draining')])
@pytest.mark.parametrize('paused', [False, True])
@pytest.mark.asyncio
async def test_a_busy_hermes_only_delays_a_message(bench, status, code, paused):
    error, tries = await native_answer(status, code), []
    bench.runtime.start_recovery()
    try:
        await bench.send('first')
        await bench.queue('two')
        view = await bench.queue('three')
        async def busy(text):
            tries.append(text)
            raise error
        bench.gateway.sending = busy
        await bench.gateway.finish(1, 'failed' if paused else 'completed')
        if paused:
            await until(lambda: bench.view()['paused'])
            await bench.runtime.queue_resume(USER, 'chat')
        await until(lambda: len(tries) >= 3)
        assert set(tries) == {'two'} and bench.texts() == ['two', 'three']
        assert [row['input'] for row in bench.rows()] == ['first'], 'no failed run is left in the chat'
        await until(lambda: (bench.view()['waiting'] or {}).get('code') == 'busy')
        assert bench.view()['paused'] is None
        bench.gateway.sending = None
        await until(lambda: bench.gateway.texts == ['first', 'two'])
        await bench.gateway.finish(2)
        await bench.settle()
        assert bench.gateway.texts == ['first', 'two', 'three']
    finally:
        await bench.close()


@pytest.mark.asyncio
async def test_a_busy_hermes_is_asked_again_at_a_calm_pace(bench):
    error, tries = await native_answer(429, 'rate_limit_exceeded'), []
    bench.runtime.recovery_interval = .2
    bench.runtime.start_recovery()
    try:
        async def busy(text):
            tries.append(text)
            raise error
        bench.gateway.sending = busy
        await bench.queue('one')
        await until(lambda: tries)
        await asyncio.sleep(.5)
        assert 2 <= len(tries) <= 4
    finally:
        await bench.close()


@live
async def test_a_chat_that_changes_while_a_message_is_prepared_is_read_again(bench):
    """Such as a direct run that ends, or a message from WhatsApp."""
    loads = []
    async def gate():
        loads.append(len(bench.gateway.starts))
        if len(loads) == 1:
            with closing(sqlite3.connect(bench.catalog.profiles['default'] / 'state.db')) as c, c:
                c.execute("INSERT INTO messages(session_id) VALUES('other')")
                c.execute("INSERT INTO messages(session_id) VALUES('chat')")
    bench.gate = gate
    await bench.queue('one')
    await until(lambda: bench.gateway.texts == ['one'])
    assert loads == [0, 0], 'the first copy of the chat was old, so it was not sent'
    await bench.settle()
    assert bench.gateway.texts == ['one'] and len(bench.rows()) == 1


@live
async def test_a_second_try_waits_for_the_first_so_a_refusal_is_final(bench):
    entered, release, calls = asyncio.Event(), asyncio.Event(), []
    async def options(sid, user):
        calls.append(sid)
        if len(calls) > 1:
            return await model_options('slow')(sid, user)
        entered.set()
        await release.wait()
        return await model_options('fast')(sid, user)
    bench.runtime.model_options = options
    fast = {'model': 'fast', 'provider': 'maker'}
    await bench.send('first')
    first = asyncio.create_task(bench.queue('two', key='k', selection=fast))
    await entered.wait()
    second = asyncio.create_task(bench.queue('two', key='k', selection=fast))
    await bench.settle()
    early = second.done()
    release.set()
    await asyncio.gather(first, second, return_exceptions=True)
    assert not early, 'the first try can still be accepted'
    assert [item['input'] for item in second.result()['items']] == ['two']


def test_a_deletion_that_older_code_refused_does_not_leave_the_queue_stuck(bench):
    bench.runtime.queue.add(USER, 'chat', 'two', 'k')
    with closing(bench.runtime.journal.connect()) as c, c:
        c.execute('INSERT INTO session_deletion_operations VALUES(?,?,?,?,?,?)', ('op', 'owner', 'default', 'chat', 'refused', 1))
        c.execute("UPDATE message_queues SET hold='deleting',hold_ref='op'")
    runtime = bench.boot()
    assert runtime.queue_view(USER, 'chat')['paused']['code'] == 'kept'
    assert runtime.queue.resume(USER, 'chat')['paused'] is None


def test_a_reason_to_wait_that_ends_during_a_read_is_no_error(bench):
    class Ended(dict):
        def __contains__(self, key):
            return True     # The worker removes it right after this answer.
    bench.runtime.queue.add(USER, 'chat', 'two', 'k')
    bench.runtime.queue._waiting = Ended()
    assert bench.view()['waiting'] is None and bench.texts() == ['two']


@live
async def test_an_unclear_answer_is_never_taken_for_a_refusal(bench):
    await bench.send('first')
    await bench.queue('two')
    async def lost(text):
        raise IntegrationUnavailable('Hermes API unavailable or rejected this operation')
    bench.gateway.sending = lost
    await bench.gateway.finish(1)
    await until(lambda: len(bench.rows()) == 2 and bench.rows()[1]['status'] == 'unknown')
    await bench.settle()
    assert bench.texts() == [] and bench.gateway.texts == ['first'] and len(bench.rows()) == 2


@pytest.mark.asyncio
async def test_the_app_can_close_right_after_a_refused_start(bench):
    from backend.hermes_client import NativeRunRejected
    runtime, closing_down = bench.runtime, []
    await bench.queue('two')
    async def refuse(text):
        raise NativeRunRejected('refused')
    bench.gateway.sending = refuse
    refused = runtime.queue.refused
    def and_close(*args, **extra):
        closing_down.append(asyncio.create_task(runtime.close()))
        return refused(*args, **extra)
    runtime.queue.refused = and_close
    await runtime._send_next(runtime.queue.ready('default')[0])
    await closing_down[0]
    assert bench.rows() == [] and bench.rows('SELECT state FROM message_queue_items') == [{'state': 'queued'}]


@live
async def test_move_to_top_and_stop_still_count_when_hermes_refuses(bench):
    from backend.hermes_client import NativeRunRejected
    entered, release = asyncio.Event(), asyncio.Event()
    await bench.send('first')
    await bench.queue('two')
    view = await bench.queue('three')
    async def refuse(text):
        if text == 'two':
            entered.set()
            await release.wait()
            raise NativeRunRejected('refused')
    bench.gateway.sending = refuse
    await bench.gateway.finish(1)
    await entered.wait()
    bench.runtime.queue_next(USER, 'chat', view['items'][1]['id'], {'revision': 1})
    release.set()
    await until(lambda: bench.gateway.texts == ['first', 'three'])
    assert bench.view()['paused'] is None and bench.texts() == ['two']
    # Now the owner presses Stop while the message is on its way.
    entered.clear()
    release.clear()
    await bench.gateway.finish(2)
    await entered.wait()
    await bench.runtime.stop(USER, bench.rows()[-1]['id'])
    release.set()
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'stopped')
    item = bench.view()['items'][0]
    await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'two again', 'revision': item['revision']})
    await bench.settle()
    assert bench.gateway.texts == ['first', 'three'] and bench.view()['paused']['code'] == 'stopped'


@live
async def test_a_refused_start_does_not_make_other_chats_judge_old_runs_again(bench):
    from backend.hermes_client import NativeRunRejected
    fast = {'model': 'fast', 'provider': 'maker'}
    bench.runtime.model_options = model_options('fast')
    await bench.send('old', sid='other')
    await bench.queue('held', sid='other', selection=fast)
    bench.runtime.model_options = model_options('slow')
    await bench.gateway.finish(1, 'failed')
    await until(lambda: (bench.view('other')['paused'] or {}).get('code') == 'failed')
    await bench.runtime.queue_resume(USER, 'other')
    await until(lambda: (bench.view('other')['paused'] or {}).get('code') == 'model')
    async def refuse(text):
        run = bench.rows()[-1]['id']
        await until(lambda: bench.rows("SELECT seen_run FROM message_queues WHERE session_id='other'")[0]['seen_run'] == run)
        raise NativeRunRejected('refused')
    bench.gateway.sending = refuse
    await bench.queue('two', selection={'model': 'slow', 'provider': 'maker'})
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'refused')
    assert bench.view('other')['paused']['code'] == 'model', 'the failure before Resume counted already'


def test_the_journal_never_starts_an_item_that_has_a_run(bench):
    """One stable key per item: the second attempt gets the first run and may not send."""
    journal, queue = bench.runtime.journal, bench.runtime.queue
    queue.add(USER, 'chat', 'two', 'key')
    item = queue.claim('default')
    first, created = journal.submit('owner', 'default', 'chat', 'two', item['run_key'], queue_item=item['id'])
    again, repeated = journal.submit('owner', 'default', 'chat', 'two', item['run_key'], queue_item=item['id'])
    assert created and not repeated and first['id'] == again['id'] and len(bench.rows()) == 1


@live
async def test_a_restart_after_the_reply_follows_that_run_and_then_goes_on(bench):
    await bench.send('first')
    await bench.queue('two')
    await bench.queue('three')
    await bench.gateway.finish(1)
    await until(lambda: len(bench.rows()) == 2 and bench.rows()[1]['status'] == 'running')
    await asyncio.gather(*bench.crash(), return_exceptions=True)
    bench.restart()
    await bench.settle()
    assert bench.gateway.texts == ['first', 'two'] and bench.view()['paused'] is None
    await bench.gateway.finish(2)
    await until(lambda: bench.gateway.texts == ['first', 'two', 'three'])


@live
async def test_bookkeeping_lost_after_the_run_exists_is_repaired_without_a_second_run(bench):
    """The state an item would have if its run and its bookkeeping were separate."""
    await bench.send('first')
    await bench.queue('two')
    await bench.gateway.finish(1)
    await until(lambda: len(bench.gateway.starts) == 2)
    with closing(sqlite3.connect(bench.path)) as c, c:
        c.execute("UPDATE message_queue_items SET state='sending',input='two'")
    bench.runtime._queue_wake.set()
    await until(lambda: bench.texts() == [])
    await bench.gateway.finish(2)
    await bench.settle()
    assert bench.gateway.texts == ['first', 'two'] and len(bench.rows()) == 2


@live
async def test_restart_keeps_the_list_the_pause_and_the_order(bench):
    await bench.send('first')
    await bench.queue('two')
    await bench.queue('three')
    await bench.gateway.finish(1, 'failed')
    await until(lambda: bench.rows('SELECT hold FROM message_queues')[0]['hold'])   # Noted by the worker, not only shown.
    before = bench.view()
    await asyncio.gather(*bench.crash(), return_exceptions=True)
    bench.restart()
    await bench.settle()
    assert bench.view() == before and bench.gateway.texts == ['first']


@live
async def test_deployment_and_capacity_only_delay_an_item(bench):
    from deploy.self_deploy import wait_idle
    await bench.send('first')
    await bench.queue('two')
    bench.runtime.journal.set_deployment_gate('release')
    await bench.gateway.finish(1)
    await until(lambda: (bench.view()['waiting'] or {}).get('code') == 'deployment')
    # Queued work is not an active run, so the drain can finish.
    wait_idle(bench.runtime.journal, timeout=0)
    assert bench.gateway.texts == ['first'] and bench.view()['paused'] is None
    # Fill the profile before the gate opens.
    with closing(bench.runtime.journal.connect()) as c, c:
        for number in range(4):
            c.execute("INSERT INTO runs(id,user_id,profile,session_id,input,idempotency_key,status,created_at,updated_at)"
                      " VALUES(?,'owner','default',?,'x',?,'running',1,1)", (f'r{number}', f'busy-{number}', f'k{number}'))
    bench.runtime.journal.clear_deployment_gate('release')
    await until(lambda: (bench.view()['waiting'] or {}).get('code') == 'capacity')
    assert bench.view()['paused'] is None and bench.gateway.texts == ['first']
    bench.runtime.journal.finish('owner', 'r0', 'completed')
    await until(lambda: bench.gateway.texts == ['first', 'two'])


@live
async def test_unreachable_gateway_delays_and_then_sends_once(bench):
    await bench.send('first')
    await bench.queue('two')
    bench.runtime.journal.finish('owner', bench.rows()[0]['id'], 'completed')
    bench.gateway.available = False
    bench.runtime._queue_wake.set()
    await until(lambda: (bench.view()['waiting'] or {}).get('code') == 'unavailable')
    assert bench.view()['items'][0]['state'] == 'queued'
    bench.gateway.available = True
    await until(lambda: bench.gateway.texts == ['first', 'two'])
    await bench.settle()
    assert bench.gateway.texts == ['first', 'two']


def model_options(*names):
    async def options(sid, user):
        return {'available': True, 'models': [
            {'id': name, 'provider': 'maker', 'reasoning_efforts': ['low']} for name in names]}
    return options


@live
async def test_the_model_shown_when_queued_is_used_or_the_queue_pauses(bench):
    chosen = {'model': 'fast', 'provider': 'maker', 'reasoning_effort': 'low'}
    bench.runtime.model_options = model_options('fast', 'slow')
    await bench.send('first')
    with pytest.raises(ValueError, match='unavailable'):
        await bench.queue('bad', selection={'model': 'missing', 'provider': 'maker'})
    await bench.queue('two', selection=chosen)
    view = await bench.queue('three', selection=chosen)
    assert view['items'][0]['selection'] == chosen
    await bench.gateway.finish(1)
    await until(lambda: len(bench.gateway.starts) == 2)
    assert bench.gateway.starts[1][2] == chosen
    bench.runtime.model_options = model_options('slow')
    await bench.gateway.finish(2)
    await until(lambda: bench.view()['paused'])
    assert bench.view()['paused']['code'] == 'model'
    await bench.settle()
    assert bench.gateway.texts == ['first', 'two']
    # Only an explicit new choice replaces the saved one.
    item = bench.view()['items'][0]
    slow = {'model': 'slow', 'provider': 'maker'}
    await bench.runtime.queue_edit(USER, 'chat', item['id'],
                                   {'input': 'three', 'revision': item['revision'], 'selection': slow})
    await until(lambda: len(bench.gateway.starts) == 3)
    assert bench.gateway.starts[2][1:] == ('three', slow)


@live
async def test_a_changed_default_model_pauses_instead_of_switching_silently(bench):
    def options(default):
        async def read(sid, user):
            return {**await model_options('fast', 'slow')(sid, user),
                    'default': {'model': default, 'provider': 'maker'}}
        return read
    fast, slow = ({'model': name, 'provider': 'maker'} for name in ('fast', 'slow'))
    bench.runtime.model_options = options('fast')
    await bench.send('first')
    with pytest.raises(ValueError, match='unavailable'):
        await bench.queue('stale page', default_model=slow)
    await bench.queue('two', default_model=fast)
    await bench.queue('three', default_model=fast)
    await bench.gateway.finish(1)
    await until(lambda: len(bench.gateway.starts) == 2)
    assert bench.gateway.starts[1][1:] == ('two', fast), 'the checked default is named, so Hermes cannot use another'
    assert 'selection' not in bench.runtime.get(USER, bench.rows()[1]['id']), 'it stays a default, not a choice'
    bench.runtime.model_options = options('slow')
    await bench.gateway.finish(2)
    await until(lambda: bench.view()['paused'])
    assert bench.view()['paused']['code'] == 'default'
    await bench.runtime.queue_resume(USER, 'chat')
    await until(lambda: bench.view()['paused'])
    assert bench.gateway.texts == ['first', 'two'], 'Resume alone does not accept another model'
    item = bench.view()['items'][0]
    assert item['default_model'] == fast
    await bench.runtime.queue_edit(USER, 'chat', item['id'], {
        'input': 'three', 'revision': item['revision'], 'selection': None, 'default_model': slow})
    await until(lambda: len(bench.gateway.starts) == 3)
    assert bench.gateway.starts[2][1:] == ('three', slow)


@pytest.mark.parametrize('moment', ['loading', 'building'])
@pytest.mark.asyncio
async def test_a_default_that_changes_late_is_never_used_silently(bench, moment):
    fast, slow = ({'model': name, 'provider': 'maker'} for name in ('fast', 'slow'))
    current = [fast]
    async def options(sid, user):
        return {**await model_options('fast', 'slow')(sid, user), 'default': current[0]}
    bench.runtime.model_options = options
    bench.runtime.start_recovery()
    try:
        await bench.send('first')
        await bench.queue('two', default_model=fast)
        async def change(*args):
            current[0] = slow
        if moment == 'loading':
            bench.gate = change
        else:
            bench.gateway.building = change
        await bench.gateway.finish(1)
        if moment == 'loading':
            await until(lambda: (bench.view()['paused'] or {}).get('code') == 'default')
            assert bench.gateway.texts == ['first'] and bench.texts() == ['two']
        else:
            await until(lambda: len(bench.gateway.starts) == 2)
            assert bench.gateway.starts[1][1:] == ('two', fast), 'the message runs on the model it was queued with'
    finally:
        await bench.close()


def current_default(name, available=True):
    """The same two models, one of them the default. The list can also be out of reach."""
    async def options(sid, user):
        if not available:
            return {'available': False, 'models': [], 'default': None}
        return {'available': True, 'default': name and {'model': name, 'provider': 'maker'}, 'models': [
            {'id': model, 'provider': 'maker', 'reasoning_efforts': ['low']} for model in ('fast', 'slow')]}
    return options


@live
async def test_a_message_that_names_no_model_keeps_the_default_of_that_moment(bench):
    fast = {'model': 'fast', 'provider': 'maker'}
    bench.runtime.model_options = current_default('fast')
    await bench.send('first')
    saved = await bench.queue('two')
    assert saved['items'][0]['default_model'] == fast and saved['items'][0]['selection'] is None
    bench.runtime.model_options = current_default('slow')
    # The same request again is still the same request, whatever the default is now.
    assert (await bench.queue('two'))['items'] == saved['items']
    await bench.gateway.finish(1)
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'default')
    assert bench.gateway.texts == ['first'] and bench.texts() == ['two']
    bench.runtime.model_options = current_default('fast')
    await bench.runtime.queue_resume(USER, 'chat')
    await until(lambda: len(bench.gateway.starts) == 2)
    assert bench.gateway.starts[1][1:] == ('two', fast)


@pytest.mark.parametrize('trouble', ['closed list', 'no answer', 'no default'])
@pytest.mark.asyncio
async def test_a_default_that_cannot_be_read_is_refused_and_a_named_model_still_works(bench, trouble):
    async def silent(sid, user):
        raise IntegrationUnavailable('Hermes is not reachable')
    try:
        await bench.send('first')
        bench.runtime.model_options = (silent if trouble == 'no answer' else current_default(None)
                                       if trouble == 'no default' else current_default('fast', available=False))
        with pytest.raises(ValueError, match='default model is unavailable'):
            await bench.queue('two')
        assert bench.texts() == []
        if trouble == 'no default':
            assert (await bench.queue('two', selection={'model': 'fast', 'provider': 'maker'}))['items'][0]['input'] == 'two'
    finally:
        await bench.close()


@live
async def test_an_account_without_model_controls_can_queue(bench):
    bench.runtime.model_options = current_default('fast', available=False)
    bench.runtime.has_model_controls = lambda user: False
    await bench.send('first')
    item = (await bench.queue('two'))['items'][0]
    assert item['selection'] is None and item['default_model'] is None
    await bench.gateway.finish(1)
    await until(lambda: len(bench.gateway.starts) == 2)
    assert bench.gateway.starts[1][1:] == ('two', {})


@live
async def test_only_an_effort_was_chosen_so_a_changed_default_still_pauses(bench):
    fast, slow = ({'model': name, 'provider': 'maker'} for name in ('fast', 'slow'))
    chosen = {**fast, 'reasoning_effort': 'low'}
    bench.runtime.model_options = current_default('fast')
    await bench.send('first')
    view = await bench.queue('two', selection=chosen, default_model=fast)
    await bench.queue('three', selection=chosen, default_model=fast)
    assert view['items'][0]['selection'] == chosen and view['items'][0]['default_model'] == fast
    await bench.gateway.finish(1)
    await until(lambda: len(bench.gateway.starts) == 2)
    assert bench.gateway.starts[1][1:] == ('two', chosen)
    bench.runtime.model_options = current_default('slow')
    await bench.gateway.finish(2)
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'default')
    assert bench.gateway.texts == ['first', 'two']
    item = bench.view()['items'][0]
    await bench.runtime.queue_edit(USER, 'chat', item['id'], {
        'input': 'three', 'revision': item['revision'], 'selection': {**slow, 'reasoning_effort': 'low'}, 'default_model': slow})
    await until(lambda: len(bench.gateway.starts) == 3)
    assert bench.gateway.starts[2][1:] == ('three', {**slow, 'reasoning_effort': 'low'})


@live
async def test_a_default_beside_a_choice_must_be_the_same_model_with_an_effort(bench):
    fast, slow = ({'model': name, 'provider': 'maker'} for name in ('fast', 'slow'))
    bench.runtime.model_options = current_default('fast')
    await bench.send('first')
    for selection in (fast, {**slow, 'reasoning_effort': 'low'}, 'low'):
        with pytest.raises(ValueError, match='Invalid'):
            await bench.queue('two', selection=selection, default_model=fast)
    assert bench.texts() == []


@live
async def test_saving_the_same_model_once_it_is_back_ends_the_pause(bench):
    fast = {'model': 'fast', 'provider': 'maker'}
    bench.runtime.model_options = model_options('fast', 'slow')
    await bench.send('first')
    item = (await bench.queue('two', selection=fast))['items'][0]
    bench.runtime.model_options = model_options('slow')
    await bench.gateway.finish(1)
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'model')
    bench.runtime.model_options = model_options('fast', 'slow')
    with pytest.raises(RunConflict, match='another device'):
        await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'two', 'revision': 9, 'selection': fast})
    await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'two', 'revision': 1, 'selection': fast})
    await until(lambda: bench.gateway.texts == ['first', 'two'])


@live
async def test_a_slow_account_lookup_does_not_hold_up_the_app(bench):
    import threading
    loop_thread, seen = threading.get_ident(), []
    lookup = bench.runtime.queue_user
    def slow(user_id):
        seen.append(threading.get_ident())
        return lookup(user_id)
    bench.runtime.queue_user = slow
    await bench.queue('one')
    await until(lambda: bench.gateway.texts == ['one'])
    assert seen and seen[0] != loop_thread


@live
async def test_an_edit_cannot_take_the_model_away(bench):
    fast, slow = ({'model': name, 'provider': 'maker'} for name in ('fast', 'slow'))
    current = [fast]
    async def options(sid, user):
        return {**await model_options('fast', 'slow')(sid, user), 'default': current[0]}
    bench.runtime.model_options = options
    await bench.send('first')
    item = (await bench.queue('two', default_model=fast))['items'][0]
    current[0] = slow
    await bench.gateway.finish(1)
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'default')
    for body in ({'selection': None}, {'selection': None, 'default_model': None}):
        with pytest.raises(RunConflict, match='model'):
            await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'changed', 'revision': 1, **body})
    await bench.settle()
    assert bench.gateway.texts == ['first'] and bench.view()['paused']['code'] == 'default'
    assert bench.view()['items'][0]['input'] == 'two' and bench.view()['items'][0]['default_model'] == fast
    # Changed words alone keep the old model, so the queue stops at it again.
    await bench.runtime.queue_edit(USER, 'chat', item['id'], {'input': 'changed', 'revision': 1})
    await bench.settle()
    assert bench.gateway.texts == ['first'] and bench.view()['paused']['code'] == 'default'


@live
async def test_a_retry_after_a_lost_reply_is_recognised_even_if_the_model_changed(bench):
    chosen = {'model': 'fast', 'provider': 'maker'}
    bench.runtime.model_options = model_options('fast')
    await bench.send('first')
    saved = await bench.queue('two', selection=chosen)
    bench.runtime.model_options = model_options('slow')
    assert (await bench.queue('two', selection=chosen))['items'] == saved['items']
    assert bench.texts() == ['two']


@live
async def test_model_list_that_cannot_be_read_waits_instead_of_pausing(bench):
    chosen = {'model': 'fast', 'provider': 'maker'}
    bench.runtime.model_options = model_options('fast')
    await bench.send('first')
    await bench.queue('two', selection=chosen)
    async def nothing(sid, user):
        return {'available': False}
    bench.runtime.model_options = nothing
    await bench.gateway.finish(1)
    await until(lambda: (bench.view()['waiting'] or {}).get('code') == 'unavailable')
    assert bench.view()['paused'] is None
    bench.runtime.model_options = model_options('fast')
    await until(lambda: len(bench.gateway.starts) == 2)
    assert bench.gateway.starts[1][2] == chosen


@live
async def test_at_most_twenty_items_and_the_existing_length_limit(bench):
    await bench.send('first')
    for number in range(20):
        await bench.queue(f'item {number}')
    with pytest.raises(RunConflict, match='20'):
        await bench.queue('one too many')
    assert (await bench.queue('item 3'))['items'][3]['input'] == 'item 3'
    assert len(bench.view()['items']) == 20
    await bench.queue('elsewhere', sid='other')
    for body in ({'input': 'x' * 100001, 'idempotency_key': 'k'}, {'input': ' ', 'idempotency_key': 'k'},
                 {'input': 'x', 'idempotency_key': 'k' * 129}, {'input': 'x'},
                 {'input': 'x', 'idempotency_key': 'k', 'attachments': ['a' * 32]}, None, []):
        with pytest.raises(ValueError):
            await bench.runtime.queue_add(USER, 'chat', body)
    item = bench.view()['items'][0]
    for body in ({'input': 'x' * 100001, 'revision': 1}, {'input': 'x'}, {'input': 'x', 'revision': True},
                 {'input': 'x', 'revision': 1, 'profile': 'other'}):
        with pytest.raises(ValueError):
            await bench.runtime.queue_edit(USER, 'chat', item['id'], body)


@live
async def test_disabled_user_never_dispatches_even_after_the_history_was_loaded(bench):
    accounts = {'owner': dict(USER)}
    bench.runtime.queue_user = accounts.get
    await bench.send('first')
    await bench.queue('two')
    async def gate():
        accounts.clear()  # Disabled while the item was being prepared.
    bench.gate = gate
    await bench.gateway.finish(1)
    await until(lambda: (bench.view()['paused'] or {}).get('code') == 'account')
    assert bench.gateway.texts == ['first'] and len(bench.rows()) == 1
    accounts['owner'] = dict(USER)
    bench.gate = None
    await bench.settle()
    # Turning the account on again does not start old messages by itself.
    assert bench.gateway.texts == ['first']


@live
async def test_queue_is_private_to_its_user_and_chat(bench):
    await bench.send('first')
    item = (await bench.queue('two'))['items'][0]
    stranger = dict(USER, id='stranger')
    assert bench.view(user=stranger)['items'] == [] and bench.view('other')['items'] == []
    for user, sid in ((stranger, 'chat'), (USER, 'other')):
        with pytest.raises(KeyError):
            await bench.runtime.queue_edit(user, sid, item['id'], {'input': 'x', 'revision': 1})
        with pytest.raises(KeyError):
            bench.runtime.queue_remove(user, sid, item['id'], {'revision': 1})
        with pytest.raises(KeyError):
            bench.runtime.queue_next(user, sid, item['id'], {'revision': 1})
    with pytest.raises(KeyError):
        await bench.queue('nowhere', sid='missing')
    assert bench.texts() == ['two']


@live
async def test_compression_keeps_one_queue_and_forks_stay_separate(bench):
    first = await bench.send('first')
    await bench.queue('two')
    with closing(sqlite3.connect(bench.catalog.profiles['default'] / 'state.db')) as c, c:
        c.execute("UPDATE sessions SET end_reason='compression' WHERE id='chat'")
    native_row(bench.catalog, 'tip', 'chat')
    native_row(bench.catalog, 'fork', 'chat', config={'_branched_from': 'chat'})
    bench.tips['chat'] = 'tip'
    assert bench.texts('tip') == ['two'] and bench.texts('fork') == []
    assert [i['input'] for i in (await bench.queue('three', sid='tip'))['items']] == ['two', 'three']
    await bench.queue('fork only', sid='fork')
    await until(lambda: ('fork', 'fork only', {}) in bench.gateway.starts)
    # A second native ID of the same chat still waits for its active run.
    assert bench.gateway.texts == ['first', 'fork only']
    await bench.gateway.finish(1)
    await until(lambda: 'two' in bench.gateway.texts)
    assert bench.gateway.starts[-1][:2] == ('tip', 'two')
    assert bench.runtime.get(USER, first['id'])['status'] == 'completed'
    await bench.settle()
    assert 'three' not in bench.gateway.texts
    await bench.gateway.finish(3)
    await until(lambda: bench.gateway.starts[-1][:2] == ('tip', 'three'))


@live
async def test_deleting_a_chat_removes_its_queue_and_refusal_keeps_it_paused(bench):
    from backend.session_deletion import SessionDeletion
    deletion = SessionDeletion(bench.runtime.journal)
    await bench.send('first')
    await bench.queue('two')
    await bench.gateway.finish(1, 'failed')
    await until(lambda: bench.view()['paused'])
    refused = bench.runtime.claim_deletion(USER, 'chat')
    await bench.settle()
    assert bench.rows("SELECT hold FROM message_queues")[0]['hold'] == 'deleting'
    deletion._outcome(USER, refused['operation_id'], 'refused')
    assert bench.texts() == ['two'] and bench.view()['paused']['code'] == 'kept'
    claim = bench.runtime.claim_deletion(USER, 'chat')
    deletion._outcome(USER, claim['operation_id'], 'deleted', ['chat'])
    assert bench.rows('SELECT * FROM message_queue_items') == [] and bench.rows('SELECT * FROM message_queues') == []
    with pytest.raises(RunConflict):
        bench.view()
    with pytest.raises(RunConflict):
        await bench.queue('late')
    await bench.settle()
    assert bench.gateway.texts == ['first']


@live
async def test_deletion_claim_wins_over_an_item_being_prepared(bench):
    entered, release = asyncio.Event(), asyncio.Event()
    await bench.send('first')
    await bench.queue('two')
    async def gate():
        entered.set()
        await release.wait()
    bench.gate = gate
    await bench.gateway.finish(1)
    await entered.wait()
    bench.runtime.claim_deletion(USER, 'chat')
    release.set()
    await bench.settle()
    assert bench.gateway.texts == ['first'] and len(bench.rows()) == 1
    assert bench.rows("SELECT hold FROM message_queues")[0]['hold'] == 'deleting'


@live
async def test_deletion_of_a_compressed_chat_reaches_a_queue_under_its_other_id(bench):
    native_row(bench.catalog, 'tip', 'other')
    with closing(sqlite3.connect(bench.catalog.profiles['default'] / 'state.db')) as c, c:
        c.execute("UPDATE sessions SET end_reason='compression' WHERE id='other'")
    await bench.send('first', sid='other')
    await bench.queue('two', sid='other')
    await bench.gateway.finish(1, 'failed')
    await until(lambda: bench.view('other')['paused'])
    from backend.session_deletion import SessionDeletion
    claim = bench.runtime.claim_deletion(USER, 'tip')
    SessionDeletion(bench.runtime.journal)._outcome(USER, claim['operation_id'], 'deleted', ['tip'])
    assert bench.rows('SELECT * FROM message_queue_items') == []


@pytest.mark.parametrize('state', ['deleted', 'prepared', 'native_unknown'])
def test_a_chat_deleted_by_older_code_loses_its_queue_at_the_next_start(bench, state):
    """Older code records a deletion and does not know about queues."""
    queue, member = bench.runtime.queue, {'id': 'member', 'profile': 'default'}
    for user, sid in ((USER, 'chat'), (USER, 'other'), (member, 'chat'), (USER, 'before-compression')):
        queue.add(user, sid, f'private words of {user["id"]} in {sid}', f'key-{user["id"]}-{sid}')
    with closing(bench.runtime.journal.connect()) as c, c:
        c.execute('INSERT INTO session_deletion_operations VALUES(?,?,?,?,?,?)', ('op', 'owner', 'default', 'chat', state, 1))
        c.execute('INSERT INTO session_deletions VALUES(?,?,?,?,?,?)', ('owner', 'default', 'chat', 'op', state, 1))
        # Claimed by this code, then confirmed by the older one.
        c.execute("UPDATE message_queues SET hold='deleting',hold_ref='op' WHERE session_id='before-compression'")
    bench.boot()
    left = [('member', 'chat'), ('owner', 'other')]
    if state != 'deleted':
        left += [('owner', 'before-compression'), ('owner', 'chat')]    # Not confirmed, so nothing is lost.
    for table in ('message_queues', 'message_queue_items'):
        rows = bench.rows(f'SELECT user_id,session_id FROM {table} ORDER BY user_id,session_id')
        assert [(row['user_id'], row['session_id']) for row in rows] == sorted(left)


def loop(bench, *ids):
    """A lineage that proves nothing: every one of these came from the next."""
    for sid, parent in zip(ids, (*ids[1:], ids[0])):
        native_row(bench.catalog, sid, parent)
        with closing(sqlite3.connect(bench.catalog.profiles['default'] / 'state.db')) as c, c:
            c.execute("UPDATE sessions SET end_reason='compression' WHERE id=?", (sid,))


def test_an_unclear_old_queue_does_not_block_deleting_another_chat(bench):
    from backend.session_deletion import SessionDeletion
    loop(bench, 'odd', 'odder')
    native_row(bench.catalog, 'tip', 'chat')
    with closing(sqlite3.connect(bench.catalog.profiles['default'] / 'state.db')) as c, c:
        c.execute("UPDATE sessions SET end_reason='compression' WHERE id='chat'")
    for sid in ('odd', 'odder', 'chat', 'other'):
        bench.runtime.queue.add(USER, sid, 'words in ' + sid, 'key-' + sid)
    claim = bench.runtime.claim_deletion(USER, 'tip')
    held = lambda: {row['session_id']: row['hold'] for row in bench.rows('SELECT session_id,hold FROM message_queues')}
    assert held() == {'odd': None, 'odder': None, 'chat': 'deleting', 'other': None}
    # The receipt from Hermes names every chat it deleted, also one with an unclear lineage.
    SessionDeletion(bench.runtime.journal)._outcome(USER, claim['operation_id'], 'deleted', ['tip', 'odder'])
    assert held() == {'odd': None, 'other': None}
    assert {row['session_id'] for row in bench.rows('SELECT session_id FROM message_queue_items')} == {'odd', 'other'}


def test_a_chat_with_an_unclear_lineage_is_not_deleted_past_other_queues(bench):
    loop(bench, 'odd', 'odder')
    bench.runtime.queue.add(USER, 'odd', 'mine', 'key-odd')
    assert bench.runtime.claim_deletion(USER, 'odd')['state'] == 'prepared', 'its own queue is certain'
    with closing(bench.runtime.journal.connect()) as c, c:
        for table in ('session_deletions', 'session_deletion_operations'):
            c.execute(f'DELETE FROM {table}')
    bench.runtime.queue.add(USER, 'other', 'maybe the same chat', 'key-other')
    with pytest.raises(RunConflict, match='could not be checked'):
        bench.runtime.claim_deletion(USER, 'odd')


def test_old_receipts_go_from_a_queue_in_use_and_younger_ones_stay(bench):
    import time
    queue, day = bench.runtime.queue, 86400
    for text, sid in (('old', 'chat'), ('young', 'chat'), ('waiting', 'chat'), ('old elsewhere', 'other')):
        queue.add(USER, sid, text, 'key-' + text)
    with closing(bench.runtime.journal.connect()) as c, c:
        for text, days, state in (('old', 31, 'sent'), ('young', 29, 'removed'), ('waiting', 90, 'queued'), ('old elsewhere', 31, 'removed')):
            c.execute('UPDATE message_queue_items SET updated_at=?,state=? WHERE request_key=?',
                      (time.time() - days * day, state, 'key-' + text))
        c.execute('UPDATE message_queues SET updated_at=?', (time.time() - 31 * day,))
    assert [item['input'] for item in queue.add(USER, 'chat', 'new', 'key-new')['items']] == ['waiting', 'new']
    assert [row['request_key'] for row in bench.rows('SELECT request_key FROM message_queue_items ORDER BY rowid')] == [
        'key-young', 'key-waiting', 'key-new']
    # A chat whose own queue was idle for as long gets a new one, with a higher revision.
    before = queue.add(USER, 'other', 'again', 'key-again')
    assert [item['input'] for item in before['items']] == ['again'] and before['revision'] > 1


def test_a_known_chat_finds_its_queue_without_reading_the_others(bench):
    queue, journal, connect, seen = bench.runtime.queue, bench.runtime.journal, bench.runtime.journal.connect, []
    for number in range(3):
        queue.add(USER, f'chat-{number}', 'words', f'key-{number}')
    def traced():
        c = connect()
        c.set_trace_callback(seen.append)
        return c
    journal.connect = traced
    assert len(queue.view(USER, 'chat-0')['items']) == 1
    journal.connect = connect
    with closing(connect()) as c:
        plans = [row['detail'] for sql in seen if 'FROM message_queues' in sql for row in c.execute('EXPLAIN QUERY PLAN ' + sql)]
    assert plans and all('session_id=?' in plan for plan in plans), plans


@live
async def test_queued_text_never_reaches_logs_or_events(bench):
    records = []
    handler = logging.Handler()
    handler.emit = lambda record: records.append(record.getMessage())
    logging.getLogger().addHandler(handler)
    try:
        await bench.send('first')
        await bench.queue('very private words')
        bench.gateway.available = False
        bench.runtime._queue_wake.set()
        await bench.settle()
    finally:
        logging.getLogger().removeHandler(handler)
    assert 'very private words' not in json.dumps(records)
    assert 'very private words' not in json.dumps(bench.rows('SELECT * FROM events'))


def test_older_code_can_ignore_the_queue_tables(bench):
    """Rollback: the run journal works on the same file without the queue module."""
    bench.runtime.queue.add(USER, 'chat', 'two', 'key')
    journal = RunJournal(bench.path)
    run, created = journal.submit('owner', 'default', 'chat', 'direct', 'direct-key')
    assert created and journal.get('owner', run['id'])['input'] == 'direct'
    # The only trigger is on the queue's own table. Nothing acts on a table that code from before the queue writes.
    triggers = {(row['name'], row['tbl_name']) for row in bench.rows("SELECT name,tbl_name FROM sqlite_master WHERE type='trigger'")}
    assert triggers == {('message_queue_words', 'message_queue_items')}
