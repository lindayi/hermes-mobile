# Tool presentation contract

## Sources inspected (installed native source, not live account data)

- `/usr/local/lib/hermes-agent/gateway/platforms/whatsapp_cloud.py`: WhatsAppCloudAdapter inherits WhatsAppBehaviorMixin and BasePlatformAdapter. The shared WhatsApp mixin does not supply a tool preview override.
- `gateway/platforms/base.py`, `BasePlatformAdapter.format_tool_event` / `format_tool_preview` (around lines 3337–3393): ordinary all/new mode shows tool plus a compact primary-argument preview (default 40 characters), unlike verbose mode's JSON arguments.
- `agent/display.py`, `build_tool_preview` / `prepare_tool_preview` (around lines 446–624): primary argument selection and platform formatting; native may also preview commands/code/goals. Mobile deliberately implements a narrower independent allowlist, rather than importing the native runtime or recreating verbose mode. Native browser text redaction remains untouched.
- `gateway/platforms/api_server.py`, run progress callback (around lines 6598–6616): `tool.started` includes tool and preview; completion includes duration and boolean error. This native callback currently provides no call ID, but mobile preserves IDs whenever supplied by an upstream version.
- `hermes_state_common.py`, messages schema (around lines 320–344): public `content`, tool fields, and `display_kind`/`display_metadata` coexist with private reasoning and API fields. No explicit commentary channel exists in this inspected schema, and no documented commentary display_kind was found in source. Mobile does not infer commentary from text or tool adjacency and does not select reasoning, reasoning_content, reasoning_details, codex items, or api_content. No reasoning stream is newly forwarded.

## Saved display history

`NativeCatalog.messages` adds `summary` to valid assistant function calls and to tool result display rows. Summaries match `tool_call_id`, including assistant calls before the requested/latest page. The lookup remains scoped to session and visible rows. Missing matches fall back to tool name. This is read-only presentation; native execution/resume context and SQLite bytes are unchanged. Existing arguments and result `content` remain in the API for backwards compatibility; the UI must render summary, not raw arguments/results, as its tool detail.

Each step has one line of at most 360 characters, including the tool name. The owner decided on 1 January 2027 that commands are visible, and that every account has the same rule. Nothing is screened for secrets, shell symbols, programs or options.

- A saved step shows its main argument: the command, the script, the path, the query, the question or the goal. Line breaks become spaces. Steps inside a wrapper show as "tool: detail", at most four.
- File content, patch text and typed text are not the main argument, so a saved step does not show them.
- On screen a step is a verb and this line, such as "Ran git status" or "Edited gallery.css" (`stepWords` in `frontend/plain-words.mjs`). An unknown tool shows its own name. The places and folding are in "PR 4: steps of a turn" in `attention-first-spec.md`.
- Without a recorded line, the step shows a general form, such as "Ran a command", and then the public text of its output when there is one.

The line is set as text, never as HTML. This is presentation only: it does not change what runs, what Hermes stores or what an approval shows.

## Live display events

Hermes writes the short form of a live step, for example "git status + 1 command". The app uses it as it is, on one line, and stores it in the run history as `summary` on `tool.started`. Arguments, results and the raw preview field are not stored. A reopened chat can show a longer form, because it is made from the saved arguments. Completion has no new summary, so the app keeps the started one. Lifecycle fields (tool, run and call IDs, status, error, duration) stay as they are.

Journal event projections add `observed_at` from the durable receipt row, not the replay wall clock or a payload claim. SSE and snapshot replay expose the same receipt time. Materialized journal history preserves each tool start/progress boundary and keeps completion duration without moving the start; background cards use those segment boundaries within their originating turn. Missing historical times are labeled approximate.

## Verification and review focus

`tests/test_tool_presentation.py` uses temporary SQLite fixtures and an in-memory fake gateway, never live services or model calls. Observed red→green cycles cover saved call-ID matching across pagination, read-only bytes, privacy exclusions, allowlisted extraction and redaction, and actual Orchestrator journal forwarding. Review boundary: backend/tool_presentation.py; NativeCatalog display mapping (not execution history); Orchestrator's tool branch; shared UI must not fall back to raw JSON, preview or output. Existing public commentary stays ordinary assistant content; no private reasoning is presented as Activity.
