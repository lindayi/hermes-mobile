# Private photo attachments

## Scope and baseline

Baseline: `a5dbc52d835d85658567c57330a3b29bfdc6b124`.

Files of any other type are in `file-attachments-spec.md`, which uses the same
storage, quotas and retention. This document covers photos.

This feature adds JPEG, PNG, and WebP photo attachments to new and existing
Sessions. It preserves text-only runs, model selection, clarification controls,
parallel Sessions, and the existing native run admission/idempotency boundary.
It does not add video, arbitrary files, public image URLs, image generation, or
an external storage/conversion provider.

The mobile backend currently accepts only text in `/runs`; the composer has no
file input. The pinned Hermes source is
`NousResearch/hermes-agent@8911e2e0edf750b104edbdc106d63d6cdac88524`.
Its OpenAI-compatible API accepts normalized `image_url`/`input_image` parts,
and its SQLite transcript serializer strips multimodal user image parts. Its
enabled JSON snapshots and provider-error dumps do not provide that protection
by themselves. The mobile bridge must send a validated image as part of the same
`/v1/runs` input and preserve only opaque attachment metadata in history.
Native image copies, public static URLs,
or base64 in app history/journals/events are prohibited.

## Upload and image contract

Each authenticated upload is bound to the current user, profile, and exact
Session. It uses an opaque server-generated attachment ID and a client
idempotency key; retries with the same key and identical bytes return the same
reservation, while changed bytes conflict. At most four unique attachments may
be bound to one run.

The server streams request chunks to private staging and enforces the 10 MiB
input limit before image decoding. Decoding is based on actual image content,
not filename or client MIME. Accept only single-frame JPEG, PNG, and WebP;
reject malformed/truncated images, SVG/active content, excessive pixels, and
HEIC/HEIF on this route. The browser makes a JPEG of a HEIC/HEIF picture if it can
read it, and sends it as a file if it cannot. Normalize
EXIF orientation, strip metadata including location, never upscale, constrain
the long edge to 2048 pixels, and re-encode a legible image no larger than
2 MiB. Decode work is bounded by a fixed pixel ceiling and frame count, with one
image decode at a time per backend process. Input
filenames are neither retained nor returned.

## Private storage, quotas, and retention

Image bytes and staging files live under the configured private state directory,
outside public roots and immutable releases. Files are created without following
symlinks and with owner-only permissions. Authenticated reads require the exact
user/profile/Session binding, use opaque IDs, and return only stored normalized
images with `nosniff`, safe content type, and `no-store`.

The configurable defaults are 512 MiB per user and 2 GiB globally for photos and
files together, counting normalized files, staging data, and in-flight reservations. A reservation is
made under the storage database's writer lock before accepting bytes and covers
the maximum simultaneous staging plus normalized footprint. Upload admission
also requires at least 1 GiB of free space by default. Configured byte quotas must
be positive integers and the free-space reserve a nonnegative integer, all within
the signed-64-bit range; booleans, floats, strings, null and out-of-range values
fail startup before attachment directories or tables are created. An explicit
zero reserve is supported for isolated tests or deliberate operator policy, not
inferred from a malformed value. Concurrent uploads and cleanup use
the same serialized accounting; no non-expired linked image is evicted to make
space. Disk-full, low-space, quota, decode, and interrupted-body failures return
bounded actionable errors and release or expire their reservation safely.
Metadata has a separate atomic per-user and global row admission limit. Every
row counts, including receiving rows, expired tombstones, and linked history.
The defaults derive from the byte quotas at one row per 4 KiB: 131,072 per user
and 524,288 globally. Configure `attachment_user_metadata_rows` and
`attachment_global_metadata_rows` to positive integer limits; omission derives
them from the configured quotas. Owner, profile, and Session identifiers are
limited to 512 UTF-8 bytes each; upload keys are limited to 128 ASCII characters.
The fixed schema, bounded identifiers, opaque IDs, and fixed-size image metadata
bound each admitted row and its indexes. Admission reserves another 4 KiB of
free-space headroom for metadata. These limits are capacity controls, not an
attachment-count limit per Session. Existing over-limit stores reject new keys
but still allow reads, existing-key recovery, release, and authorized cleanup.
Admission never erases linked history or shortens tombstone retention to make room.

