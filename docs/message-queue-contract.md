# Message queue contract

Messages that wait behind the current run of a chat, with their photos and files. The
server owns them.
Code: `backend/message_queue.py`, `Orchestrator._run_queue`, `frontend/message-queue.mjs`.

## Routes

All need the same user, profile, session ownership and deletion checks as
`POST /runs`. All changes also need CSRF and Origin.

| Route | Body |
| --- | --- |
| `GET /sessions/{sid}/queue` | optional `?key=` with an `idempotency_key` |
| `POST /sessions/{sid}/queue` | `input`, `idempotency_key`, and `selection`, `default_model` or both if known; optional `attachments` |
| `PATCH /sessions/{sid}/queue/{item}` | `input`, `revision`, optional `selection`, `default_model` and `attachments` |
| `DELETE /sessions/{sid}/queue/{item}` | `revision` |
| `POST /sessions/{sid}/queue/{item}/next` | `revision` |
| `POST /sessions/{sid}/queue/resume` | |

Each answers with the whole list: `items`, `revision`, `limit`, `paused`,
`waiting` and `sent`. `sent` names the run of the last item while that run is the
latest in the chat. A lost race is 409 with a plain reason and changes nothing.
With `key` the answer also has `receipt`: the key and the state of the message it
was accepted for (`queued`, `sending`, `sent`, `removed`), or `null` if this chat
has none. It stays available after the message started, for at least 30 days. Older
receipts of the same user are removed whenever that user queues a message.

`attachments` is an ordered list of at most four IDs, photos and files together. In
`PATCH` it is the complete new list; without it the attachments stay as they are. Each
item answers with its `attachments`: `id`, `kind`, `status`, `size`, the `name` of a file,
and the `session_id` that its download address needs. A malformed ID is 422. An
attachment that belongs to another message, or is gone, is 409 and changes nothing.

## Rules

1. An item starts through `Orchestrator.submit` with the key `queue-<item id>`.
   Its run is written, and the item moves to `sent`, in one transaction that
   commits in the step that sends the request to Hermes. That transaction checks
   the account, the item and every run of the chat again. See "Crash steps".
   `POST /runs` refuses keys that begin with `queue-`. A run belongs to an item only
   if the item names it, and the item does so from that transaction on. A run that
   merely has the key is never taken for the item: the queue pauses instead.
2. Only a completed run starts the next item. A stopped, failed or unknown run
   pauses the queue. Resume starts it again, but never past an unresolved run.
   This pause replaces one that belongs to a single item (its model, the default, or
   a refusal), so editing or removing that item does not start the next one. A pause
   for one item is set only while that item is the one that would start.
3. Move to top puts an item first. It starts nothing and stops nothing. A paused
   queue stays paused, and Resume starts it. The first item does not offer it.
4. The model is the one shown when the item was queued, whether chosen or the
   default. It is checked after the chat has loaded, and the request names it, so
   a later change of the default cannot switch it. If it is no longer valid, or
   the default has changed, the queue pauses. Only saving the item again accepts
   another model. An edit cannot remove the model without naming another.
   If the request names no model, the server reads the default itself and keeps it
   with the item. If it cannot read one, it refuses with 422 and the text stays in
   the browser. `default_model` beside a `selection` with the same model says that only
   the effort was chosen: the item is still for the default, which is checked again.
   The exception is an account without model controls (every member, and an owner
   whose app does not use the private listener). It sees no model and can choose none,
   so its items name none and run on the default of the moment they start.
5. Capacity, a deployment, an open deletion or an unreachable Hermes only delay
   an item. They never fail it.
6. A disabled account never starts an item. Disabling waits while a start is being
   written, so it falls either before it or after it. Deleting a chat deletes its queue; a
   refused deletion leaves it paused. A queue with an unclear lineage does not block the
   deletion of another chat: IDs known to belong to the chat count first, and the receipt
   from Hermes afterwards. Only an unclear lineage of the chat itself refuses it. At each
   start, queues of chats with a confirmed deletion go too, because older code records a
   deletion without knowing about queues.
7. The queue follows a chat through compression. Branches, delegates and resets
   are other chats.
8. At most 20 items per chat. Text, names and paths are never logged or pushed. The
   text and the list of attachments are removed from the tables when the item becomes a
   run or is removed.
9. Items are not runs. `wait_idle` ignores them and they survive a restart.
10. An attachment belongs to one message only. In the transaction that writes the item it
    moves to the state `queued` and names the item. It then does not expire, counts in the
    quota, can be read by its owner, and cannot be deleted on its own. Its 30 days begin
    when its run starts.
11. An item never starts without its attachments. Its run, the block about its files and
    the binding of its attachments are one transaction, which fails if the list of the run
    is not the list of the item. Photos are read before that, from the item itself.
12. An attachment that an edit takes out, and those of a removed item or a deleted chat,
    move to `releasing` in the same transaction. The normal cleanup then deletes the files
    and frees the space. No file is deleted inside a queue transaction.
13. The queue pauses for an item whose attachments cannot go, with the reason: photos and
    files are turned off, Hermes takes no photos, an attachment is gone, or the message is
    too large with its photos. Files alone need no photo support. If Hermes does not answer
    the question about photos, the item only waits. The stored pause is `refused`, because
    older code fails on a code that it does not know. The exact reason is beside the item.

## Crash steps

