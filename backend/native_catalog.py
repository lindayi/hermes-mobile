"""Read-only native history catalogue; never writes Hermes SQLite state.

A narrow fallback for inventory while an authenticated gateway API is unavailable.
Native resume/execution is deliberately handled separately via the gateway contract.
"""
from bisect import bisect_left
from pathlib import Path
import json
import re
import sqlite3
from backend.attached_files import BLOCK_END, FILE_ID, typed_text, without_block
from backend.tool_presentation import tool_summary
from backend.context_compression_presentation import compression_ids
from backend.runtime_notice_presentation import runtime_notice_ids
from backend.task_reminder_presentation import reminder_projections, matches_user


# Expansion, not target-page limits: keep ordinary multi-hundred tool turns whole.
TURN_PAGE_MAX_ROWS = 10_000
TURN_PAGE_MAX_EXTRA_BYTES = 8 * 1024 * 1024
_TURN_PUBLIC_BYTES = ('COALESCE(length(CAST(content AS BLOB)),0)'
                      '+COALESCE(length(CAST(tool_calls AS BLOB)),0)')
_TURN_METADATA = ("id,role,CASE WHEN role='user' AND (" + _TURN_PUBLIC_BYTES + ')<='
                  + str(TURN_PAGE_MAX_EXTRA_BYTES) + ' THEN content END AS content,'
                  + _TURN_PUBLIC_BYTES + ' AS public_bytes')


def _turn_page_start(candidates, requested_offset, count, processes=()):
    """Consume newest-first boundary metadata, never a whole transcript."""
    offset, extra_bytes = requested_offset, 0
    for distance, row in enumerate(candidates):
        if count + distance > TURN_PAGE_MAX_ROWS:
            return offset, 'row_cap'
        if distance:
            extra_bytes += row['public_bytes']
            if extra_bytes > TURN_PAGE_MAX_EXTRA_BYTES:
                return offset, 'byte_cap'
        offset = requested_offset - distance
        if offset == 0:
            break
        if row['role'] == 'user' and row['id'] not in processes:
            if row['public_bytes'] > TURN_PAGE_MAX_EXTRA_BYTES:
                # Do not load an oversized user envelope just to classify it.
                return offset, 'byte_cap'
            if not _non_turn_user(row['content']):
                break
    return offset, None


def _composed_page(connection, session_id, visibility, synthetic, offset, limit, total, turn_boundary, processes=()):
    """Merge ordered IDs with journal rows, retaining only a bounded suffix."""
    from collections import deque
    from heapq import merge
    from itertools import islice

    if offset >= total:
        return [], offset, None
    end = min(total, offset + limit)
    native = ((row['id'], -1, row['id']) for row in connection.execute(
        'SELECT id FROM messages WHERE session_id=?' + visibility + ' ORDER BY id', (session_id,)))
    ordered = merge(native, sorted(synthetic, key=lambda row: (row[0], row[1])),
                    key=lambda row: (row[0], row[1]))
    retained = list(deque(islice(ordered, end),
                         maxlen=TURN_PAGE_MAX_ROWS + 1 if turn_boundary else limit))
    start = end - len(retained)

    def candidates():
        for index in range(offset - start, -1, -1):
            item = retained[index][2]
            if isinstance(item, int):
                yield connection.execute('SELECT ' + _TURN_METADATA
                                         + ' FROM messages WHERE session_id=? AND id=?',
                                         (session_id, item)).fetchone()
            else:
                public_bytes = len((item.get('content') or '').encode('utf-8'))
                if item.get('tool_calls'):
                    public_bytes += len(json.dumps(item['tool_calls']).encode('utf-8'))
                yield dict(item, public_bytes=public_bytes)

    reason = None
    if turn_boundary:
        offset, reason = _turn_page_start(candidates(), offset, end - offset, processes)
    return [row[2] for row in retained[offset - start:]], offset, reason


def _tool_calls(value):
    try:
        calls = json.loads(value) if value else []
    except (ValueError, TypeError):
        return []
    return [call for call in calls if isinstance(call, dict)] if isinstance(calls, list) else []


def _remember_tool_names(names, calls, summaries):
    for call in calls:
        function = call.get('function')
        if isinstance(function, dict) and isinstance(function.get('name'), str):
            call['summary'] = tool_summary(function['name'], function.get('arguments'))
            if isinstance(call.get('id'), str):
                names[call['id']] = function['name']
                summaries[call['id']] = call['summary']


def _tool_status(content):
    """Absence of a reported error is not evidence of success."""
    try:
        result = json.loads(content)
    except (ValueError, TypeError):
        return 'unknown'
    if not isinstance(result, dict):
        return 'unknown'
    status = result.get('status')
    exit_code = result.get('exit_code')
    has_exit_code = type(exit_code) is int
    if (result.get('error') or result.get('success') is False or result.get('isError') is True
            or status in ('failed', 'error', 'timeout', 'cancelled') or (has_exit_code and exit_code != 0)):
        return 'failed'
    if result.get('success') is True or status in ('success', 'ok') or (has_exit_code and exit_code == 0):
        return 'success'
    if status == 'completed':
        return 'completed'
    return 'unknown'


def _delegation_status(content):
    """Recognize only the native batch-completion envelope, never mentions."""
    if not isinstance(content, str) or not re.match(r'\A\[ASYNC DELEGATION BATCH COMPLETE — [^\]\r\n]+\](?:\r?\n|\Z)', content):
        return None
    headers = re.findall(r'^--- [✓✗⚠] TASK \d+/\d+(?:(?!^--- ).)*?  \(status=([^,\s)]+)([^\n]*)\) ---$', content, re.MULTILINE | re.DOTALL)
    outcomes = []
    for status, detail in headers:
        if 'TRUNCATED:' in detail:
            outcomes.append('mixed')
        elif status in ('completed', 'success'):
            outcomes.append('completed')
        elif status in ('failed', 'error', 'timeout', 'cancelled'):
            outcomes.append('failed')
        else:
            outcomes.append('mixed')
    if outcomes:
        return outcomes[0] if len(set(outcomes)) == 1 else 'mixed'
    if re.search(r'^--- ERROR ---\nThe batch did not complete successfully:', content, re.MULTILINE):
        return 'failed'
    # The envelope proves completion, not a successful outcome.
    return 'completed'


