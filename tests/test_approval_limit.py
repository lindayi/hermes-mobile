"""An approval lasts as long as Hermes waits for it; synthetic events only."""
import json
import math
import time
from contextlib import closing

import pytest

from backend import orchestration
from test_orchestration import BODY, USER, runtime_at


def event(**extra):
    return {'event': 'approval.request', 'run_id': 'upstream', 'request_id': 'action',
            'timestamp': time.time(), 'command': 'echo synthetic', 'description': 'Review command',
            'choices': ['once', 'deny'], **extra}


async def ask(tmp_path, *events):
    o, j, g = runtime_at(tmp_path)
    try:
        run = await o.submit(USER, BODY)
        await g.started.wait()
        rows = []
        for item in events:
            o._approval(USER, o.get(USER, run['id']), item)
            with closing(j.connect()) as c:
                rows.append(dict(c.execute('SELECT * FROM orchestration_approvals').fetchone()))
        return rows, [e for e in j.events(USER['id'], run['id']) if e['name'] == 'approval']
    finally:
        await o.close()


@pytest.mark.asyncio
@pytest.mark.parametrize('extra,seconds', [
    ({'timeout_s': 1800}, 1800), ({'timeout_s': 60}, 60), ({}, 300), ({'timeout_s': 7200}, 1800),
], ids=['thirty-minutes', 'one-minute', 'unstated', 'above-the-limit'])
async def test_a_new_approval_lasts_as_long_as_hermes_waits(tmp_path, extra, seconds):
    before = time.time()
    rows, events = await ask(tmp_path, event(**extra))
    assert before + seconds - 1 <= rows[0]['expires_at'] <= time.time() + seconds
    assert events[0]['data']['expires_at'] == rows[0]['expires_at']


@pytest.mark.asyncio
async def test_a_replayed_event_does_not_extend_the_time(tmp_path):
    first = event(timeout_s=600)
    rows, events = await ask(tmp_path, first, first)
    assert rows[0]['expires_at'] == rows[1]['expires_at'] and len(events) == 1


@pytest.mark.parametrize('bad', [None, True, 0, -5, math.nan, math.inf, '1800', [], 10 ** 400])
def test_an_unusable_wait_falls_back_to_five_minutes(bad):
    assert orchestration.approval_expiry({'timestamp': 1000.0, 'timeout_s': bad}, now=1000.0) == 1300.0


@pytest.mark.parametrize('fields,expected', [
    ({'timeout_s': 1800, 'expires_at': 1100.0}, 1100.0),   # The earlier limit wins.
    ({'timeout_s': 60, 'expires_at': 9000.0}, 1060.0),
    ({'expires_at': 9000.0}, 1300.0),
    ({'timeout_s': 1800, 'expires_at': math.nan}, 2800.0),
    ({'timeout_s': 1800, 'timestamp': 940.0}, 2740.0),     # The wait began when Hermes asked.
    ({'timeout_s': 1800, 'timestamp': 5000.0}, 2800.0),    # A clock ahead of ours adds nothing.
    ({'timeout_s': 1800, 'timestamp': 'soon'}, 2800.0),
])
def test_the_limit_counts_from_the_request(fields, expected):
    assert orchestration.approval_expiry({'timestamp': 1000.0, **fields}, now=1000.0) == expected