| The app stops | What is stored | After the restart |
| --- | --- | --- |
| While the item is taken, checked, loaded or its request is built | item `sending`, no run | Never sent. It goes back in the queue and starts once |
| After the commit, before or during the send | run `queued`, item `sent` | The request may have left. The run becomes `unknown`, the queue pauses and nothing is repeated |
| After Hermes accepted, before its reply is stored | the same | The same |
| After the reply is stored | run has the ID from Hermes | The run is observed until it ends, then the queue goes on |

Attachments follow their item in every row. Before the commit they still wait with the
item. After it they belong to the run.

If Hermes answers that it started nothing, the item returns to its place with its
text and its attachments, the queue pauses for it, and its run is deleted, all in one
transaction. The
chat keeps no failed run for it. Stop pressed meanwhile still counts. A 429 and a
draining Hermes are only a delay: nothing pauses, and the item is tried again at the
normal pace. In the installed
Hermes these answers come before a run exists: 400, 401, 413, 429, and 503 with the
code `gateway_draining`. Its other 503 answers can follow an accepted request. They, a
timeout and every other answer count as "may have left", and nothing is repeated.

The run is the record that sending began. The commit is the last step before the
request goes out: only the connection to Hermes follows it, so the second row is a
very short moment. A connection that fails there also counts as "may have left".

So an item starts at most once, but not always exactly once. If the app stops between
the commit and the send, or the connection fails there, the message never ran, and the
app cannot tell this from a lost reply. It shows the run as unknown and leaves the
decision to the owner. This is the known exception to "starts exactly once" in issue 169.

An `unknown` run without an ID from Hermes stays unresolved. The installed Hermes
does keep idempotency keys, but that cannot prove the outcome here. There is no way to ask
about a key without sending the request again, and a missing key proves nothing:
finished keys go after 24 hours, belong to one access token, and are only in memory
if their file cannot be opened. A changed chat history is refused without naming the run.

The chat is read before the item starts. If it gets another message meanwhile, such as
from a direct run or WhatsApp, the item goes back and the chat is read again.

Two tries with the same key are handled one after the other. So a refused second try,
together with an empty receipt, proves that the first one was not accepted either.

## In the browser

- Attachments are uploaded first, one after the other. If an upload fails, or the chat is
  left meanwhile, nothing is queued and the text and the attachments stay. Only a reload
  during an upload loses the chosen files. The app then says so and keeps the text.
- The request is stored for the tab before it is sent, with the ID, name, size and kind of
  each attachment. If that fails nothing is sent and the text stays. Only the IDs go to
  the server.
- A message without text goes with the same words as with Send. The list and the editor
  show only its attachments.
- After a lost reply the app asks for the receipt of the key. Until the outcome is
  known, Send can only queue the same text again, with the same key.
- An unconfirmed request is the one with the same text and the same attachments. Its
  attachments stay in the box, cannot be removed there, are not released when the chat is
  left, and are back after a reload. Until it is settled nothing else can be sent or
  queued from that box. If other words are in the box, Retry repeats the earlier message.
- Every unconfirmed request is kept, at most five for each chat. A sixth is refused and
  its text stays in the box: none is dropped, because its key is the only safe way to
  repeat it. Each poll asks for the receipt of one of them, in turn.
- Only an answer to a stored request may clear it. Clearing local drafts, deleting
  the chat and signing out remove all of them, and a later reply then changes nothing.
- The list with the newest revision is shown, whoever asked first. Between equal
  revisions the later question wins. An answer that there is no queue counts from its
  own question on, so an older list cannot bring a deleted queue back.
- The editor can add and remove attachments. They are uploaded and released only on Save.
  Cancel releases what was uploaded there. A message needs text or an attachment. If
  another device changed the attachments, the editor says so and takes that change over.
- The text and the attachments of the editor are locked while it is being saved.
- If Hermes refuses a queued message that the chat already shows, the message and its
  run disappear from the chat and the list shows it again.
- The list is read again when a run starts and when it ends, also if it was empty.
- After a queue action the keyboard focus returns to the same action of the same
  message, else to a control beside it, else to the message box.
- A message held for its model can be saved only once a fresh list names another.

## Rollback

The tables are created with `IF NOT EXISTS`, so a rollback needs no migration. Code from
before the queue ignores them, and items wait until the newer code returns.

Code that has a queue but no attachments in it must never send an item without them. So
the text and the list of such an item are only in the table `message_queue_contents`, and
`input` in the old table is empty for as long as it waits. That code then:

- shows the item without words, pauses the queue at it as `refused` and sends nothing,
  also after Resume;
- keeps its files, because it does not know the state `queued`;
- sends items without attachments as before.

The old tables never get a new column or a new pause code, because that code writes them
by position and fails on a code that it does not know. If the owner types new words for
such an item there, a trigger in the database moves them beside the attachments at once, so
`input` stays empty and that code still cannot send them alone. It shows the item without
words. The new words win when the newer code returns, and the attachments stay.
The newer code says that an older version paused, and Resume sends the whole message.

## Relation to steering

`steering-ui-contract.md` still holds: guidance never becomes a new turn. A queued
message is a separate, explicit choice. While a run is active, Send opens two choices
above itself and sends nothing before one is pressed:

- Queue: "Send after this run ends". It is offered during every active run, also while
  the run waits for an approval or is stopping.
- Guide: "Send to this run now". If it is not possible, it is disabled and gives the
  reason, such as "Answer the approval first". It takes text only, so it is disabled while
  a photo or a file is selected.

A press outside, Escape, a second press on Send, a change of the text and the end of the
run close the choices and send nothing. Between two queued messages a direct message
would jump the line, so there Send queues without asking. Nothing else in the message
box moves or changes place.
