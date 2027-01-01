"""Coverage partition must fail closed, never silently omit tests."""
import json
from pathlib import Path

import pytest


def fixture(tmp_path):
    (tmp_path / '.github').mkdir()
    (tmp_path / 'tests/browser').mkdir(parents=True)
    for name in ('alpha', 'beta', 'native', 'private', 'new'):
        (tmp_path / f'tests/test_{name}.py').write_text('')
    for name in ('a', 'b', 'c', 'd'):
        (tmp_path / f'tests/browser/{name}.spec.mjs').write_text('')
        (tmp_path / f'tests/browser/{name}.test.mjs').write_text('')
    manifest = tmp_path / '.github/host-tests.json'
    manifest.write_text(json.dumps({'tests/test_native.py': 'Requires installed patched native runtime',
                                    'tests/test_private.py': 'Requires a private host operator'}))
    (tmp_path / '.github/native-tests.json').write_text(
        json.dumps({'tests/test_native.py': 'Reproduces the pinned public Hermes native runtime.'}))
    return manifest


def test_python_partition_is_complete_disjoint_and_new_files_are_hosted(tmp_path):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    hosted = set(select_tests(tmp_path, 'python'))
    host = set(select_tests(tmp_path, 'host'))
    native = set(select_tests(tmp_path, 'native'))
    assert not hosted & (host | native)
    assert hosted | host | native == {f'tests/test_{name}.py' for name in ('alpha','beta','native','private','new')}
    assert 'tests/test_new.py' in hosted
    # Deploy-time host gate runs only what hosted CI cannot (no duplicate native run).
    assert host == {'tests/test_private.py'}
    assert native == {'tests/test_native.py'}


def test_native_manifest_must_be_a_reasoned_subset_of_host(tmp_path):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    native = tmp_path / '.github/native-tests.json'
    native.write_text(json.dumps({
        'tests/test_alpha.py': 'Not listed as requiring the installed runtime.'
    }))
    with pytest.raises(ValueError, match='native'):
        select_tests(tmp_path, 'python')


@pytest.mark.parametrize('value', [
    {'tests/test_missing.py': 'stale'},
    {'tests/test_native.py': ''},
    {'tests/browser/a.spec.mjs': 'wrong suite'},
    ['tests/test_native.py'],
])
def test_invalid_native_manifest_fails_closed_for_every_suite(tmp_path, value):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    (tmp_path / '.github/native-tests.json').write_text(json.dumps(value))
    with pytest.raises(ValueError):
        select_tests(tmp_path, 'browser')


def test_duplicate_native_manifest_key_is_rejected(tmp_path):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    (tmp_path / '.github/native-tests.json').write_text(
        '{"tests/test_native.py":"one", "tests/test_native.py":"two"}')
    with pytest.raises(ValueError):
        select_tests(tmp_path, 'native')


def test_symlink_native_manifest_is_not_accepted(tmp_path):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    native = tmp_path / '.github/native-tests.json'
    native.unlink()
    native.symlink_to(tmp_path / '.github/host-tests.json')
    with pytest.raises(ValueError, match='symlink'):
        select_tests(tmp_path, 'native')


def test_empty_native_shard_fails(tmp_path):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    with pytest.raises(ValueError, match='Empty'):
        select_tests(tmp_path, 'native', shard=1, shards=2)


def test_repository_native_selection_is_exact_proven_host_subset():
    from deploy.ci_selection import select_tests
    source = Path(__file__).resolve().parents[1]
    native = set(select_tests(source, 'native'))
    host = set(select_tests(source, 'host'))
    private = {
        'tests/test_notice_recovery_operation.py',
        'tests/test_notification_release_operator.py',
        'tests/test_push_policy_rollback.py',
        'tests/test_session_release_callers.py',
    }
    assert len(native) == 18
    assert not native & host
    assert host == private


@pytest.mark.parametrize('durations', [None, {'tests/test_alpha.py': 90, 'tests/browser/a.test.mjs': 5,
                                                'tests/test_removed.py': 400}])