def _native_guidance(content):
    """Only a whole native OOB envelope is a non-turn user record."""
    if not isinstance(content, str):
        return None
    opening = ('[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered '
               'once at this position; not tool output and not a new delivery when replayed '
               'from conversation history]')
    match = re.fullmatch(re.escape(opening) + r'\r?\n(.*?)\r?\n\[/OUT-OF-BAND USER MESSAGE\]',
                         content, re.DOTALL)
    return match.group(1) if match else None


def _non_turn_user(content):
    return _delegation_status(content) is not None or _native_guidance(content) is not None


def _ordinary_user(row, processes=()):
    return (row['role'] == 'user' and row['id'] not in processes
            and not _non_turn_user(row['content']))


def _saved_again(row, run):
    """An old answer or tool row that compression saved again after this run was admitted.

    It gets a new ID and keeps its old time. A user row is never skipped for its time.
    """
    if run is None or row['role'] not in ('assistant', 'tool'):
        return False
    at, since = (source[name] if name in source.keys() else None
                 for source, name in ((row, 'timestamp'), (run, 'created_at')))
    return isinstance(at, (int, float)) and isinstance(since, (int, float)) and at < since


def _first_turn_row(rows, processes=(), run=None):
    """Only explicit non-turn rows, and older rows saved again, may precede an admitted user."""
    return next((row for row in rows if row['role'] != 'system'
                 and row['id'] not in processes and not _saved_again(row, run)
                 and not (row['role'] == 'user' and _non_turn_user(row['content']))), None)


def _completed_turn(rows, run, tool_events=(), processes=(), reminders=()):
    """Match one anchored turn and prove recorded tools, never equal text later.

    Anonymous callbacks cannot be attributed by globally matching tool names.
    Keep the coherent journal overlay unless every recorded call has a native
    result ID in this same admitted turn. Final text alone proves no tools.
    Returns the ID of the proven answer row, or None.
    """
    expected = set()
    for event in tool_events:
        data = event['data']
        call_id = data.get('tool_call_id') or data.get('toolCallId') or data.get('call_id')
        if not isinstance(call_id, str) or not call_id:
            return None
        expected.add(call_id)
    first = _first_turn_row(rows, processes, run)
    if not matches_user(first, run, reminders):
        return None
    last, results = first, set()
    for row in rows:
        if row['id'] in processes:
            continue
        if _ordinary_user(row, processes):
            break
        if row['role'] == 'tool' and 'tool_call_id' in row.keys():
            results.add(row['tool_call_id'])
        last = row
    proven = (last['role'] == 'assistant' and not _tool_calls(last['tool_calls'])
              and last['content'] == run['output'] and expected <= results)
    return last['id'] if proven else None


def _run_facts(run):
    """Recorded identity, outcome and times of the owned run a user message started."""
    return {'idempotency_key': run.get('idempotency_key'), 'run_status': run.get('status'),
            'run_created_at': run.get('created_at'), 'run_updated_at': run.get('updated_at')}


def _journal_turn(run, events):
    """Materialize one proved, completed admission before a later native turn."""
    common = {'tool_calls': None, 'timestamp': run['created_at'], 'run_id': run['id'],
              'run_status': run['status'], 'source': 'journal', 'run_error': run['error']}
    prefix = 'journal:' + run['id'] + ':'
    user_item = dict(common, id=prefix + 'user', role='user', content=run['input'], **_run_facts(run))
    if run.get('attachment_ids'):
        user_item['attachment_ids'] = list(run['attachment_ids'])
    items = [user_item]
    pending, text_parts = [], []

    def public_text(text, event_id, observed_at, timed_chunks=None):
        if text.strip():
            item = dict(common, id=prefix + 'text:' + str(event_id), role='assistant',
                        channel='commentary', content=text, timestamp=observed_at, observed_at=observed_at)
            if timed_chunks is not None:
                item['timed_chunks'] = timed_chunks
            items.append(item)

    def flush_text():
        if text_parts:
            # One public disclosure, but no loss of recorded receipt boundaries:
            # late background results may need to split it after materialization.
            public_text(''.join(text for _, text, _ in text_parts), text_parts[0][0], text_parts[0][2],
                        [dict(text=text, observed_at=stamp) for _, text, stamp in text_parts]
                        if len(text_parts) <= 8192 else [])
            text_parts.clear()

    for event in events:
        if event['name'] == 'delta':
            text_parts.append((event['id'], event['data']['text'], event.get('observed_at')))
            continue
        if event['name'] == 'commentary':
            flush_text()
            public_text(event['data']['text'], event['id'], event.get('observed_at'))
            continue
        if event['name'] == 'steering':
            flush_text()
            data = event['data']
            items.append(dict(id=prefix + 'steering:' + data['id'], role='user', kind='guidance',
                              content=data['input'], tool_calls=None, timestamp=data.get('created_at'),
                              run_id=run['id'], source='journal', steering_id=data['id'],
                              idempotency_key=data['idempotency_key'], steer_id=data.get('steer_id'),
                              steering_status=data['status'], turn_boundary=False))
            continue
        if event['name'] == 'clarification':
            flush_text()
            data = event['data']
            items.append(dict(common, id=prefix + 'clarification:' + data['question_id'],
                              role='assistant', kind='clarification', content=data['question'],
                              clarification_status=data['status'], clarification_answer=data.get('answer'),
                              timestamp=event.get('observed_at') or data.get('created_at')))
            continue
        if event['name'] != 'tool':
            continue
        data = event['data']
        name = data.get('name') or data.get('tool') or data.get('tool_name') or 'Tool'
        call_id = data.get('tool_call_id') or data.get('toolCallId') or data.get('call_id')
        status = data.get('status') or data.get('event', '').removeprefix('tool.')
        running = status in ('started', 'running', 'working', 'pending')
        previous = next((item for item in pending if (item.get('tool_call_id') == call_id
                                                     if call_id else item['name'] == name)), None)
        item = dict(common, id=prefix + str(event['id']), role='tool', content='', name=name,
                    tool_call_id=call_id, summary=data.get('summary') or (previous or {}).get('summary') or name,
                    status=status, error=data.get('error'), is_error=data.get('is_error'),
                    timestamp=event.get('observed_at'), observed_at=event.get('observed_at'), duration=data.get('duration'))
        if previous is not None and not running:
            pending.remove(previous)
            # Completion updates outcome, not where the call originally appeared.
            previous.update({key: value for key, value in item.items() if key not in ('id', 'timestamp', 'observed_at')})
        else:
            flush_text()
            items.append(item)
            if running:
                pending.append(item)
    # Authoritative output replaces the uncommitted tail, equal or different.
    # Earlier boundary-committed progress stays; without output keep the draft.
    if run['output'] is None:
        flush_text()
    for item in pending:
        item['status'] = 'unknown'
    final = dict(common, id=prefix + 'assistant', role='assistant', content=run['output'],
                 timestamp=run.get('updated_at'), observed_at=run.get('updated_at'))
    # These are already allowlisted public replay deltas, not visible progress.
    # Only a separately loaded, owned background receipt can commit a prefix.
    # Omit oversized metadata wholesale rather than impute missing boundaries.
    if text_parts and len(text_parts) <= 8192 and sum(len(text) for _, text, _ in text_parts) <= 262144:
        final['public_tail'] = [dict(text=text, observed_at=stamp) for _, text, stamp in text_parts]
    items.append(final)
    # Presentation-only messages travel with their following raw row. Paging and
    # turn expansion still operate on the original composed sequence.
    raw, guidance = [], []
    for item in items:
        if item.get('kind') == 'guidance':
            guidance.append(item)
        else:
            if guidance:
                item['_guidance_before'] = guidance
                guidance = []
            raw.append(item)
    return raw


