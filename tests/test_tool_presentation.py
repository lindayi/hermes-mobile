import json
import sqlite3
import pytest


JOINED = 'cd ~/app && git status; echo "token=$TOKEN" | tee out.txt'


@pytest.mark.parametrize('name,args,expected', [
    ('terminal', {'command': JOINED}, 'terminal: ' + JOINED),
    ('terminal', {'command': "python3 - <<'EOF'\nprint(1)\n\nEOF"}, "terminal: python3 - <<'EOF' print(1) EOF"),
    ('functions.terminal', {'command': 'caf\u00e9 --unknown'}, 'functions.terminal: caf\u00e9 --unknown'),
    ('execute_code', {'code': 'import os\nprint(os.getcwd())'}, 'execute_code: import os print(os.getcwd())'),
    ('read_file', {'path': '.env'}, 'read_file: .env'),
    ('read_file', {'path': 'docs/guide.md', 'offset': 20, 'limit': 5}, 'read_file: docs/guide.md \u00b7 offset 20 \u00b7 limit 5'),
    ('write_file', {'path': 'src/app.py', 'content': 'BODY'}, 'write_file: src/app.py'),
    ('search_files', {'pattern': 'render', 'path': 'src'}, 'search_files: render \u00b7 src'),
    ('web_extract', {'urls': ['https://example.com/a?b=c', 'https://example.com/d']}, 'web_extract: https://example.com/a?b=c'),
    ('vision_analyze', {'image_url': '/tmp/a.png', 'question': 'What differs?'}, 'vision_analyze: What differs?'),
    ('browser_type', {'ref': '@e5', 'text': 'BODY'}, 'browser_type: @e5'),
    ('process_manage', {'action': 'poll', 'session_id': 'proc_1', 'data': 'BODY'}, 'process_manage: poll \u00b7 proc_1'),
    ('delegate_task', {'tasks': [{'goal': 'Inspect UI'}, {'goal': 'Run tests'}]}, 'delegate_task: Inspect UI \u00b7 Run tests'),
    ('tool_call', {'calls': [{'name': 'session_search', 'arguments': {'query': 'wedding'}}]}, 'tool_call: session_search: wedding'),
    ('multi_tool_use.parallel', {'tool_uses': [{'recipient_name': 'functions.terminal', 'parameters': {'command': 'ls | wc -l'}}]}, 'multi_tool_use.parallel: functions.terminal: ls | wc -l'),
    ('browser_console', {'expression': 'document.title'}, 'browser_console: document.title'),
    ('terminal', {'command': '  '}, 'terminal'), ('terminal', {'command': 7}, 'terminal'), ('unknown_tool', {'other': 'x'}, 'unknown_tool'),
    ('read_file', '{bad', 'read_file'), ('terminal', None, 'terminal'), ('bad name\nX', {}, 'tool'), (None, {}, 'tool'),
])
def test_a_saved_step_is_one_line(name, args, expected):
    from backend.tool_presentation import tool_summary
    assert tool_summary(name, args) == expected
    assert tool_summary(name, args if args is None or isinstance(args, str) else json.dumps(args)) == expected


@pytest.mark.parametrize('name,preview,expected', [
    ('terminal', 'echo "token=$TOKEN" + 2 commands', 'terminal: echo "token=$TOKEN" + 2 commands'),
    ('read_file', 'guide.md L20-24', 'read_file: guide.md L20-24'), ('patch', 'a\n b', 'patch: a b'), ('terminal', '', 'terminal'), ('terminal', None, 'terminal'),
])
def test_a_live_step_is_the_short_form_from_hermes(name, preview, expected):
    from backend.tool_presentation import normalize_tool_event
    data = normalize_tool_event({'event': 'tool.started', 'tool': name, 'preview': preview, 'args': {'command': 'RAW'}})
    assert data['summary'] == expected and 'RAW' not in str(data)


def test_a_long_step_in_a_wrapper_leaves_room_for_the_others():
    from backend.tool_presentation import tool_summary
    calls = [{'name': 'terminal', 'arguments': {'command': 'echo word ' * 90}}, {'name': 'web_search', 'arguments': {'query': 'weather'}},
             {'name': 'read_file', 'arguments': {'path': 'docs/' + 'a' * 300}}, {'name': 'patch', 'arguments': {'path': 'last.css'}}]
    line = tool_summary('tool_call', {'calls': calls})
    assert len(line) <= 360 and 'web_search: weather' in line and line.endswith('patch: last.css')