An image reader holds a shared lock on its open file descriptor. Release and
expiry remove the image and clear its charged size only after they acquire the
exclusive lock; otherwise they retain the charge and retry cleanup later. Kernel
locks end when a reader process exits, so the same rule works across workers and
after a crash or restart.
Opening and reading use bounded workers. Cancellation drains the actual worker
before closing its returned descriptor. The response owns that descriptor and
closes it exactly once, including failure or cancellation while sending response
headers before body iteration, body failure, client disconnect, and completion.
Decoder cancellation likewise drains the actual decoder before removing staging,
releasing its reservation or lease, or returning its worker slot. The event loop
remains responsive while worker ownership is retained. The single decoder permit
is separate from the four storage/read permits, so decoding cannot exhaust read
workers. Follow-up abort and lease cleanup are shielded from persistent ASGI
cancellation while waiting for a storage permit.

Unlinked uploads expire after 24 hours. Linked photos expire 30 days after
upload, independently of the abandoned-upload TTL. Runs in queued, active, or
unknown states pin their attachments until terminal completion or positive
reconciliation; pins do not waive quotas or free-space checks. Expiry removes
only the private image bytes and retains bounded metadata so history can render
an explicit expired-photo placeholder without deleting message text. Startup
reconciliation and a periodic bounded cleanup reclaim expired staging files and
durable orphans without traversing unrelated state. The first inventory must
finish before admission. Routine scans resume across known files without
re-closing admission; discovering an unaccounted orphan fails admission closed
until the bounded reconciliation pass completes.
Eligible-row cleanup keeps a transactional cursor ordered by creation time and
opaque ID. Each bounded batch advances past locked readers and live upload leases;
the cursor survives restart and wraps after reaching the end. Skipped files and
reservations remain intact and charged. A full blocked batch therefore cannot
starve later eligible rows. Run pins, reader locks, and retention authorization
remain required on every visit.
Dead receiving rows remain charged until their deterministic staging, temporary,
and possible JPEG/PNG/WebP publication files are removed under an exclusive upload
lease and database writer lock. Unlink failure keeps the reservation. This covers
publication before the database commit, including across worker processes.
Each traversal also freezes a visit budget equal to the current metadata row
count. It wraps when that budget is consumed even if newer eligible rows keep
arriving. Thus older rows that become eligible after the cursor passed them
cannot be starved by continuous admission; the remaining visit budget is durable.

## Run, history, and recovery

The composer supports camera and photo-library selection on mobile and file
selection on desktop, individual preview/removal, optional text, and images-only
sends. Images-only sends use the explicit default request “Please describe the
attached image(s), including any visible text.” Upload status is announced to
assistive technology; unsupported formats and retryable failures are explicit.
Recovery notices mention retained photos only for photo-bearing submissions;
text-only failures preserve the text draft without inventing photo instructions.
The draft and all selected attachment references remain available after a
recoverable upload or run error, including after navigation and reload when the
run outcome is uncertain. Restored photo previews use authenticated API paths,
and unresolved submitted IDs remain locked against removal until a definite
pre-admission rejection. Cancelled file selection does not alter the draft. A
retry reuses upload and run idempotency keys.

An upload failure, including a generic 503 or lost upload response, is always
pre-admission: `/runs` has not been called. It clears only the captured run
attempt, leaves files, draft text, upload keys, and completed upload references
available for retry in the mounted composer, and unlocks model selection. It must
not leave a frozen run key that could later submit text without the selected
photos. Browser File objects are not persisted across navigation or reload.
Restoring the composer clears a saved `upload_pending` attempt only when it has
no dispatch attachment-ID array; that marker proves the run was never sent.
The draft remains, model selection unlocks, and the UI explains that photos must
be selected again. A new send uses a fresh run key. Attempts with dispatch IDs,
including empty arrays and legacy unresolved text attempts, remain frozen for
exact retry; a reload is not permission to forget a possibly admitted run.

