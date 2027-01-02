# Attention first: approved redesign

The owner approved the second version of design 2 on 30 December 2026, with sans
answers and a 30 minute approval limit. Baseline: `e6af216` (pull request 162).
The prototype is a reference for look and behavior. It is not source to copy:
the approval, steering, history, deletion and account guards in the app stay.

Deliver as three pull requests, in order. Each needs its own issue, observed RED
then GREEN, hosted checks and Copilot review. Keep existing safety assertions.
Change an assertion only where it encodes a layout that this document replaces.

## PR 1: facts the design needs

### 1A. Approval limit follows Hermes

Cause (source-confirmed): `orchestration.py` limits every approval to 300
seconds. The native event has `timeout_s` and no `expires_at`. If only the native
limit is raised, the run waits behind a card that says it expired.

1. A new approval expires at the earlier of `expires_at` and the request time plus
   `timeout_s`. A missing, non-finite, boolean or non-positive value gives 300
   seconds. The app never waits longer than 1800 seconds.
2. This applies to a new approval and to recovered details. A replayed event does
   not extend an approval that is already stored.
3. The notification, the list, the detail read and the decision use the same
   stored time. A decision after that time is still refused.
4. After this is live, set `approvals.timeout: 1800` in the owner's Hermes
   configuration. That is an operator step, not part of a pull request. It also
   applies to WhatsApp and the CLI.

### 1B. Line breaks in answers

One line break inside a paragraph or list item of an answer shows as a line
break. Code, tables, headings and links do not change. Copy still returns the
original text. Text still never reaches an HTML parser, and time stays linear.

### 1C. New answers

1. The server stores, for each user, profile and session, the newest finished run
   that the user has seen. The table is additive, so older code ignores it.
2. The session list marks a session as unread when its newest run completed after
   that. Runs that finished before this feature first starts are never unread.
3. A session is marked seen only when its finished answer is shown in a visible
   page. The request names the run, uses the normal session and CSRF checks, and
   cannot move the mark backwards. Deleting a session removes its mark.

### 1D. Current step

The session list gives the latest public step of each active run on that page,
from the summary that the chat already shows. One bounded read per page. No
arguments, results or private text are added.

## PR 2: the design

### Visual language

- Five text sizes (13, 15, 17, 20, 28 at the default setting), two weights (400,
  600) and three corner sizes. Sizes are relative and follow the iPhone text size.
- System sans everywhere. Monospace only for commands, paths and code.
- Neutral off-white and near-black themes. Amber means that something waits for
  the owner. Red means that a run failed, or an action that destroys or stops.
  Nothing else has a color.
- Text contrast is at least 4.5:1. Every target is at least 44 by 44.

### Places

1. Two tabs, Sessions and Scheduled, and a New chat button. Settings opens from
   the Sessions title row. Scheduled holds results, then jobs. Notification links
   to the Inbox still open the exact item.
2. Back, including the iPhone back swipe, returns from a chat to the list at the
   same place. It never signs out, resends or leaves the app from a chat.
3. Search and Filter stay in place on the Sessions title row. Swipe still only
   reveals Delete.

### Sessions

1. Order: what needs the owner, what is running, then the rest under Today, Last 7
   days and the month. Most days have one session, so a heading for each day would
   be on almost every row.
2. Titles use up to two lines. The second line has words, not symbols: "Waiting
   for you", the current step and time, "Failed", or "New answer" with the age.
   The source shows only when it is not this app.
3. The list updates while it is visible. An update does not move the reader, close
   an open row, or take focus.
4. Each of these groups is one block under its own heading. The heading has the size of a title
   and more weight. A line separates the sessions in a block. A dot marks a new answer.

### Approvals and questions

1. One card design at home and in the chat. It gives a plain action, a plain
   reason and the time left. The words come from the native rule that stopped the
   command. An unknown rule shows the native description.
2. A command of up to 6 lines, as displayed, shows in full with Approve once.
   A longer one opens in a reader, and only the reader has Approve once. Deny is
   always available. The passkey check stays.
3. The time left counts down. At the end the card says that the request expired,
   and Ask again puts text in the message box. It never sends by itself.
4. When a card opens in a chat, its buttons are visible without scrolling.

### Chat

1. The header has back, the title on up to two lines, New chat and details. Model
   and context are in details. The empty message box is one row: plus, text, the
   short model name and a round send button. In use, the text is on top and plus,
   model, effort and send are below it. The native lists keep the full model names.
   Send is strong only when there is something to send.
2. A finished turn shows "Worked for 6m 12s" and the number of steps. It opens to a
   count for each kind of step, then to the full list. Failed steps are counted
   inside. A failed run says so outside the fold, in red.
3. "You" and "Hermes" labels go. Message times stay, because the owner asked for
   them earlier. The prototype left them out of the owner's own messages.
4. Stop stays at the right of Activity. Expand stays at the top right.

### Scheduled and Settings

1. Schedules read as words, such as "Every day at 7:00 AM", with the next run.
   An expression that cannot be read with certainty shows as cron text.
