"""A push may reuse a pull request run only for the exact content that run tested."""
import copy

import pytest

SHA, HEAD, TREE = 'a' * 40, 'b' * 40, 'c' * 40
REPO = {'id': 1399942965, 'full_name': 'lindayi/hermes-mobile'}
RUNS = f'actions/workflows/372155405/runs?head_sha={HEAD}&event=pull_request&per_page=100'


def run_record(run_id=70, **changes):
    return {'id': run_id, 'workflow_id': 372155405, 'path': '.github/workflows/ci.yml',
            'event': 'pull_request', 'head_sha': HEAD, 'status': 'completed', 'conclusion': 'success',
            'repository': dict(REPO), 'head_repository': dict(REPO), **changes}


def github():
    from deploy.tested_run import GATE_JOBS, SUITE_JOBS
    names = sorted({'build', 'checks', *SUITE_JOBS, *GATE_JOBS})
    jobs = [{'id': n, 'name': name, 'run_id': 70, 'head_sha': HEAD, 'status': 'completed',
             'conclusion': 'success'} for n, name in enumerate(names, 100)]
    jobs += [{'id': n, 'name': name, 'run_id': 70, 'head_sha': HEAD, 'status': 'completed',
              'conclusion': 'skipped'} for n, name in enumerate(('reuse', 'attest'), 200)]
    return {
        f'git/commits/{SHA}': {'sha': SHA, 'tree': {'sha': TREE}},
        f'commits/{SHA}/pulls?per_page=100': [{
            'number': 9, 'merged_at': '2027-01-01T00:00:00Z', 'merge_commit_sha': SHA,
            'base': {'ref': 'main', 'repo': dict(REPO)}, 'head': {'sha': HEAD, 'repo': dict(REPO)}}],
        RUNS: {'total_count': 1, 'workflow_runs': [run_record()]},
        'actions/runs/70/jobs?per_page=100': {'total_count': len(jobs), 'jobs': jobs},
        'actions/runs/70/artifacts?per_page=100': {'total_count': 2, 'artifacts': [
            {'id': 1, 'name': 'release-70', 'expired': False},
            {'id': 2, 'name': f'tested-tree-{TREE}', 'expired': False}]},
    }


def find(api):
    from deploy.tested_run import find_tested_run
    return find_tested_run(SHA, lambda path: copy.deepcopy(api[path]))


def test_identical_tested_content_is_reused():
    assert find(github()) == 70


def pull(api):
    return api[f'commits/{SHA}/pulls?per_page=100'][0]


def jobs(api):
    return api['actions/runs/70/jobs?per_page=100']


def job(api, name):
    return next(item for item in jobs(api)['jobs'] if item['name'] == name)


def artifacts(api):
    return api['actions/runs/70/artifacts?per_page=100']['artifacts']


def drop_job(api, name):
    jobs(api)['jobs'].remove(job(api, name))
    jobs(api)['total_count'] -= 1


CHANGES = {
    'direct push': lambda api: api[f'commits/{SHA}/pulls?per_page=100'].clear(),
    'two pull requests': lambda api: api[f'commits/{SHA}/pulls?per_page=100'].append(dict(pull(api), number=10)),
    'not merged': lambda api: pull(api).update(merged_at=None),
    'other merge commit': lambda api: pull(api).update(merge_commit_sha='d' * 40),
    'other base': lambda api: pull(api)['base'].update(ref='topic'),
    'fork': lambda api: pull(api)['head'].update(repo={'id': 1, 'full_name': 'fork/hermes-mobile'}),
    'deleted fork': lambda api: pull(api)['head'].update(repo=None),
    'no run': lambda api: api[RUNS].update(total_count=0, workflow_runs=[]),
    'incomplete run list': lambda api: api[RUNS].update(total_count=2),
    'run failed': lambda api: api[RUNS]['workflow_runs'][0].update(conclusion='failure'),
    'run not finished': lambda api: api[RUNS]['workflow_runs'][0].update(status='in_progress', conclusion=None),
    'newer run failed': lambda api: api[RUNS].update(total_count=2, workflow_runs=[
        run_record(), run_record(71, conclusion='failure')]),
    'other workflow': lambda api: api[RUNS]['workflow_runs'][0].update(workflow_id=1),
    'other event': lambda api: api[RUNS]['workflow_runs'][0].update(event='workflow_dispatch'),
    'run from a fork': lambda api: api[RUNS]['workflow_runs'][0].update(head_repository={'id': 1}),
    'suite skipped': lambda api: job(api, 'js').update(conclusion='skipped'),
    'shard failed': lambda api: job(api, 'python (1)').update(conclusion='failure'),
    'shard missing': lambda api: drop_job(api, 'native (2)'),
    'gate missing': lambda api: drop_job(api, 'source-ci'),
    'duplicate job': lambda api: job(api, 'js').update(name='python (0)'),
    'incomplete job list': lambda api: jobs(api).update(total_count=99),
    'content not recorded': lambda api: artifacts(api).pop(),
    'other content': lambda api: artifacts(api)[1].update(name='tested-tree-' + 'd' * 40),
    'record expired': lambda api: artifacts(api)[1].update(expired=True),
    'commit mismatch': lambda api: api[f'git/commits/{SHA}'].update(sha='d' * 40),
    'malformed tree': lambda api: api[f'git/commits/{SHA}'].update(tree={'sha': 'x'}),
}