def _native_rewrites(connection, session_id, columns):
    """Resolve compaction copies, not equal text from distinct native turns.

    archive_and_compact preserves this public identity while changing row IDs.
    Require an archived source and a unique live successor (or newest archived
    generation). Multiple live identities are ambiguous and remain untouched.
    Query IDs only: do not materialize the full tool transcript or sidecars.
    """
    if not {'active', 'compacted'} <= columns:
        return {}
    identity = ['role', 'content', 'timestamp', 'tool_calls']
    identity += [name for name in ('tool_call_id', 'tool_name', 'display_kind',
                                  'display_metadata', 'platform_message_id') if name in columns]
    partition = ','.join(identity)
    # One identity sort/window, rather than archived × later-row comparisons.
    # SQLite retains exact NULL-safe identity semantics; Python receives IDs only.
    pairs = connection.execute(
        'WITH identities AS (SELECT id,active,compacted,'
        ' SUM(active=1) OVER identity_group AS live_count,'
        ' MAX(CASE WHEN active=1 THEN id END) OVER identity_group AS live_id,'
        ' MAX(id) OVER identity_group AS newest_id'
        ' FROM messages WHERE session_id=? AND timestamp IS NOT NULL'
        ' AND (active=1 OR compacted=1)'
        ' WINDOW identity_group AS (PARTITION BY ' + partition + '))'
        ' SELECT id AS old_id,CASE WHEN live_id>id THEN live_id ELSE newest_id END AS new_id'
        ' FROM identities WHERE active=0 AND compacted=1 AND live_count<=1'
        ' AND newest_id>id', (session_id,))
    return {row['old_id']: row['new_id'] for row in pairs}


def _repeated_steps(connection, session_id, columns, processes=(), rewrites=()):
    """Every copy of a step that compression saved again, with the one copy to show.

    Compression shortens old tool results and arguments. It keeps the time and the
    ordered call IDs and tools, and can save the full result once more after the
    answer. So equal text, as in _native_rewrites, does not find these copies. A
    result belongs to the newest call with its ID, and its tool if that is known,
    that is not later than it. A copy below a newer question is in the wrong turn, so
    it shows only if there is no other. Of the rest the live call shows, or else the
    newest one, if its results follow it. Anything ambiguous stays as it is. This is
    for display only: an admission anchor never follows it, because the copy to show
    can be older than the anchor.
    """
    if not {'active', 'compacted', 'tool_call_id', 'tool_name'} <= columns:
        return {}
    # Without an archived step every row is live, and there is nothing to match.
    if not connection.execute("SELECT 1 FROM messages WHERE session_id=? AND active=0 AND compacted=1"
                              " AND role IN ('assistant','tool') LIMIT 1", (session_id,)).fetchone():
        return {}
    text = "CASE WHEN json_type(value,'{0}')='text' THEN json_extract(value,'{0}') END"
    # Identities only: arguments can be large and never enter Python. A list with
    # anything but calls has no usable identity.
    pairs = ("(SELECT json_group_array(json(CASE WHEN type='object' THEN json_array(COALESCE(" + text.format('$.id') + ','
             + text.format('$.call_id') + '),' + text.format('$.function.name') + ") ELSE '[null,null]' END))"
             " FROM json_each(CASE WHEN json_valid(tool_calls) THEN CASE WHEN json_type(tool_calls)='array'"
             " THEN tool_calls ELSE '[]' END ELSE '[]' END))")
    visible = ' AND timestamp IS NOT NULL AND (active=1 OR compacted=1) ORDER BY id'
    places, latest = [], []
    for row in connection.execute("SELECT id,role,content,timestamp FROM messages WHERE session_id=? AND role='user'"
                                  + visible, (session_id,)):
        if row['id'] not in rewrites and _ordinary_user(row, processes):
            places.append(row['id'])
            latest.append(max(row['timestamp'], latest[-1] if latest else row['timestamp']))

    def in_turn(row):
        before = bisect_left(places, row['id'])
        return not before or latest[before - 1] <= row['timestamp']

    groups, owners = {}, {}
    for row in connection.execute(
            'SELECT id,active,timestamp,content,' + pairs + " AS pairs FROM messages WHERE session_id=? AND role='assistant'"
            " AND tool_calls!=''" + visible, (session_id,)):
        calls = json.loads(row['pairs'])
        if row['id'] in processes or not calls or not all(all(pair) for pair in calls):
            continue
        groups.setdefault((row['pairs'], row['content'], row['timestamp']), []).append(row)
    for key in groups:
        for call, name in json.loads(key[0]):
            owners.setdefault(call, []).append((key, name))
    results, owned = {}, {}
    for row in connection.execute(
            "SELECT id,active,timestamp,tool_call_id,tool_name FROM messages WHERE session_id=? AND role='tool'"
            " AND tool_call_id!=''" + visible, (session_id,)):
        results.setdefault((row['tool_call_id'], row['tool_name'], row['timestamp']), []).append(row)
    for (call, tool, at), rows in results.items():
        earlier = [(key, name) for key, name in owners.get(call, ()) if key[2] <= at]
        # A bridge tool can run another one, so its result can have another name.
        earlier = [key for key, name in earlier if name == tool] or [key for key, _ in earlier]
        newest = max((key[2] for key in earlier), default=None)
        nearest = [key for key in earlier if key[2] == newest]
        if len(nearest) == 1:
            owned.setdefault(nearest[0], []).append(rows)
    shown = {}
    for key, rows in groups.items():
        mine = owned.get(key, [])
        if (any(sum(row['active'] for row in found) > 1 for found in (rows, *mine))
                or len(rows) == 1 and all(len(found) == 1 for found in mine)):
            continue
        usable = []
        for found in mine:
            placed = [row for row in found if in_turn(row)] or found
            usable.append([row['id'] for row in placed if row['active']] or [row['id'] for row in placed])
        order = sorted(rows, key=lambda row: (in_turn(row), row['active'], row['id']), reverse=True)
        keep = next((row['id'] for row in order if all(max(found) > row['id'] for found in usable)), None)
        if keep is None:
            continue
        if len(rows) > 1:
            shown.update((row['id'], keep) for row in rows)
        for found, choices in zip(mine, usable):
            if len(found) > 1:
                first = next(value for value in choices if value > keep)
                shown.update((row['id'], first) for row in found)
    return shown