2. Results open in place and are read on open. Jobs stay folded.
3. Settings uses rows. Red is only for the final destructive step.

## PR 3: iPad

At 900 px and wider, the list stays beside the open chat. Each side scrolls by
itself. Changing the width keeps the draft, the open chat and the run. Only one
chat is live at a time. Below 900 px the places and controls do not change. At every
width, a new width of the chat keeps the words that are being read, also while an
answer grows below them.

Acceptance cases at 900 px and wider:

1. The left column is 336 px wide and has the list, the two tabs and New chat. The
   chat has the rest of the width and no Back button.
2. Sessions, Scheduled and Settings open in the left column. The chat stays open with
   its run, draft and reading place.
3. Another session replaces the chat. The list keeps its place, search and filter,
   and marks the open session, also for screen readers.
4. Without an open chat, the right side says so in one line.
5. An approval of the open chat has its card in the chat only. Its row stays in the
   list under Needs you. An approval of another chat keeps its card in the list.
6. Crossing 900 px in either direction keeps the open chat, its draft, its reading
   place and its run. It sends nothing and opens no second event stream.
7. Deletion of the open session closes it on the right. Sign out, an expired session
   and a change of account clear both sides.
8. With the keyboard open, the message box stays visible and the list keeps its place.
9. Clear local drafts also empties the message box of the chat beside Settings. The
   chat opens again and its run continues.
10. When a notification could not be opened, its message on the right goes away as
    soon as a place opens on the left. A late answer then opens nothing. When the
    screen gets wide or narrow, the message stays and the list still opens.

## PR 4 to 6: match the approved mock-up

The owner compared the app with the mock-up on 1 January 2027 and approved this list.
It replaces the boxed tool cards, the Progress boxes and the Activity heading inside
the chat that `chat-activity-spec.md`, `activity-inbox-spec.md` and
`sticky-activity-spacing-spec.md` describe. Order, call IDs, replay, background
results, approvals and the reading place keep their rules.

### PR 4: steps of a turn

1. A step is one plain line: a small symbol, a verb and what it was done to, such as
   "Edited gallery.css" or "Ran git status + 3 commands". An unknown tool shows its own
   name. A step that did not work says so in words and is not red.
2. While a turn runs, the last three steps show. The ones before them are behind
   "17 earlier steps", which opens and closes in place. A new step does not close it.
3. Progress notes are plain text between the steps, without a box, a label or a date.
   A note before the last three steps is behind the same line, but the newest note
   always shows. A step or note that the reader looks at or has selected stays until
   they are back at the end of the chat. Steps that the reader opened stay open when
   the chat is opened again.
4. One line directly above the message box shows the current step, the time since the
   start and Stop. It does not scroll away. Stop keeps its red outline. While the run
   waits for the owner, the line says "Paused". The line goes when the run ends.
5. A finished turn stays "Worked for 6m 12s" with the number of steps. It opens to a
   count for each kind of step, then "Show each step" opens one plain list with the
   notes in order. No part of it scrolls by itself.
6. A failed turn folds its steps in the same way. "This request failed" and the reason
   stay outside, and only the first part is red. Try again puts the request in the message box and never sends.
   It does not replace text that is already there.
7. Live and reopened turns look the same. Steps and notes that arrive do not move a
   reader who scrolled up.

### PR 5: Scheduled and title rows

1. The title row of Sessions, Scheduled and Settings stays in place while its list
   scrolls, on a phone and in the left column of an iPad. An open search field stays
   with it. The row keeps clear of the status bar.
2. Results are in two blocks, New and Read, with "Mark all read" and "Clear" as text
   buttons in their headings. Each result has a one-line preview and its age. Reading,
   Dismiss, the confirmation of Clear and the links from notifications do not change.
3. Results and jobs use the same blocks and lines as Sessions.
4. A job shows "Last run failed" in red, its schedule in words and "Next in 2 h". A
   paused job is dimmed and says "Paused". An open job shows each fact once.
5. New job is a plus in the title row. The Scheduled tab shows the number of new results.

### PR 6: smaller differences

1. Copy and a short time are below an answer, not above it.
2. The strip "1 approval requires your review" goes, because the card says it.
3. Session details are rows with a label and a value, without internal source names.
4. Settings is in groups, App, Security and People, with rows that open, and has Back.
5. Small symbols match, and the approval card in the list has its arrow.

These differences stay, because the owner asked for them or they are more exact: blocks
and large headings in Sessions, message times, Dismiss on read results, Expand, "Read
files 12 times", a grey first Delete, Close in the command reader, and "Latest".

## Out of scope

The message queue and branches (PR 3 of `premium-chat-spec.md`), Finance, WhatsApp
text, scheduling behavior, and custom fonts.

## Checks

Real browser checks at 320, 390, 430, 1024 and 1280 px, in both themes, with large
text, with the keyboard open, and with content that has real lengths: 13 line
commands, 290 steps and 58 character titles. After release, on the owner's iPhone:
back swipe, text size, a real approval and its countdown.