@pytest.mark.parametrize('suite', ['python', 'browser', 'js'])
def test_shards_are_exact_disjoint_union(tmp_path, suite, durations):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    if durations is not None:
        (tmp_path / '.github/test-durations.json').write_text(json.dumps(durations))
    whole = set(select_tests(tmp_path, suite))
    shards = [set(select_tests(tmp_path, suite, shard=i, shards=2)) for i in range(2)]
    assert shards[0] | shards[1] == whole
    assert not shards[0] & shards[1]


@pytest.mark.parametrize('shard,shards', [(-1,2),(2,2),(0,0),(True,2),(0,False),(0,17)])
def test_bad_shards_fail(tmp_path, shard, shards):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    with pytest.raises(ValueError):
        select_tests(tmp_path, 'python', shard=shard, shards=shards)


@pytest.mark.parametrize('value', [
    {'tests/test_missing.py':'stale'}, {'../test_escape.py':'escape'},
    {'tests/test_native.py':''}, ['tests/test_native.py'],
    {'tests/browser/a.spec.mjs':'wrong suite'},
])
def test_bad_manifest_fails_even_for_browser(tmp_path, value):
    from deploy.ci_selection import select_tests
    manifest = fixture(tmp_path)
    manifest.write_text(json.dumps(value))
    with pytest.raises(ValueError):
        select_tests(tmp_path, 'browser')


def test_symlink_test_is_not_accepted(tmp_path):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    target = tmp_path / 'outside.py'
    target.write_text('')
    (tmp_path / 'tests/test_link.py').symlink_to(target)
    with pytest.raises(ValueError):
        select_tests(tmp_path, 'python')


def test_empty_or_unknown_selection_fails(tmp_path):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    with pytest.raises(ValueError):
        select_tests(tmp_path, 'all')
    with pytest.raises(ValueError):
        select_tests(tmp_path, 'python', shard=15, shards=16)


def test_duplicate_manifest_key_is_rejected(tmp_path):
    from deploy.ci_selection import select_tests
    manifest = fixture(tmp_path)
    manifest.write_text('{"tests/test_native.py":"a", "tests/test_native.py":"b"}')
    with pytest.raises(ValueError):
        select_tests(tmp_path, 'python')


def test_a_slow_file_gets_a_shard_of_its_own(tmp_path):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    (tmp_path / '.github/test-durations.json').write_text(json.dumps({
        'tests/browser/a.spec.mjs': 90, 'tests/browser/b.spec.mjs': 30,
        'tests/browser/c.spec.mjs': 30, 'tests/browser/d.spec.mjs': 29}))
    assert [select_tests(tmp_path, 'browser', shard=i, shards=2) for i in range(2)] == [
        ['tests/browser/a.spec.mjs'], [f'tests/browser/{name}.spec.mjs' for name in 'bcd']]


@pytest.mark.parametrize('value', [[], {'tests/test_alpha.py': '9'}, {'tests/test_alpha.py': -1},
                                   {'tests/test_alpha.py': True}, {'tests/test_alpha.py': float('nan')}])
def test_invalid_durations_fail_instead_of_changing_the_split(tmp_path, value):
    from deploy.ci_selection import select_tests
    fixture(tmp_path)
    (tmp_path / '.github/test-durations.json').write_text(json.dumps(value))
    with pytest.raises(ValueError, match='durations'):
        select_tests(tmp_path, 'python', shards=2)


@pytest.mark.parametrize('suite,shards', [('python', 3), ('native', 3), ('browser', 4)])
def test_repository_shards_are_balanced(suite, shards):
    """A much heavier shard sets the waiting time of every pull request."""
    from deploy.ci_selection import select_tests
    source = Path(__file__).resolve().parents[1]
    recorded = json.loads((source / '.github/test-durations.json').read_text())
    totals = [sum(recorded.get(name, 0) for name in select_tests(source, suite, shard=i, shards=shards))
              for i in range(shards)]
    assert max(totals) <= 1.6 * sum(totals) / shards, totals
