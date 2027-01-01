"""Find the pull request run that already tested the exact content of a main commit.

After a merge, main normally has the same files as the pull request that was just
tested. A push may then skip the test suites. This module is the only rule for
that, and it is applied twice: by the workflow, which then skips the suites, and
again by the server before a release, which never trusts the workflow's answer.

Missing, different or unreadable evidence raises NotTested. It is never a pass.
"""
import json
import os
import re
import subprocess
import sys
import time

REPOSITORY = 'lindayi/hermes-mobile'
REPOSITORY_ID = 1399942965
WORKFLOW = '.github/workflows/ci.yml'
WORKFLOW_ID = 372155405

# Number of jobs for each suite; None is a single job without a shard number.
SUITES = {'js': None, 'python': 3, 'native': 3, 'browser': 4}
SUITE_JOBS = frozenset(name if count is None else f'{name} ({shard})'
                       for name, count in SUITES.items() for shard in range(count or 1))
GATE_JOBS = frozenset({'source-ci', 'integration-tests'})
# A pull request run skips these two: it never reuses a result and never signs.
PULL_REQUEST_SKIPS = frozenset({'reuse', 'attest'})


class NotTested(ValueError):
    """There is no proof that this exact content passed every suite."""


def _require(condition, message):
    if not condition:
        raise NotTested(message)


def _ours(repository):
    return isinstance(repository, dict) and repository.get('id') == REPOSITORY_ID


def _complete(answer, key):
    items = answer[key]
    _require(isinstance(items, list) and answer['total_count'] == len(items), f'Incomplete list of {key}')
    return items


def _find(sha, get):
    commit = get(f'git/commits/{sha}')
    tree = commit['tree']['sha']
    _require(commit['sha'] == sha and re.fullmatch('[0-9a-f]{40}', tree), 'Unreadable main commit')

    pulls = get(f'commits/{sha}/pulls?per_page=100')
    _require(isinstance(pulls, list), 'Unreadable pull requests')
    merged = [pull for pull in pulls if pull['merged_at'] and pull['merge_commit_sha'] == sha
              and pull['base']['ref'] == 'main' and _ours(pull['base']['repo']) and _ours(pull['head']['repo'])]
    _require(len(pulls) == len(merged) == 1, 'The commit is not the merge of exactly one pull request')
    head = merged[0]['head']['sha']

    runs = _complete(get(f'actions/workflows/{WORKFLOW_ID}/runs?head_sha={head}&event=pull_request&per_page=100'),
                     'workflow_runs')
    _require(runs, 'The pull request has no run')
    run = max(runs, key=lambda item: item['id'])
    expected = {'workflow_id': WORKFLOW_ID, 'path': WORKFLOW, 'event': 'pull_request', 'head_sha': head,
                'status': 'completed', 'conclusion': 'success'}
    _require(all(run[key] == value for key, value in expected.items())
             and _ours(run['repository']) and _ours(run['head_repository']),
             'The newest run of the pull request is not a trusted success')

    jobs = _complete(get(f"actions/runs/{run['id']}/jobs?per_page=100"), 'jobs')
    results = {job['name']: job['conclusion'] for job in jobs}
    _require(len(results) == len(jobs) and results == {
        **dict.fromkeys({'build', 'checks', *SUITE_JOBS, *GATE_JOBS}, 'success'),
        **dict.fromkeys(PULL_REQUEST_SKIPS, 'skipped')}, 'The run did not pass every suite')

    # The run tested the pull request merged with main, so it recorded that tree itself.
    artifacts = _complete(get(f"actions/runs/{run['id']}/artifacts?per_page=100"), 'artifacts')
    _require(any(item['name'] == f'tested-tree-{tree}' and item['expired'] is False for item in artifacts),
             'The run tested other content')
    return run['id']


def find_tested_run(sha, get):
    """Return the run ID. ``get`` reads one API path below the repository."""
    try:
        return _find(sha, get)
    except NotTested:
        raise
    except (KeyError, TypeError, AttributeError, IndexError, ValueError) as error:
        raise NotTested('Unreadable evidence from GitHub') from error


def _gh(path, timeout=20):
    answer = subprocess.run(['gh', 'api', '--hostname', 'github.com', f'repos/{REPOSITORY}/{path}'],
                            check=True, capture_output=True, text=True, timeout=timeout)
    return json.loads(answer.stdout)


def _gh_within(seconds):
    """Read from GitHub until the time is used up, so the job always reports an answer."""
    end = time.monotonic() + seconds

    def get(path):
        left = end - time.monotonic()
        _require(left > 0, 'GitHub answers too slowly')
        return _gh(path, timeout=min(20, left))
    return get


def main(*, get=None, sleep=time.sleep, attempts=3):
    """Workflow step: name the tested run, or nothing so that every suite runs."""
    get = get or _gh_within(90)
    found = ''
    for attempt in range(attempts):
        try:
            found = find_tested_run(os.environ['GITHUB_SHA'], get)
            print(f'Run {found} already tested this content')
            break
        except Exception as error:  # Any doubt at all means: run the suites.
            print(f'No reuse: {error}', file=sys.stderr)
            if attempt + 1 < attempts:
                sleep(5)  # GitHub can link a new merge commit a little later.
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        output.write(f'tested_run={found}\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