Disabling photos after upload rejects a new photo run with HTTP 503 and code
`photos_disabled_before_admission`. This typed 503 proves no admission;
ordinary run-response 503, network errors after run dispatch, and run conflicts
keep the attempt frozen.
An unavailable or timed-out photo capability probe rejects before local run
creation and photo binding with HTTP 503 and code
`photos_unavailable_before_admission`. This typed rejection also unlocks the
original draft and photos. Generic 503 responses remain uncertain.
A proven cancellation before dispatch clears only the captured current attempt.
While a message is on its way, its photos show in that message and not in the
composer, so they cannot be removed from it. A definite rejection, a failed
upload, or leaving the chat during the upload puts them back before any newer
selection. If the chat is closed at that moment, they wait in memory until it is
opened again; a reload or signing out clears them.
Legacy unresolved text attempts are frozen with explicit empty attachment IDs;
finish or reconcile that original input, model, and key before sending new photos.

The Photos control shares the existing composer control row so text-only chats
retain their short-viewport geometry. Navigation and teardown make best-effort
authenticated DELETE requests for unbound uploads, including uploads that finish
after navigation. Accepted-run photos are not released. Individual asynchronous
removal resolves the selected item by identity, not by its earlier list index.

The photo picker control uses a monochrome outline image icon instead of visible
text. Its accessible name is “Add photos or files.” It keeps its tooltip,
the existing 44-pixel touch target, and keyboard activation of the same file
chooser.

Run admission atomically binds the exact attachment IDs to the existing durable
run identity. The bridge reads normalized bytes only for that run and sends
them, with its text, in the native multimodal user message. A run retry cannot
bind different files to an existing idempotency key. The selected native
profile/model remains authoritative; an image run fails with an actionable
error if the configured native vision capability is unavailable, rather than
pretending an image was analyzed.

Image database/file reads and base64 encoding run off the orchestration event
loop. Snapshot aliases use indexed connected-identity queries scoped to the
authenticated owner/profile, not account-wide history scans. Attachment IDs retain
their per-run position order and the snapshot's existing read transaction.
Admission anchors capture the positively verified canonical Session boundary;
prior turns match that same canonical identity after alias sends and compaction.

Reopened mobile history obtains ordered opaque attachment IDs from the durable
owned run journal, not from native message metadata. Native persistence retains
text and generic `[screenshot]` markers. The catalog projects journal IDs onto
the first matching user turn within the recorded canonical admission boundary;
marker count and exact text are checked within that boundary, not searched across
unrelated turns. Compaction uses the existing proved rewrite mapping. When native
persistence cannot be proved, retained journal turns or the run overlay carry
attachment metadata rather than claiming a native message binding.

This implementation does not provide self-contained native-message attachment
metadata. Native-only history without the mobile journal cannot reconstruct photo
IDs, and that acceptance boundary remains incomplete. Backup/recovery must retain
the mobile journal and attachment metadata together with native history. The
assembled native compatibility tests cover mobile reopening, canonical aliases,
compaction, ordered IDs, and no duplicate user turn with those stores present;
they do not prove recovery from native history alone.

Authenticated thumbnail/full-image reads remain subject to ownership and expiry
checks. After expiry, the UI shows an explicit placeholder and keeps associated
text. No filename, image bytes, local path, or user-controlled URL is placed in
logs, events, notifications, or native history.