def _rewritten_turn_ids(connection, session_id, anchor, run, rewrites, processes=(), reminders=()):
    """Prove admission in the oldest usable anchor generation, then trace IDs.

    Each generation ends at its first ordinary user or reinserted older row.
    Never widen a relocated start into an interval across summary/new-turn rows.
    Only IDs accumulate; public bodies are streamed one row at a time.
    """
    if not anchor or anchor['canonical_session_id'] != session_id or not rewrites:
        return None
    original = anchor['message_id']
    target = rewrites.get(original, original)
    anchors = sorted({original, target} | {old for old, new in rewrites.items() if new == target})
    origins = {}
    for old, new in rewrites.items():
        origins[new] = min(old, origins.get(new, old))
    query = ('SELECT id,role,content,timestamp FROM messages WHERE session_id=? AND id>?'
             ' AND (active=1 OR compacted=1) ORDER BY id')
    admitted = None
    for boundary in anchors:
        first = _first_turn_row(iter(connection.execute(query, (session_id, boundary))), processes, run)
        if matches_user(first, run, reminders):
            admitted = first['id']
            break
    if admitted is None:
        return None
    current = rewrites.get(admitted, admitted)
    copies = sorted({admitted, current} | {old for old, new in rewrites.items() if new == current})
    owned = {current}
    later_user = False
    for start in copies:
        for row in connection.execute(query, (session_id, start)):
            if row['id'] in processes:
                continue
            if _ordinary_user(row, processes):
                later_user = later_user or row['id'] not in rewrites
                break
            # A cloned earlier context row starts another generation, even if
            # that compaction did not emit a user-role summary.
            if origins.get(row['id'], row['id']) <= origins.get(start, start):
                break
            resolved = rewrites.get(row['id'], row['id'])
            if origins.get(resolved, row['id']) < start and resolved not in owned:
                # This retained row existed before this user copy but was not
                # inside an earlier proved turn. Its old end boundary may have
                # aged out; relocation must not assign it to the overlay.
                break
            owned.add(resolved)
    return owned, later_user


def _shown_anchor(connection, session_id, columns, run, anchor, processes=()):
    """Follow an admission anchor whose row compression hid and saved again.

    Such a row is neither live nor archived, so _native_rewrites does not know it.
    The admitted turn can still be at its first place, so that is tried first. Only an
    exact copy counts. An undone message has no copy and stays hidden.
    """
    if (not run or not anchor or anchor['canonical_session_id'] != session_id
            or not {'active', 'compacted'} <= columns):
        return anchor
    old = (anchor['message_id'], session_id)
    if not connection.execute('SELECT 1 FROM messages WHERE id=? AND session_id=? AND active=0 AND compacted=0', old).fetchone():
        return anchor
    tail = connection.execute('SELECT id,role,content,timestamp FROM messages WHERE id>? AND session_id=?'
                              ' AND (active=1 OR compacted=1) ORDER BY id', old)
    if matches_user(_first_turn_row(iter(tail), processes, run), run):
        return anchor
    same = ' AND '.join(f'copy.{name} IS old.{name}' for name in (
        'session_id', 'role', 'content', 'timestamp', 'tool_calls', 'tool_call_id', 'tool_name',
        'display_kind', 'display_metadata', 'platform_message_id') if name in columns)
    found = connection.execute('SELECT MIN(copy.id) FROM messages old JOIN messages copy ON ' + same
                               + ' AND copy.id>old.id AND (copy.active=1 OR copy.compacted=1)'
                               ' WHERE old.id=? AND old.session_id=? AND old.timestamp IS NOT NULL', old).fetchone()[0]
    if not found:
        return anchor
    # A question between them that is not from before the admission could be another turn.
    between = connection.execute(
        "SELECT copy.id,copy.role,copy.content FROM messages copy WHERE copy.session_id=? AND copy.id>? AND copy.id<?"
        " AND copy.role='user' AND (copy.active=1 OR copy.compacted=1) AND NOT EXISTS (SELECT 1 FROM messages old"
        ' WHERE old.id<=? AND old.timestamp IS NOT NULL AND ' + same + ')', (session_id, old[0], found, old[0]))
    return anchor if any(_ordinary_user(row, processes) for row in between) else dict(anchor, message_id=found)


def _relocated_anchor(anchor, rewrites):
    return dict(anchor, message_id=rewrites.get(anchor['message_id'], anchor['message_id'])) if anchor else None


def _visible(columns):
    if {'active', 'compacted'} <= columns:
        return ' AND (active=1 OR compacted=1)'
    return ' AND active=1' if 'active' in columns else ''


