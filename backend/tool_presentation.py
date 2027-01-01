"""One line for each tool step, the same for every account. It never changes what runs."""
import json
import re

# The arguments that say what a step did. Bodies, such as file content or typed text, are not here.
_MAIN = {'terminal': ('command',), 'execute_code': ('code',), 'browser_exec': ('code',), 'browser_console': ('expression',),
         'search_files': ('pattern', 'path'), 'web_extract': ('urls',), 'vision_analyze': ('question',),
         'skill_view': ('name', 'file_path'), 'skill_manage': ('action', 'name', 'file_path'),
         'browser_click': ('ref',), 'browser_type': ('ref',), 'browser_press': ('key',), 'browser_scroll': ('direction',),
         'process': ('action', 'session_id'), 'process_manage': ('action', 'session_id'),
         'delegate_task': ('action', 'goal')}
_OTHER = ('path', 'query', 'url', 'name', 'action')
_LISTS = {'tool_call': 'calls', 'multi_tool_use': 'tool_uses', 'multi_tool_use.parallel': 'tool_uses'}


def _line(text, limit=360):
    text = ' '.join(text.split()) if isinstance(text, str) else ''
    return text if len(text) <= limit else text[:limit - 1] + '\u2026'


def _details(name, args, depth):
    children = args.get(_LISTS.get(name, ''))
    if isinstance(children, list) and depth < 3:
        for child in children[:4]:
            call = child.get('function') if isinstance(child, dict) and isinstance(child.get('function'), dict) else child
            if isinstance(call, dict):
                # A long step must leave room for the ones after it.
                yield _line(tool_summary(call.get('name') or call.get('recipient_name'),
                                         call.get('arguments', call.get('parameters', call.get('args'))), depth=depth + 1), 320 // len(children[:4]))
    if name == 'delegate_task' and isinstance(args.get('tasks'), list):
        for task in args['tasks'][:4]:
            yield _line(task.get('goal'), 96) if isinstance(task, dict) else ''
    for key in _MAIN.get(name) or next(((key,) for key in _OTHER if args.get(key)), ()):
        value = args.get(key)
        yield _line(value[0] if isinstance(value, list) and value else value)
    if name == 'read_file':
        yield from (f'{key} {args[key]}' for key in ('offset', 'limit') if type(args.get(key)) is int)


def tool_summary(name, arguments=None, *, preview=None, depth=0):
    """"tool: what it did". Hermes writes the preview of a live step; a saved step has its arguments."""
    name = name if isinstance(name, str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_.:-]{0,63}', name) else 'tool'
    try:
        args = json.loads(arguments) if isinstance(arguments, str) else arguments
    except (ValueError, RecursionError):
        args = None
    detail = _line(preview) or ' \u00b7 '.join(filter(None, _details(name.removeprefix('functions.'), args, depth) if isinstance(args, dict) else ()))
    return _line(f'{name}: {detail}' if detail else name)


def normalize_tool_event(event):
    """Lifecycle facts and one line. Arguments and results are not stored in the run history."""
    allowed = ('event', 'tool', 'name', 'tool_name', 'run_id', 'id', 'call_id',
               'tool_call_id', 'status', 'is_error', 'error', 'duration')
    result = {key: event[key] for key in allowed if key in event}
    if event.get('event') == 'tool.started':
        name = event.get('tool') or event.get('name') or event.get('tool_name')
        result['summary'] = tool_summary(name, preview=event.get('preview'))
    return result