The dedicated owner listener loads the versioned `native_run_controls` adapter
from the staged repository release. It admits complete photo requests up to
20,000,000 bytes, with at most four 2 MiB inline JPEG/PNG/WebP parts and matching
opaque IDs. The existing 10,000,000-byte text/history budget remains independent
of the image bytes. The ingress bound measures wire bytes; text/history budgets
measure compact UTF-8 JSON after parsing, without ASCII escaping or formatting
whitespace. Validation occurs before native run creation. A proven HTTP
413 is terminal rejection, not an unknown network outcome; ambiguous dispatch
still observes the original run without replay.
Before local admission the bridge enforces both byte budgets with the same
compact UTF-8 text calculation as the native adapter. Only current-turn bound
image URL values are replaced with a fixed omission marker for text accounting;
all other text, history, keys, and image-part metadata count in full, including
inline data URL strings outside those bound URL values. The persistence sanitizer
is not a size validator. A budget rejection returns HTTP 413,
leaves uploaded photos pending, and creates neither a local run nor a native POST.
Before local admission the bridge requires the exact versioned `mobile_photos`
capability, including private persistence and size bounds. An old listener or an
unverifiable capability response is a known pre-dispatch failure: no photo POST
has occurred. This handshake prevents bridge-only deployment from using the
unadapted installed listener. The proof is request-local and binds the owner,
profile, client, endpoint, authorization, input/history, selected model, attachment
IDs, and image sizes. Dispatch verifies that binding without a second handshake.
Already admitted retries do not repeat the preflight; text-only runs add no probe.

The adapter copies and sanitizes data at the actual enabled snapshot, request
dump, SQLite batch/`api_content`, trajectory, and API-request hook boundaries.
SQLite compaction/archive insertion and direct message writes use the same
sanitization, preserving native intrinsic message markers and text metadata.
Provider-error display/status buffers and error hooks are sanitized too.
All native photo-run results, including successful model output that echoes
inline image data, are sanitized copies before status/event persistence.
During a mobile photo turn every lifecycle-hook argument is sanitized in a copy,
including `pre_api_request`, `pre_llm_call`, and `post_llm_call`;
the live provider request and message history are not mutated. Only transient
live provider input keeps image bytes. Analyzer fallback does not materialize
an unaccounted temporary copy for a mobile photo turn; text-only/tool-image
fallback keeps its native behavior. Unavailable analysis or an image rejection
produces an actionable failed photo run instead of a text-only retry.
No new native photo files are retained, so native copies add zero bytes to the
attachment store footprint. This does not certify historical copies or other
listeners. Native source dependencies are fingerprinted by the existing guarded
release; cloud and deployed listeners use the same repository adapter with the
same installed baseline, not a cloud-only compatibility patch. Activation remains
a separately verified exact-main guarded release, with the pre-photo source
map retained for drain and rollback. Clarification capability is classified only
from complete accepted source maps: the current and pre-photo maps support it;
older non-clarification maps do not, and unknown or mixed maps fail closed. The
historical and rollback maps remain unchanged. No installed source is hot-edited.
Capture, unchanged-listener verification, operational verification, and rollback
also bind `mobile_photos` to the complete attested source family: the current
photo-enabled family requires version 1, four images, 2 MiB per image,
20,000,000 request bytes, and `private_persistence: true`. Pre-photo source
families must not advertise this capability. Missing/malformed fields or limits
and unexpected legacy advertisement fail verification; clarification support
alone cannot prove photo readiness.

## Security and rollout

Both photo routes offload native catalog lookups and recheck Session ownership
after the await. Catalog contention must not block active orchestration. Malformed
PNG decoder `SyntaxError` is an actionable HTTP 415, with upload cleanup and
same-key retry. Disk-full remains HTTP 507; cancellation and memory errors are
not converted to unsupported-image errors.

Writes retain same-origin and CSRF enforcement. The streaming body limit applies
before framework parsing; authenticated retrieval never accepts a host path or
remote URL. IDs are not authorization: all access revalidates the current
owner/profile/Session binding. Staging cleanup is bounded and cannot follow
symlinks or delete outside the attachment root.

Storage and metadata changes are additive. Text-only requests and legacy
history remain readable. The private `photos_enabled` configuration value seeds
the durable `photo_admission_policy` row in `runs.sqlite` only when that policy
does not exist. The running bridge reads this row for each new upload reservation
and photo-bearing run admission. Each check shares the SQLite writer lock with
its admission, so an operator change is ordered against new work. A request
already admitted before disable may finish. Existing run retries, authenticated
reads, metadata, and normal cleanup remain available while disabled.

