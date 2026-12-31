# Message queue contract

Text messages that wait behind the current run of a chat. The server owns them.
Code: `backend/message_queue.py`, `Orchestrator._run_queue`, `frontend/message-queue.mjs`.

## Routes

All need the same user, profile, session ownership and deletion checks as
`POST /runs`. All changes also need CSRF and Origin.

| Route | Body |
| --- | --- |
| `GET /sessions/{sid}/queue` | |
| `POST /sessions/{sid}/queue` | `input`, `idempotency_key`, and `selection` or `default_model` if known |
| `PATCH /sessions/{sid}/queue/{item}` | `input`, `revision`, optional `selection` and `default_model` |
| `DELETE /sessions/{sid}/queue/{item}` | `revision` |
| `POST /sessions/{sid}/queue/{item}/next` | `revision` |
| `POST /sessions/{sid}/queue/resume` | |

Each answers with the whole list: `items`, `revision`, `limit`, `paused`,
`waiting` and `sent`. `sent` names the run of the last item while that run is the
latest in the chat. A lost race is 409 with a plain reason and changes nothing.

## Rules

1. An item starts through `Orchestrator.submit` with the key `queue-<item id>`.
   Its move to `sent` commits in the same transaction as the run. A crash can
   therefore neither repeat nor lose it.
2. Only a completed run starts the next item. A stopped, failed or unknown run
   pauses the queue. Resume starts it again, but never past an unresolved run.
3. Send now moves an item to the front. It never stops the current run. On a
   paused queue it runs only that item.
4. The model is the one shown when the item was queued, whether chosen or the
   default. If it is no longer valid, or the default has changed, the queue
   pauses. Only saving the item again accepts another model.
5. Capacity, a deployment, an open deletion or an unreachable Hermes only delay
   an item. They never fail it.
6. A disabled account never starts an item. Deleting a chat deletes its queue; a
   refused deletion leaves it paused.
7. The queue follows a chat through compression. Branches, delegates and resets
   are other chats.
8. At most 20 items per chat. Text only. Text is never logged or pushed, and is
   removed from the table when the item becomes a run or is removed.
9. Items are not runs. `wait_idle` ignores them and they survive a restart.

The tables are created with `IF NOT EXISTS` and older code ignores them, so a
rollback needs no migration. Items then wait until the newer code returns.

## Relation to steering

`steering-ui-contract.md` still holds: guidance never becomes a new turn. A queued
message is a separate, explicit action. Steer stays the main action. Queue shows
only with text, in place of the photo button, and Send does not move. Between two
queued messages Queue replaces Send, so a new message cannot jump the line.
