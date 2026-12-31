# Premium chat: reliability fixes and usability

Baseline: `e64a94e`. Line numbers refer to `frontend/ui.mjs` at that commit.
Deliver as three pull requests, in order. Each needs its own issue, observed
RED then GREEN, hosted checks and Copilot review. Keep existing assertions.

## PR 1: broken behavior

### 1A. Push stops after a new sign-in

Cause (source-confirmed; needs a RED test): a subscription is keyed to the auth
session (`subscriptions.device_id`). `NotificationService.flush` deletes it when
that session expires. A later sign-in creates a new device ID and nothing
registers the browser's existing subscription again. With no subscription,
`_enqueue` adds nothing to the outbox, so there is no error to see. Settings
computes `effective()` from the browser subscription and default preferences
only, so it can show Enabled while the server has no subscription. `subscribe`
also refuses an endpoint still held by an older session of the same user.

Acceptance:

1. After `/auth/me` succeeds, if permission is already granted, the browser
   already has a subscription and this device's preferences are enabled, the app
   registers that subscription with the server once per page start. It never
   prompts and never creates a new browser subscription on its own.
2. The server moves an endpoint from an older session to the current session of
   the same user, atomically. It carries over the older device's preferences
   only when the current device has no saved row. A disabled master stays
   disabled. Another user's endpoint is still refused.
3. Settings shows Enabled only after the server confirms the registration. A
   failed renewal shows a truthful state and a working Enable action.
4. Renewal failure never blocks opening the app. Late responses are fenced by
   owner and page lifetime. CSRF and session checks are unchanged.
5. An end-to-end test covers: subscribe, session expiry, prune, new sign-in,
   renewal, then a completion notice that reaches the fake sender.

### 1B. Approval box appears above the work

Cause (source-confirmed; needs a RED test): `historyAnchors` (1329) keeps the
FIRST node for a run. That is the user's message, not the live article, so
`placeApprovalCard` (1407) puts the card under the user's message and above all
activity.

Acceptance:

1. A pending approval for the live run appears inside the live article at the
   step where it was requested: after all earlier activity, before later
   activity. This holds for a new send, for reopening mid-run and for replay.
2. Later tools, progress and the answer appear after the card. The card keeps
   its place when it is resolved. Two approvals keep their request order.
3. A reader at the bottom stays at the bottom and sees the buttons without
   scrolling. A reader who scrolled away is not moved.
4. Saved-turn placement, unplaced approvals, aliases, expiry, decision identity,
   focus and single-decision guards are unchanged.

### 1C. Live answers show raw Markdown; blank lines above Progress

1. `trackRun` writes the final answer with `textContent` (3040). A finished live
   answer must match the reopened answer: rendered Markdown plus a Copy button,
   with no reopen. Streaming text may render in batches, at most once a frame.
2. Progress text starts with the newlines that separated it from earlier text,
   shown by `white-space: pre-wrap` in `publicActivity` (3307). No Progress card
   or live answer may start or end with blank lines. Blank lines between
   paragraphs stay. Receipt times and `splitHistoryAt` stay correct.
3. `renderMarkdown` adds: ordered and nested lists, tables, block quotes, rules,
   italic, strikethrough, bare http(s) links, heading levels, fences inside
   lists and soft-wrapped paragraphs. Wide tables scroll inside themselves.
   Text never reaches an HTML parser. Links keep the current safety rules.
   Malformed and very large input stays linear in time.

## PR 2: usability

1. Send: show the user's message at once and clear the box. On a definite
   rejection, remove it and restore the text and photos. On an uncertain result,
   keep it marked as uncertain. Never resend automatically; keep the same
   idempotency key; never show the message twice.
2. Jump to latest: a button above the composer when the reader is away from the
   bottom, with a count of new messages. When an approval is pending off screen
   it reads "Approval needed" and goes to that card.
3. Finished turns fold their steps into one line, such as "Worked for 1m 3s",
   above the answer. It opens on tap. Running turns, pending approvals and
   questions, failures and background results are never hidden by it.
4. Images from the model: the native runs endpoint returns
   `MEDIA:/absolute/path` as plain text. Show PNG, JPEG, GIF and WebP inline
   through an authenticated same-origin route. The route serves a file only if
   that exact path appears in a public assistant message of that user's own
   session. It checks type by content, limits size, refuses symlinks and private
   paths, and returns `nosniff` and `no-store`. Missing files show a short note.
   Allow bounded `data:image` for the same types. Remote images stay links, so
   opening a chat cannot contact another site. Tap opens a full-size view.
5. Reopening a chat shows its last view from memory at once, then updates it.
   Memory only: clear it on sign-out, account change and session deletion.
   Cached approvals and questions are never actionable.
6. Older messages load when the reader nears the top. Keep the button as a
   fallback and keep the reading position.
7. Messages added to the open chat from WhatsApp or the CLI appear without
   reopening, using the existing 30 second check. No duplicates, no jumps.

## PR 3: needs backend work

1. Queue a message while a run is active, with edit, remove and send-now. The
   server owns the queue. Each item runs once, in order. Stop pauses the queue.
2. Edit or retry an earlier message in a new branch of the chat, using the
   native fork endpoint. Never rewrite the original. Say that completed actions
   are not undone.

## Out of scope

Copying the upstream React app, code colors, math, storing chats on the device,
and changes to Finance, WhatsApp routing or scheduling.

## Physical checks after release

Locked-phone push on iPhone, the approval box during a real run, and keyboard
behavior with the jump button.