Run the supported operator commands as the owner of the private config and state
directory. The owner shell does not inherit the service environment. Bind the
active release source, application virtualenv, and live config explicitly before
any status or mutation command. These paths match `deploy/hermes-mobile.service`
and the `deploy/self_deploy.py` working-directory drop-in. Do not run from a
checkout or use the shell's default Python:

```sh
(
set -eu
cd /home/lindayi/.local/share/hermes-mobile-deploy/current
export HERMES_MOBILE_CONFIG=/home/lindayi/.local/share/hermes-mobile-live/config.json
unset PYTHONPATH PYTHONHOME
PYTHON=/home/lindayi/projects/hermes-mobile/.venv/bin/python
"$PYTHON" -B -m backend.manage photo-status --config "$HERMES_MOBILE_CONFIG"
"$PYTHON" -B -m backend.manage photo-disable --config "$HERMES_MOBILE_CONFIG" --confirm
"$PYTHON" -B -m backend.manage photo-status --config "$HERMES_MOBILE_CONFIG"
"$PYTHON" -B -m backend.manage photo-enable --config "$HERMES_MOBILE_CONFIG" --confirm
"$PYTHON" -B -m backend.manage photo-status --config "$HERMES_MOBILE_CONFIG"
)
```

Status is read-only. Its `photos_enabled`, `persisted`, and `live` values come
from the same durable policy used by the running bridge. Disable rejects new
uploads and new photo-bearing runs with the existing typed response. It does not
stop admitted runs, text runs, retries, reads, metadata, or cleanup. Enable
restores new photo admission without removing or rewriting stored photos. Every
mutation requires `--confirm` and reports a database readback. If a command
reports an uncertain write or cannot read back its result, run status before
deciding whether to retry; never repeat an unconfirmed mutation blindly.

The operator rejects symlinked paths, multiply hard-linked regular config or
database files, non-private paths, wrong ownership, and malformed policy data.
It does not edit configuration, change native services, restart the bridge, or
touch photo files. A pre-photo
code rollback still does not preserve photo reads or cleanup and is not
retention-safe. This source procedure does not activate photos or complete the
operational acceptance under issue #85. Production, real accounts, private
photos, and real model calls are never test fixtures.

## Review-thread recovery boundaries

The picker has no type filter, because it also takes files. A native
HTTP 413 is described as a run-request rejection, not as evidence that a
text-only request contained photos.

Upload lease teardown holds the same SQLite writer transaction used by lease
acquisition and same-key recovery across both descriptor close and pathname
removal. A failed abort may retain a receiving row, but cannot expose a second
lease inode to a concurrent retry during teardown.

Before the native memory/skill background-review fork is spawned, the private
photo agent passes a sanitized copy of the message snapshot. The foreground
vision input is unchanged; the plain background agent never receives inline
photo bytes that could enter its own error dump.

A failed capability probe rechecks the exact owned idempotent submission before
returning a definitive pre-admission rejection. If another matching submission
has already admitted the run, its existing result is returned instead. Mismatched
submissions retain the ordinary conflict checks, and an actual pre-admission
failure without a matching run remains a typed rejection.

## Acceptance evidence

The feature is accepted only when these assembled boundaries pass; helper-only
tests are insufficient. The listed review symptoms are grouped by shared failure
boundary so duplicate findings do not create duplicate fixes.