def compression_line(connection, session_id):
    """This session, then the sessions it continues after compression. The last one is its root.

    Mirror SessionDB's turn-lease parent walk: compression-ended parents
    only, with branch/delegate markers bound to that exact parent (copied
    markers on a later compression child do not make it a new fork).
    """
    available = {row[1] for row in connection.execute('PRAGMA table_info(sessions)')}
    fields = ','.join(name for name in ('id', 'parent_session_id', 'end_reason', 'source', 'model_config')
                      if name in available)

    def row_for(sid):
        row = connection.execute('SELECT ' + fields + ' FROM sessions WHERE id=?', (sid,)).fetchone()
        return dict(row) if row else {}

    line, row = [], row_for(session_id)
    while True:
        if session_id in line or len(line) >= 100:
            raise ValueError('Ambiguous native compression lineage')
        line.append(session_id)
        parent = row.get('parent_session_id')
        if not parent or row.get('source') == 'tool':
            return line
        config = json.loads(row.get('model_config') or '{}')
        if not isinstance(config, dict):
            raise ValueError('Invalid native compression provenance')
        row = row_for(parent)
        if (any(config.get(marker) == parent for marker in ('_branched_from', '_delegate_from', '_reset_from'))
                or row.get('end_reason') != 'compression'):
            return line
        session_id = parent


def typed_messages(connection, session_id, columns, turns):
    """Saved rows that carry the exact text about a run's files: what the chat shows, and the turn.

    The text names its files by their IDs, so a row leads straight to its run. The
    message of a run is the first one after its admission that starts with what was
    sent. Compression keeps the time of what it copies, here and in the next session,
    so only a row with that same time is a copy. Any later message stays as written.
    In a record that Hermes wrote when it compressed the chat only that text is left out.
    """
    if not turns:
        return {}
    owners = {file_id: turn for turn in turns for file_id in FILE_ID.findall(turn['run']['_sent']['block'])}
    sessions = {session_id, *(turn['anchor']['canonical_session_id'] for turn in turns)}
    rows = connection.execute(
        'SELECT id,session_id,role,content,' + ('timestamp' if 'timestamp' in columns else 'NULL AS timestamp')
        + ' FROM messages WHERE session_id IN (SELECT value FROM json_each(?))' + _visible(columns)
        + " AND role IN ('user','assistant') AND instr(CAST(content AS BLOB),?)>0 ORDER BY id",
        (json.dumps(sorted(sessions)), BLOCK_END.encode()))
    first, found, records, shown = {}, [], [], {}
    for row in rows:
        content = row['content'] if isinstance(row['content'], str) else ''
        named = {id(owners[key]): owners[key] for key in FILE_ID.findall(content) if key in owners}.values()
        for turn in named:
            text = (typed_text(content, turn['run'])
                    if row['role'] == 'user' and row['id'] > turn['anchor']['message_id'] else None)
            if text is not None:
                own = first.setdefault(turn['run']['id'], row)
                if row['session_id'] == session_id and (row['id'] == own['id'] or (
                        own['timestamp'] is not None and row['timestamp'] == own['timestamp'])):
                    found.append((row['id'], text, turn))
        if named and row['session_id'] == session_id:
            records.append((row['id'], content, named))
    for message_id, text, turn in found:
        shown.setdefault(message_id, (text, turn))
    # Words at its start do not prove such a record. The chat must have been compressed too.
    if len(sessions) > 1 or 'compacted' in columns and connection.execute(
            'SELECT 1 FROM messages WHERE session_id=? AND compacted=1 LIMIT 1', (session_id,)).fetchone():
        for message_id, content, named in records:
            if message_id in shown:
                continue
            text = None
            for turn in named:
                less = without_block(content if text is None else text, turn['run'])
                text = text if less is None else less
            if text is not None:
                shown[message_id] = text, None
    return shown


