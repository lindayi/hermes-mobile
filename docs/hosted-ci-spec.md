# Hosted test offloading acceptance

## Goal and boundaries

Move reproducible work away from the resource-constrained production host onto
credential-free, disposable GitHub-hosted Ubuntu runners. Preserve all test
coverage and exact-revision evidence. This change does not enable automatic
production deployment, grant GitHub access to production, or restart services.

The host-only session-release caller is retained approval-bound legacy code for
`hermes-mobile-session-fixes`, not the canonical-main deployment controller. Its
independent staging allowlist is pinned in
`tests/fixtures/legacy-session-stage-scope.json` to `deploy/self_deploy.py` at
`e1894f3f51e8bccf13e8e39b48a2d331a3b12079` (full-file SHA-256 recorded in the
fixture; constants extracted via AST, without importing candidate code). Do not
update that private operator or repin its contract merely to track main. Exact
scope equality and all offline approval/security checks remain mandatory.
Current staging intentionally includes `.github`, covered separately by
`test_ci_workflow.py::test_release_stage_retains_ci_contract_files`; portable
`test_ci_selection.py` checks the current manifest/partition contract.

## Acceptance

1. PR and main workflows run syntax/secret checks, JavaScript tests, generated
   frontend browser tests, portable Python tests and the proven native-runtime
   subset on disposable hosted runners.
2. Every collected Python test belongs to exactly one installed-runtime partition:
   portable hosted tests or the complete host compatibility suite. A separate,
   reason-bearing native manifest selects only the proven portable subset of host
   tests for an additional hosted run; it does not remove any test from the host
   release suite. New test files default to portable hosted coverage. Missing or
   stale entries, duplicate keys, symlinks, invalid subsets and empty shards fail
   before execution. No test outcome is converted to a skip/pass.
3. Hosted jobs install pinned dependencies without production secrets. The native
   job uses the guarded public runtime provisioner only on GitHub-hosted Ubuntu,
   with native Python 3.11 separate from project test Python 3.14. Cache only
   package downloads, not private state. Browser workers are serial per shard;
   independent hosted shards provide parallelism instead of competing on this host.
   JavaScript files run two at a time. Files are assigned to shards by the seconds
   recorded in `.github/test-durations.json`. The record only balances the shards: a
   new file without a record still runs, and counts as an average one.
4. Every shard uses the existing managed test workspace lifecycle, isolated HOME,
   short temp paths, process cleanup and bounded failure evidence. Browser tests
   exercise generated assets built from the checked-out revision. No raw runner
   bypass, blind retries, increased gesture thresholds or assertion removal.
5. The required `source-ci` aggregate fails on failed, cancelled, skipped or missing
   `native` or any other constituent job. The one exception is a push to main whose
   exact content already passed every suite in its pull request (see
   `verified-release-artifacts.md`). An always-evaluated `integration-tests`
   job depends on that aggregate and succeeds only when its result is successful in
   the same workflow run; release evidence pins this additional job in the exact
   complete job set for the exact successful main attempt. The full host-only
   compatibility partition is a guarded exact-main deployment gate before
   activation, not PR-head evidence. Independent agent review remains a separate
   exact-head gate. Existing test coverage and required checks are retained.
6. Failures expose useful bounded synthetic logs/screenshots with short retention;
   never upload native homes, databases, credentials or host operator files.
7. Small managed RED/GREEN tests verify partitioning, shard union/disjointness,
   validation, concurrency, native failure blocking and workflow gate contracts.
   Real GitHub Actions runs prove native provisioning and hosted suites. The native
   reconstruction proves public-source reproducibility, not installed production
   compatibility. Local iteration uses focused regressions; guarded exact-main
   deployment runs the complete residual host partition before activation.
8. Genuine Copilot review, follow-up commits and exact-head gates precede
   protected merge. Reconcile intervening main changes without dropping parallel
   work, then remove only this task's merged branch/worktree and scratch.

## Deployment distinction

A push/merge to main triggers CI, not deployment. No production self-hosted Actions
runner, SSH deployment secret, webhook or automatic restart is added. Existing
release provenance, drain/gating, live checks and rollback protections remain.
Any reuse of hosted evidence by the release path must bind successful trusted
workflow results to the exact source and generated asset bytes; absent verified
evidence must fail closed or use the existing full validation, never skip it.
The hosted native job does not replace installed/private host compatibility or prove
that deployed files, private operators or live services work. The matching
`integration-tests` result is hosted merge evidence only; it does not establish
deployment compatibility.