@pytest.mark.parametrize('change', CHANGES)
def test_anything_else_is_not_reused(change):
    from deploy.tested_run import NotTested
    api = github()
    CHANGES[change](api)
    with pytest.raises(NotTested):
        find(api)


@pytest.mark.parametrize('path', [
    f'git/commits/{SHA}', f'commits/{SHA}/pulls?per_page=100', RUNS,
    'actions/runs/70/jobs?per_page=100', 'actions/runs/70/artifacts?per_page=100'])
@pytest.mark.parametrize('answer', [None, [], {}, 'text'])
def test_unreadable_evidence_is_not_a_pass(path, answer):
    from deploy.tested_run import NotTested
    api = github()
    api[path] = answer
    with pytest.raises(NotTested):
        find(api)


@pytest.mark.parametrize('failure', [OSError('network'), ValueError('json'), RuntimeError('gh')])
def test_the_workflow_step_runs_every_suite_when_github_cannot_answer(tmp_path, monkeypatch, failure):
    from deploy import tested_run
    output = tmp_path / 'output'
    monkeypatch.setenv('GITHUB_OUTPUT', str(output))
    monkeypatch.setenv('GITHUB_SHA', SHA)

    def get(path):
        raise failure
    assert tested_run.main(get=get, sleep=lambda seconds: None) == 0
    assert output.read_text() == 'tested_run=\n'


def test_the_workflow_step_names_the_tested_run_after_a_late_answer(tmp_path, monkeypatch):
    from deploy import tested_run
    output, api, waits = tmp_path / 'output', github(), []
    monkeypatch.setenv('GITHUB_OUTPUT', str(output))
    monkeypatch.setenv('GITHUB_SHA', SHA)

    def get(path):
        # GitHub can link a new merge commit to its pull request a little later.
        if path.startswith('commits/') and not waits:
            return []
        return copy.deepcopy(api[path])
    assert tested_run.main(get=get, sleep=waits.append) == 0
    assert output.read_text() == 'tested_run=70\n' and len(waits) == 1


def test_slow_answers_end_early_enough_to_run_every_suite(tmp_path, monkeypatch):
    """The job must report before its own limit, or the gate blocks main."""
    from pathlib import Path
    import yaml
    from deploy import tested_run
    output, clock, limits = tmp_path / 'output', [0.0], []
    monkeypatch.setenv('GITHUB_OUTPUT', str(output))
    monkeypatch.setenv('GITHUB_SHA', SHA)
    monkeypatch.setattr(tested_run.time, 'monotonic', lambda: clock[0])

    def slow(command, *, timeout, **kwargs):
        limits.append(timeout)
        clock[0] += timeout  # Every call uses all the time that it may use.
        raise tested_run.subprocess.TimeoutExpired(command, timeout)
    monkeypatch.setattr(tested_run.subprocess, 'run', slow)
    assert tested_run.main(sleep=lambda seconds: clock.__setitem__(0, clock[0] + seconds)) == 0
    assert output.read_text() == 'tested_run=\n' and limits

    answers = github()

    def almost_slow(command, *, timeout, **kwargs):
        clock[0] += timeout - .001
        path = command[-1].removeprefix('repos/lindayi/hermes-mobile/')
        answer = {} if path.endswith('artifacts?per_page=100') else answers[path]
        return type('Answer', (), {'stdout': tested_run.json.dumps(answer)})
    monkeypatch.setattr(tested_run.subprocess, 'run', almost_slow)
    start = clock[0]
    assert tested_run.main(sleep=lambda seconds: clock.__setitem__(0, clock[0] + seconds)) == 0
    workflow = yaml.safe_load((Path(__file__).resolve().parents[1] / '.github/workflows/ci.yml').read_text())
    limit = workflow['jobs']['reuse']['timeout-minutes'] * 60
    assert clock[0] - start <= limit / 2, 'leave time for the checkout and the runner'