class NativeCatalog:
    def __init__(self, profiles):
        self.profiles = {name: Path(path).resolve() for name, path in profiles.items()}

    def _connect(self, profile):
        path = self.profiles[profile] / 'state.db'
        connection = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
        connection.row_factory = sqlite3.Row
        connection.execute('PRAGMA query_only=ON')
        return connection

    def sessions(self, profile, limit=50, offset=0, q='', kind='chats', *, excluded_ids=(), first=(),
                 file_turns=None):
        """Newest first. Each group of IDs in `first` comes before the rest, on every page."""
        import json
        from contextlib import closing
        from backend.catalog_search import search_filter
        limit, offset = max(1, min(int(limit), 100)), max(0, int(offset))
        with closing(self._connect(profile)) as c:
            c.execute('BEGIN')
            columns = {row[1] for row in c.execute('PRAGMA table_info(sessions)')}
            where, params, check_deadline = search_filter(c, columns, kind=kind, q=q, excluded_ids=excluded_ids,
                                                          file_turns=file_turns)
            groups = [json.dumps(list(ids)) for ids in first]
            rank = ''.join('id IN (SELECT value FROM json_each(?)) DESC,' for _ in groups)
            total = c.execute('SELECT count(*) FROM sessions ' + where, params).fetchone()[0]
            check_deadline()
            rows = c.execute('SELECT id,title,source,started_at,last_activity_at,parent_session_id FROM sessions ' + where + ' ORDER BY ' + rank + 'COALESCE(last_activity_at,started_at) DESC,id LIMIT ? OFFSET ?', (*params, *groups, limit, offset)).fetchall()
            items = [dict(row, updated_at=row['last_activity_at'] or row['started_at']) for row in rows]
        check_deadline()
        return {'items': items, 'total': total}

    def jobs(self, profile):
        import json
        path = self.profiles[profile] / 'cron' / 'jobs.json'
        if not path.exists():
            return {'items': []}
        payload = json.loads(path.read_text())
        jobs = payload.get('jobs', []) if isinstance(payload, dict) else payload
        if isinstance(jobs, dict):
            jobs = list(jobs.values())
        allowed = ('id','name','prompt','schedule','enabled','state','next_run_at','last_run_at','last_status','no_agent')
        return {'items': [{key: job.get(key) for key in allowed} for job in jobs]}

    def conversation_roots(self, profile, session_ids):
        """Current compression identity, not an admission/history watermark.

        One read-only snapshot is closed before admission can dispatch upstream.
        """
        from contextlib import closing
        with closing(self._connect(profile)) as c:
            c.execute('BEGIN')
            return {sid: compression_line(c, sid)[-1] for sid in session_ids}

    def compression_line(self, profile, session_id):
        """As above, with every session between. An unclear line says nothing about earlier sessions."""
        from contextlib import closing
        with closing(self._connect(profile)) as c:
            c.execute('BEGIN')
            try:
                return compression_line(c, session_id)
            except ValueError:
                return [session_id]

    def history_anchor(self, profile, session_id, canonical_session_id=None):
        """Capture an ID boundary, including hidden rows; never a text heuristic."""
        from contextlib import closing
        with closing(self._connect(profile)) as c:
            canonical_session_id = canonical_session_id or session_id
            if not c.execute('SELECT 1 FROM sessions WHERE id=?', (session_id,)).fetchone():
                raise KeyError(session_id)
            message_id = c.execute('SELECT COALESCE(MAX(id),0) FROM messages WHERE session_id=?', (canonical_session_id,)).fetchone()[0]
        return {'session_id': session_id, 'canonical_session_id': canonical_session_id or session_id,
                'message_id': message_id}

    def newest_message(self, profile):
        """The newest message ID of any chat. Later rows, also copies, get higher ones."""
        from contextlib import closing
        with closing(self._connect(profile)) as c:
            return c.execute('SELECT COALESCE(MAX(id),0) FROM messages').fetchone()[0]

    def changed_since(self, profile, session_ids, message_id):
        """Tell whether this chat, also after a compression, has a message newer than that ID."""
        from contextlib import closing
        with closing(self._connect(profile)) as c:
            changed = {row[0] for row in c.execute('SELECT DISTINCT session_id FROM messages WHERE id>?', (message_id,))}
        if changed & set(session_ids):
            return True
        own = set(self.conversation_roots(profile, session_ids).values())
        for sid in changed:
            try:
                if self.conversation_roots(profile, {sid})[sid] in own:
                    return True
            except ValueError:
                pass    # An unclear lineage elsewhere says nothing about this chat.
        return False

    def assistant_text(self, profile, session_id, message_id):
        """One assistant message as messages() shows it, or None. Never a summary."""
        from contextlib import closing
        with closing(self._connect(profile)) as c:
            c.execute('BEGIN')
            if not c.execute('SELECT 1 FROM sessions WHERE id=?', (session_id,)).fetchone():
                raise KeyError(session_id)
            columns = {row[1] for row in c.execute('PRAGMA table_info(messages)')}
            row = c.execute("SELECT content FROM messages WHERE session_id=? AND id=? AND role='assistant'"
                            + _visible(columns), (session_id, message_id)).fetchone()
            if row is None or message_id in compression_ids(c, session_id, columns):
                return None
            return row['content']

    def messages(self, profile, session_id, limit=100, offset=0, latest=False, *, snapshot=None, turn_boundary=False):
        from contextlib import closing
        limit, offset = max(1, min(int(limit), 500)), max(0, int(offset))
        run, anchor = (snapshot['run'], snapshot['anchor']) if snapshot else (None, None)
        overlay = run
        has_guidance = bool(snapshot and any(event['name'] == 'steering'
                                            for event in snapshot.get('replay_events', ())))
        has_public_text = bool(snapshot and any(event['name'] in ('delta', 'commentary')
                                               for event in snapshot.get('replay_events', ())))
        synthetic = []
        native_runs = {}
        native_attachments = {}
        answer_id = None
        conservative = False
        with closing(self._connect(profile)) as c:
            # Count, turn-completion proof, and page must share one native view.
            c.execute('BEGIN')
            if not c.execute('SELECT 1 FROM sessions WHERE id=?', (session_id,)).fetchone():
                raise KeyError(session_id)
            columns={row[1] for row in c.execute('PRAGMA table_info(messages)')}
            compressions = compression_ids(c, session_id, columns)
            notices = runtime_notice_ids(c, session_id, columns)
            if snapshot:
                def shown(entry):
                    return dict(entry, anchor=_shown_anchor(c, session_id, columns, entry['run'], entry['anchor'],
                                                            compressions | notices))
                snapshot = dict(shown(snapshot), prior=[shown(entry) for entry in snapshot.get('prior', ())])
                anchor = snapshot['anchor']
            rewrites = _native_rewrites(c, session_id, columns)
            # Copies share the complete public identity, including provenance.
            compressions.update(new for old, new in rewrites.items() if old in compressions)
            notices.update(new for old, new in rewrites.items() if old in notices)
            processes = compressions | notices
            reminders = reminder_projections(c, session_id, columns, snapshot, compressions, processes, rewrites)
            file_turns = [entry for entry in ([*snapshot.get('prior', ()), snapshot] if snapshot else ())
                          if entry['run'] and '_sent' in entry['run'] and entry['anchor']
                          and entry['anchor']['canonical_session_id'] == session_id]
            typed = typed_messages(c, session_id, columns,
                                   [*file_turns, *(snapshot.get('inherited', ()) if snapshot else ())])
            process_keep = (' OR id IN (' + ','.join(str(value) for value in sorted(processes)) + ')'
                                if processes else '')
            visibility = _visible(columns)
            steps = _repeated_steps(c, session_id, columns, processes, rewrites)
            hidden = {old for old in rewrites if steps.get(old) != old} | {old for old, keep in steps.items() if old != keep}
            if hidden:
                visibility += ' AND id NOT IN (' + ','.join(str(int(value)) for value in sorted(hidden)) + ')'
            rewritten_turn = _rewritten_turn_ids(c, session_id, anchor, run, rewrites, processes, reminders)
            anchor = _relocated_anchor(anchor, rewrites)
            # Recover prior accepted input/output only within its admission ID
            # interval. Equal text in other turns is never evidence of persistence.
            prior = snapshot.get('prior', []) if snapshot else []
            for index, entry in enumerate(prior):
                old, start = entry['run'], _relocated_anchor(entry['anchor'], rewrites)
                if start is None and c.execute('SELECT 1 FROM messages WHERE session_id=?'+visibility+' LIMIT 1', (session_id,)).fetchone():
                    # Legacy attribution is unknown: existing native history is
                    # authoritative, just as for the latest unanchored run.
                    continue
                end = _relocated_anchor((prior[index + 1] if index + 1 < len(prior) else snapshot)['anchor'], rewrites)
                boundary = start['message_id'] if start else 0
                matched = complete = False
                if (start and end and start['canonical_session_id'] == session_id
                        and end['canonical_session_id'] == session_id):
                    query = ('SELECT id,role,content,tool_calls,timestamp FROM messages WHERE session_id=? AND id>? AND id<=?'
                             + visibility + ' ORDER BY id')
                    args = (session_id, boundary, end['message_id'])
                    first = _first_turn_row(iter(c.execute(query, args)), processes, old)
                    matched = matches_user(first, old, reminders)
                    complete = matched and isinstance(old['output'], str) and _completed_turn(iter(c.execute(query, args)), old, processes=processes, reminders=reminders)
                if matched:
                    native_runs[first['id']] = old
                if matched and old.get('attachment_ids'):
                    native_attachments[first['id']] = (old['id'], list(old['attachment_ids']))
                if entry.get('replay_events'):
                    # Prove ownership in the original/archived generation before
                    # following copies. A relocated interval can cross an external
                    # turn whose user boundary was not reinserted by compaction.
                    rewritten_prior = _rewritten_turn_ids(c, session_id, entry['anchor'], old, rewrites, processes, reminders)
                    if rewritten_prior is not None:
                        owned = rewritten_prior[0] | {steps[value] for value in rewritten_prior[0] if value in steps}
                        visibility += ' AND id NOT IN (' + ','.join(str(value) for value in sorted(owned)) + ')'
                    elif matched and not rewrites:
                        following = next((row['id'] for row in c.execute(query, args)
                                          if row['id'] > first['id'] and _ordinary_user(row, processes)), None)
                        visibility += ' AND (id<' + str(int(first['id']))
                        visibility += ' OR id>=' + str(int(following)) if following is not None else ' OR id>' + str(int(end['message_id']))
                        visibility += process_keep + ')'
                    synthetic.extend((first['id'] if matched else boundary, index, item)
                                     for item in _journal_turn(old, entry['replay_events']))
                    continue
                for role, content, present in [('user', old['input'], matched), ('assistant', old['output'], complete)]:
                    if present or content is None:
                        continue
                    position = end['message_id'] if role == 'assistant' and matched and end else boundary
                    item = {'id': 'journal:' + old['id'] + ':' + role, 'role': role,
                            'content': content, 'tool_calls': None,
                            'timestamp': old['created_at'] if role == 'user' else old.get('updated_at'),
                            'run_id': old['id'], 'run_status': old['status'], 'source': 'journal',
                            'reconciliation': 'unverified', 'run_error': old['error']}
                    if role == 'user':
                        item.update(_run_facts(old))
                    if role == 'user' and old.get('attachment_ids'):
                        item['attachment_ids'] = list(old['attachment_ids'])
                    synthetic.append((position, index, item))
            if anchor:
                history_position = None
                if (run['status'] == 'completed' and isinstance(run['output'], str)
                        and anchor['canonical_session_id'] == session_id):
                    call_field = ',tool_call_id' if 'tool_call_id' in columns else ''
                    query = ('SELECT id,role,content,tool_calls,timestamp' + call_field
                             + ' FROM messages WHERE session_id=? AND id>?'
                             + visibility + ' ORDER BY id')
                    args = (session_id, anchor['message_id'])
                    first = _first_turn_row(iter(c.execute(query, args)), processes, run)
                    complete = (not has_guidance and not has_public_text
                                and matches_user(first, run, reminders)
                                and _completed_turn(iter(c.execute(query, args)), run,
                                                    snapshot.get('tool_events', ()), processes, reminders))
                    if complete:
                        answer_id = complete
                        native_runs[first['id']] = run
                        if run.get('attachment_ids'):
                            native_attachments[first['id']] = (run['id'], list(run['attachment_ids']))
                        overlay = None
                if overlay and rewritten_turn is not None:
                    owned, conservative = rewritten_turn
                    later = c.execute("SELECT id,role,content FROM messages WHERE session_id=? AND role='user' AND id>?"
                                      + visibility + ' ORDER BY id', (session_id, max(owned)))
                    if _first_turn_row(iter(later), processes) is not None:
                        history_position = min(owned)
                    owned = owned | {steps[value] for value in owned if value in steps}
                    visibility += ' AND id NOT IN (' + ','.join(str(value) for value in sorted(owned)) + ')'
                elif overlay:
                    # Only the first anchored turn belongs to the overlay. A
                    # later external user starts a distinct native turn.
                    tail = c.execute('SELECT id,role,content,timestamp FROM messages WHERE session_id=? AND id>?'
                                     + visibility + ' ORDER BY id', (session_id, anchor['message_id']))
                    first = _first_turn_row(iter(tail), processes, run)
                    matched = (matches_user(first, run, reminders)
                               and anchor['canonical_session_id'] == session_id)
                    if matched:
                        native_runs[first['id']] = run
                        if run.get('attachment_ids'):
                            native_attachments[first['id']] = (run['id'], list(run['attachment_ids']))
                        next_user = next((row['id'] for row in tail if _ordinary_user(row, processes)), None)
                        visibility += ' AND (id<' + str(int(first['id']))
                        visibility += (' OR id>=' + str(int(next_user))) if next_user is not None else ''
                        visibility += process_keep + ')'
                        conservative = next_user is not None
                        if next_user is not None:
                            history_position = first['id']
                    elif first is not None:
                        conservative = True
                if (overlay and history_position is not None and run['status'] == 'completed'
                        and isinstance(run['output'], str) and (snapshot.get('tool_events') or has_guidance or has_public_text)):
                    # A completed old web turn must remain before later CLI/WA
                    # turns. Reuse exactly the proved native ownership boundary;
                    # do not search for matching text or attach tools at the end.
                    synthetic.extend((history_position, len(prior), item)
                                     for item in _journal_turn(run, snapshot['replay_events']))
                    answer_id = 'journal:' + run['id'] + ':assistant'
                    overlay = None
            total = c.execute('SELECT count(*) FROM messages WHERE session_id=?'+visibility, (session_id,)).fetchone()[0]
            if not anchor and total:
                overlay = None
            total += len(synthetic)
            if latest:
                offset = max(0, total - limit)
            requested_offset, boundary_reason = offset, None
            if turn_boundary and not synthetic and offset < total:
                # Walk only public boundary data, not complete tool transcripts.
                candidates = c.execute('SELECT ' + _TURN_METADATA
                                       + ' FROM messages WHERE session_id=?'
                                       + visibility + ' ORDER BY id DESC LIMIT ? OFFSET ?',
                                       (session_id, min(offset + 1, TURN_PAGE_MAX_ROWS + 1), total - offset - 1))
                offset, boundary_reason = _turn_page_start(candidates, offset, min(limit, total - offset), processes)
                limit += requested_offset - offset
            fields = ['id', 'role', 'content', 'tool_calls', 'timestamp']
            fields += [name for name in ('tool_name', 'tool_call_id', 'effect_disposition', 'codex_message_items') if name in columns]
            selected = None
            if synthetic:
                selected, offset, boundary_reason = _composed_page(
                    c, session_id, visibility, synthetic, offset, limit, total, turn_boundary, processes)
                ids = [value for value in selected if isinstance(value, int)]
                # A contiguous composed range also contains a contiguous native
                # range under the same visibility predicate; no huge IN clause.
                rows = (c.execute('SELECT '+','.join(fields)+' FROM messages WHERE session_id=?'
                                  + visibility + ' AND id>=? AND id<=? ORDER BY id',
                                  (session_id, ids[0], ids[-1])).fetchall() if ids else [])
            else:
                rows = c.execute('SELECT '+','.join(fields)+' FROM messages WHERE session_id=?'+visibility+' ORDER BY id LIMIT ? OFFSET ?', (session_id, limit, offset)).fetchall()
            names = {}
            summaries = {}
            if rows and any(row['role'] == 'tool' for row in rows):
                # A latest page may start after its assistant's parallel calls.
                previous = c.execute("SELECT tool_calls FROM messages WHERE session_id=? AND role='assistant' AND id<? AND tool_calls IS NOT NULL"+visibility+' ORDER BY id', (session_id, rows[0]['id']))
                for row in previous:
                    _remember_tool_names(names, _tool_calls(row['tool_calls']), summaries)
            # A shortened result does not say how the step ended, but its full copy does.
            # If the effect of any copy is uncertain, no other copy outweighs that.
            outcomes = {}
            if steps and 'effect_disposition' in columns:
                outcomes = {steps[row['id']]: 'unknown' for row in c.execute(
                    "SELECT id FROM messages WHERE session_id=? AND role='tool' AND effect_disposition='unknown'",
                    (session_id,)) if row['id'] in steps}
            short = {row['id'] for row in rows if row['role'] == 'tool' and row['id'] in steps
                     and row['id'] not in outcomes and _tool_status(row['content']) == 'unknown'}
            for old, keep in steps.items() if short else ():
                if keep in short and old != keep and outcomes.get(keep, 'unknown') == 'unknown':
                    outcomes[keep] = _tool_status(c.execute('SELECT content FROM messages WHERE id=?', (old,)).fetchone()['content'])
            items = []
            for row in rows:
                item = dict(row)
                if item['id'] in native_runs:
                    item.update(_run_facts(native_runs[item['id']]), run_id=native_runs[item['id']]['id'])
                if item['id'] in native_attachments:
                    run_id, attachment_ids = native_attachments[item['id']]
                    item['run_id'] = run_id
                    item['attachment_ids'] = attachment_ids
                if item['id'] in typed:
                    item['content'], turn = typed[item['id']]
                    if turn and turn['anchor']['canonical_session_id'] != session_id:
                        # A copy from an earlier session. Its files stay with that session.
                        item.update(attachment_ids=list(turn['run']['attachment_ids']), session_id=turn['run']['session_id'])
                if item['id'] in reminders:
                    item.update({key: value for key, value in reminders[item['id']].items() if key != 'run_id'})
                compression = item['id'] in compressions
                sidecar = item.pop('codex_message_items', None)
                if item['role'] == 'assistant' and sidecar:
                    from .public_commentary import project_public_commentary
                    commentary = project_public_commentary(item['id'], sidecar)
                    if commentary:
                        item['public_commentary'] = commentary
                if item['tool_calls']:
                    item['tool_calls'] = _tool_calls(item['tool_calls'])
                if item['role'] == 'assistant':
                    _remember_tool_names(names, item['tool_calls'] or [], summaries)
                if item['role'] == 'tool':
                    item['name'] = item.get('tool_name') or names.get(item.get('tool_call_id')) or 'tool'
                    item['summary'] = summaries.get(item.get('tool_call_id')) or tool_summary(item['name'])
                    item['status'] = ('unknown' if item.get('effect_disposition') == 'unknown'
                                      else outcomes.get(item['id']) or _tool_status(item['content']))
                elif item['role'] == 'user':
                    status = _delegation_status(item['content'])
                    if status is not None:
                        item.update(role='tool', name='delegate_task', kind='delegation', status=status)
                if compression:
                    item.update(role='tool', kind='context_compression',
                                name='Context compression', status='completed')
                if item['id'] in notices:
                    item.update(role='tool', kind='runtime_notice',
                                name='Tool limit reached', status='completed')
                items.append(item)
            if selected is not None:
                by_id = {item['id']: item for item in items}
                items = [by_id[value] if isinstance(value, int) else value for value in selected]
        raw_count = len(items)
        expanded = []
        for item in items:
            if item.get('source') == 'journal' and item.get('role') == 'user' and item.get('kind') != 'guidance':
                children = [child for projection in reminders.values() if projection['run_id'] == item.get('run_id')
                            for child in projection['runtime_reminders']]
                if children:
                    item['runtime_reminders'] = children
            expanded.extend(item.pop('_guidance_before', []))
            expanded.append(item)
        page = {'items': expanded, 'total': total, 'offset': offset}
        if len(expanded) != raw_count:
            page['count'] = raw_count
        if turn_boundary:
            page.update(count=raw_count, turn_boundary={
                'requested_offset': requested_offset, 'expanded': offset < requested_offset,
                'complete': boundary_reason is None, 'truncated': boundary_reason is not None,
                'reason': boundary_reason, 'max_rows': TURN_PAGE_MAX_ROWS,
                'max_extra_bytes': TURN_PAGE_MAX_EXTRA_BYTES,
            })
        if overlay:
            children = [child for projection in reminders.values() if projection['run_id'] == overlay['id']
                        for child in projection['runtime_reminders']]
            if children:
                overlay = dict(overlay, runtime_reminders=children)
        if snapshot is not None:
            # The text about files is for matching only. It names a private path.
            overlay, run = ({key: value for key, value in entry.items() if key != '_sent'} if entry else entry
                            for entry in (overlay, run))
            mode = 'overlay' if overlay else ('legacy-unanchored' if run and not anchor else 'history')
            page.update(run=overlay, last_run=overlay or run, snapshot={'mode': mode, 'anchored': anchor is not None})
            # Named only when this page holds the proven answer. Equal text is not proof.
            page['answered_run_id'] = (run['id'] if answer_id is not None
                                       and any(item['id'] == answer_id for item in items) else None)
            if conservative or synthetic:
                page['snapshot']['reconciliation'] = 'conservative-union'
        return page