| Boundary | Observable acceptance | Regression seam |
| --- | --- | --- |
| Native transport and persistence | Four normalized images within the advertised limits reach the pinned native handler and model input in the same run; complete request size is bounded before admission; unsupported vision is explicit; snapshots, transcripts, caches, and backups retain no image bytes beyond the attachment lifecycle. | Hosted test against the exact pinned-and-patched native source, with synthetic images and model-boundary capture. |
| Run and history binding | Requested and canonical Session aliases resolve the same owned attachments; native multimodal placeholder turns and completed latest turns retain ordered opaque IDs on the exact user turn without duplicate synthetic turns. | Route-to-native run, then native-persisted history fixture using the pinned serializer and anchored journal identity. |
| Reservation and storage recovery | Lost responses retry the immutable attachment IDs; dead receiving reservations recover without disturbing live uploads; failed publication leaves no unaccounted file; linked tombstones survive with their run; bounded orphan scans eventually account for every byte before admitting more uploads; periodic known-file sweeps do not interrupt admission. | Restart/race, injected publication failure, pagination through more than one cleanup batch, and quota accounting over private storage. |
| Capacity, expiry, and I/O | Queued, active, and unknown runs pin images consistently through run-time reads; active download bytes remain charged until the reader closes, including across workers and restart; terminal expiry preserves text and bounded tombstones; ENOSPC/EDQUOT produce actionable responses and release reservations; history metadata queries are batched off the event loop. | Synthetic run-state expiry cases, delayed-open cancellation, locked-reader release/cleanup, injected filesystem failures, query-count assertions, and event-loop heartbeat under writer contention. |
| Composer lifecycle and preview | Retry uses the original submitted IDs, input, and model; navigation and reload cannot delete an uncertain submission; added photos remain selectable without changing the frozen retry; definite rejection unlocks photos; steering cannot silently discard photos; selected and restored previews use authenticated URLs and decode under deployed CSP. | Real browser file-input flows for retry, pending selection/removal/navigation/reload, unsupported mixed batches, steering, and both ASGI and Apache CSP. |

Issue #85 adds `backend/attachments.py` and the shared-budget
`backend/native_run_controls.py` dependency to the fixed execution-source
inventory and Python closure. Only the following current candidate bindings supersede
earlier pins; historical fixtures and all review/authorization gates remain
unchanged. These digests establish source consistency, not review, CI, or
activation success.

| Candidate path | SHA-256 |
| --- | --- |
| `backend/native_run_controls.py` | `d8af6f7687c7d75b0c148b0572f7f4c13c1ac9bedc295e59719a7a3ee43f5058` |
| `backend/model_controls.py` | `fee5b5b6130e73d5fdce0a79362c09f5ace7621e8b426b5fb1b574cd3cd2bbef` |
| `deploy/native_controls_release.py` | `c71522cb5edff8836d0e91e4b587da89f8e57891c8ba37fb2f176c687ff31750` |
| `backend/app.py` | `5b7bb4a5d893c037250082a1c8e7c55d853d9bbd870edeed931d6f4de07173ef` |
| `backend/attachments.py` | `7b912f2bee46f360c502952a1562b508fa7d97502483cd1319871cf9161bf261` |
| `backend/attached_files.py` | `809e37672942aed3054f0ccce0c93740cf48664c0afdf2e7a6776a900a025dd2` |
| `backend/hermes_client.py` | `644c94743a7b5ad729149b14ca42c38fcbb379eab1ec734135723f62ecd8f564` |
| `backend/task_reminder_presentation.py` | `cac2b18d2ac05487889ea82fd296928f1ee765a5cbc823dac85c89aaff8e962f` |
| `backend/native_catalog.py` | `7312c75e48e60a06cf307e0cf74d247e2a954acf394df9709c05cd21adedada4` |
| `backend/orchestration.py` | `3c50de16b21d79315d2237693526c323808fe42c345c6e44af986642afdd37e3` |
| `backend/runs.py` | `2813e67bb20528c7b9857570176caa63a3982af448c3bfd0063c86cfbf1f7f28` |
| `requirements.lock` | `ae9402d803d936191d63d62c8d0f577df1303777d7fd9f03eca6191f41804e04` |

Focused regressions must demonstrate RED before implementation and GREEN after
implementation. Synthetic tests cover actual decoded fixtures, malformed and
unsupported content, quotas under concurrent upload, low disk space, interrupted
uploads, cleanup and pin races, exact ownership, idempotent upload/run retries,
the assembled route-to-native payload, and bounded native history. Browser
tests exercise real file inputs, cancel/remove/retry, image-only and
text-plus-multiple-photo messages, accessibility status, reopened and expired
attachments, and HEIC/HEIF pictures. Physical iPhone/iPad Safari
camera/library behavior and a real configured-model vision response remain
manual post-deployment checks and must not be claimed from mock tests.