def test_long_lines_are_cut_not_dropped():
    from backend.tool_presentation import tool_summary
    line = tool_summary('terminal', json.dumps({'command': 'echo word\n' * 4000}))
    assert len(line) == 360 and line.startswith('terminal: echo word echo word') and line.endswith('\u2026')

from backend.native_catalog import NativeCatalog


@pytest.mark.asyncio
async def test_live_events_only_journal_safe_preview_and_lifecycle_metadata(tmp_path):
    from test_orchestration import runtime_at, USER, BODY, until
    o, j, g = runtime_at(tmp_path)
    try:
        run = await o.submit(USER, BODY)
        await g.started.wait()
        await g.queue.put({'event': 'tool.started', 'tool': 'read_file', 'preview': 'docs/guide.md', 'tool_call_id': 'c', 'run_id': 'upstream', 'args': {'secret': 'PRIVATE'}, 'result': 'PRIVATE'})
        await g.queue.put({'event': 'tool.completed', 'tool': 'read_file', 'tool_call_id': 'c', 'status': 'failed', 'is_error': True, 'duration': 1, 'result': 'PRIVATE'})
        await g.queue.put({'event': 'run.completed', 'run_id': 'upstream', 'output': 'done'})
        await until(lambda: o.get(USER, run['id'])['status'] == 'completed')
        events = [e['data'] for e in j.events('owner', run['id']) if e['name'] == 'tool']
        assert events[0].get('summary') == 'read_file: docs/guide.md'
        assert 'PRIVATE' not in str(events)
        assert 'preview' not in events[0]
        assert events[1]['event'] == 'tool.completed'
        assert events[1]['tool_call_id'] == 'c'
        assert events[1]['is_error'] is True
        assert events[1]['status'] == 'failed'
        assert 'summary' not in events[1]  # UI retains the started summary.
    finally:
        await o.close()


def test_saved_summaries_match_call_ids_across_pages_without_writing(tmp_path):
    db = tmp_path / 'state.db'
    calls = [{'id': 'a', 'function': {'name': 'read_file', 'arguments': json.dumps({'path': 'docs/guide.md'})}},
             {'id': 'b', 'function': {'name': 'web_search', 'arguments': '{"query":"weather Toronto"}'}}]
    with sqlite3.connect(db) as c:
        c.executescript('CREATE TABLE sessions(id TEXT); CREATE TABLE messages(id INTEGER, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, timestamp REAL, tool_call_id TEXT, reasoning_content TEXT, api_content TEXT);')
        c.execute("INSERT INTO sessions VALUES ('s')")
        c.execute('INSERT INTO messages VALUES (1,?,?,?,?,?,?,?,?)', ('s', 'assistant', 'Checking sources', json.dumps(calls), 1, None, 'PRIVATE', 'PRIVATE'))
        c.execute('INSERT INTO messages VALUES (2,?,?,?,?,?,?,?,?)', ('s', 'tool', 'raw result', None, 2, 'b', None, None))
        c.execute('INSERT INTO messages VALUES (3,?,?,?,?,?,?,?,?)', ('s', 'tool', 'raw result', None, 3, 'a', None, None))
    before = db.read_bytes()
    catalog = NativeCatalog({'default': tmp_path})
    items = catalog.messages('default', 's')['items']
    assert items[0]['tool_calls'][0].get('summary') == 'read_file: docs/guide.md'
    assert items[1]['summary'] == 'web_search: weather Toronto'
    assert catalog.messages('default', 's', limit=1, latest=True)['items'][0]['summary'] == 'read_file: docs/guide.md'
    assert 'PRIVATE' not in str(items)
    assert items[2]['content'] == 'raw result'
    assert db.read_bytes() == before


def test_a_saved_call_without_an_id_still_has_its_line(tmp_path):
    calls = [{'function': {'name': 'terminal', 'arguments': '{"command":"git status; ls"}'}}, {'id': 7, 'function': {'name': 'patch', 'arguments': '{"path":"a.css"}'}}]
    with sqlite3.connect(tmp_path / 'state.db') as c:
        c.executescript('CREATE TABLE sessions(id TEXT); CREATE TABLE messages(id INTEGER, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, timestamp REAL, tool_call_id TEXT);')
        c.execute("INSERT INTO sessions VALUES ('s')")
        c.execute('INSERT INTO messages VALUES (1,?,?,?,?,?,?)', ('s', 'assistant', '', json.dumps(calls), 1, None))
    saved = NativeCatalog({'default': tmp_path}).messages('default', 's')['items'][0]['tool_calls']
    assert [call.get('summary') for call in saved] == ['terminal: git status; ls', 'patch: a.css']
