"""Server-owned queue of text messages for one chat. Never a run outcome.

An item starts through Orchestrator.submit with one stable idempotency key. Its
move to ``sent`` commits in the same transaction as its run, in the step that
sends the request to Hermes. An item without a run was therefore never sent, and
an item with one is never sent again. Older code ignores these tables; no column
or table it uses changes. Text leaves this table once it is a run or is removed.
"""
from contextlib import closing
import hashlib
import json
import time
import uuid

from .runs import RunConflict, RunDeferred

LIMIT = 20
KEEP_SECONDS = 30 * 86400
QUEUE_KEY = 'queue-'    # Start of the run key of every queued message. Refused from outside.
TERMINAL = ('completed', 'failed', 'cancelled')
PAUSED = {
    'stopped': 'Paused because the last run was stopped.',
    'failed': 'Paused because the last run failed.',
    'stopping': 'Paused because the current run is being stopped.',
    'unresolved': 'Paused because the last run has no confirmed result yet. Nothing new can start until it does.',
    'model': 'Paused because the model chosen for the next message is not available. Edit or remove that message.',
    'default': 'Paused because the default model has changed. Edit the next message to accept the new one, or remove it.',
    'account': 'Paused because this account was turned off.',
    'missing': 'Paused because Hermes cannot find this chat.',
    'refused': 'Paused because Hermes did not accept the next message. Edit or remove that message.',
    'deleting': 'Paused because this chat is being deleted.',
    'kept': 'Paused because deleting this chat was tried and refused.',
}
WAITING = {
    'capacity': 'Waiting because 4 chats are already running.',
    'deployment': 'Waiting for an app update to finish.',
    'deletion': 'Waiting for a chat deletion to finish.',
    'unavailable': 'Waiting because Hermes cannot be reached. It will be tried again.',
    'busy': 'Waiting because Hermes is busy. It will be tried again.',
}
# These belong to one item. Changing or removing that item clears them.
ITEM_HOLDS = ('model', 'default', 'refused')


def _dumps(value):
    return json.dumps(value, sort_keys=True) if value is not None else None


def _loads(value):
    return json.loads(value) if value else None


class MessageQueue:
    def __init__(self, journal, roots=None):
        self.journal = journal
        self.roots = roots or (lambda profile, ids: {sid: sid for sid in ids})
        self._sending = set()   # Items this process is submitting right now.
        self._waiting = {}      # Queue ID -> why the last attempt was put off.
        self._busy = {}         # Queue ID -> when to ask a busy Hermes again.
        with closing(journal.connect()) as c, c:
            c.execute('''CREATE TABLE IF NOT EXISTS message_queues(
                id TEXT PRIMARY KEY, user_id TEXT NOT NULL, profile TEXT NOT NULL,
                session_id TEXT NOT NULL, revision INTEGER NOT NULL, hold TEXT, hold_ref TEXT,
                next_item TEXT, seen_run TEXT, updated_at REAL NOT NULL,
                UNIQUE(user_id,profile,session_id))''')
            c.execute('''CREATE TABLE IF NOT EXISTS message_queue_items(
                id TEXT PRIMARY KEY, queue_id TEXT NOT NULL, user_id TEXT NOT NULL,
                session_id TEXT NOT NULL, request_key TEXT NOT NULL, request_digest TEXT NOT NULL,
                input TEXT NOT NULL, selection TEXT, default_model TEXT, position INTEGER NOT NULL,
                revision INTEGER NOT NULL, state TEXT NOT NULL, run_id TEXT,
                created_at REAL NOT NULL, updated_at REAL NOT NULL,
                UNIQUE(user_id,request_key))''')
            c.execute('CREATE INDEX IF NOT EXISTS message_queue_order ON message_queue_items(queue_id,state,position)')
            # Older code records a deletion without knowing about queues.
            self._delete(c, [row['id'] for row in c.execute('''SELECT id FROM message_queues q WHERE EXISTS(
                SELECT 1 FROM session_deletions d WHERE d.user_id=q.user_id AND d.profile=q.profile
                AND d.session_id=q.session_id AND d.state='deleted') OR q.hold='deleting' AND EXISTS(
                SELECT 1 FROM session_deletion_operations o WHERE o.user_id=q.user_id AND o.profile=q.profile
                AND o.operation_id=q.hold_ref AND o.state='deleted')''')])
            c.execute('''UPDATE message_queues SET hold='kept',hold_ref=NULL,revision=revision+1 WHERE hold='deleting' AND EXISTS(
                SELECT 1 FROM session_deletion_operations o WHERE o.user_id=message_queues.user_id
                AND o.profile=message_queues.profile AND o.operation_id=message_queues.hold_ref AND o.state='refused')''')

    # -- identity ---------------------------------------------------------

    def _same_chat(self, c, profile, session_id, rows=()):
        """Tell whether an ID belongs to this chat, through compression only."""
        known, aliases = {}, []
        if rows:
            ids = {session_id, *(sid for row in rows for sid in (row['session_id'], row['anchor'], row['canonical']) if sid)}
            try:
                known.update(self.roots(profile, ids))   # One read, not one for each ID.
            except ValueError:
                pass    # One unclear lineage must not decide for the others.

        def root(sid):
            if sid not in known:
                try:
                    known[sid] = self.roots(profile, {sid})[sid]
                except ValueError:
                    known[sid] = None   # An unclear lineage proves nothing.
            return known[sid]

        def same(*ids):
            ids = {sid for sid in ids if sid}
            if session_id in ids or root(session_id) is not None and any(root(sid) == root(session_id) for sid in ids):
                return True
            if not aliases:     # Reads every run of the chat, so only when it can matter.
                aliases.append(self.journal._related_runs(c, profile, session_id)[0])
            return bool(ids & aliases[0])
        return same

    def _find(self, c, user, session_id):
        exact = c.execute('SELECT * FROM message_queues WHERE user_id=? AND profile=? AND session_id=?',
                          (user['id'], user['profile'], session_id)).fetchone()
        if exact is not None:
            return exact
        rows = c.execute('SELECT * FROM message_queues WHERE user_id=? AND profile=? ORDER BY updated_at DESC',
                         (user['id'], user['profile'])).fetchall()
        same = self._same_chat(c, user['profile'], session_id)
        return next((row for row in rows if same(row['session_id'])), None)

    @staticmethod
    def _items(c, queue_id):
        return c.execute("SELECT * FROM message_queue_items WHERE queue_id=? AND state IN ('queued','sending') "
                         'ORDER BY position', (queue_id,)).fetchall()

    def _item(self, c, user, session_id, item_id):
        self.journal._require_session(c, user['id'], user['profile'], session_id)
        queue = self._find(c, user, session_id)
        item = c.execute('SELECT * FROM message_queue_items WHERE id=? AND user_id=?',
                         (item_id, user['id'])).fetchone()
        if queue is None or item is None or item['queue_id'] != queue['id']:
            raise KeyError(item_id)
        return queue, item

    # -- what the chat's runs allow ----------------------------------------

    def _runs(self, c, profile, after=None):
        start = c.execute('SELECT rowid FROM runs WHERE id=?', (after,)).fetchone() if after else None
        return c.execute('''SELECT r.id,r.session_id,r.status,a.session_id AS anchor,
            a.canonical_session_id AS canonical,
            EXISTS(SELECT 1 FROM run_stop_intents s WHERE s.run_id=r.id) AS stopped
            FROM runs r LEFT JOIN run_history_anchors a ON a.run_id=r.id
            WHERE r.profile=? AND r.rowid>? ORDER BY r.rowid''', (profile, start[0] if start else 0)).fetchall()

    def _seen_before_latest(self, c, profile, session_id):
        """The run just before this chat's latest one, which is still to be judged."""
        _, own = self.journal._related_runs(c, profile, session_id)
        latest = own[-1]['admission_order'] if own else 0
        # The journal may not know every ID of a compressed chat. Hermes does, so
        # ask about each chat that has a newer run, however many there are.
        newer = c.execute('''SELECT MAX(r.rowid) AS admission_order,r.session_id,a.session_id AS anchor,
            a.canonical_session_id AS canonical FROM runs r LEFT JOIN run_history_anchors a ON a.run_id=r.id
            WHERE r.profile=? AND r.rowid>? GROUP BY r.session_id,a.session_id,a.canonical_session_id
            ORDER BY admission_order DESC''', (profile, latest)).fetchall()
        same = self._same_chat(c, profile, session_id, newer)
        latest = next((row['admission_order'] for row in newer
                       if same(row['session_id'], row['anchor'], row['canonical'])), latest)
        before = c.execute('SELECT id FROM runs WHERE profile=? AND (?=0 OR rowid<?) ORDER BY rowid DESC LIMIT 1',
                           (profile, latest, latest)).fetchone()
        return before['id'] if before else None

    def _look(self, c, queue):
        """Judge every run of this chat since the last look, in admission order.

        Reading each one means a failure cannot hide behind a later run.
        """
        hold, ref, seen, following = queue['hold'], queue['hold_ref'], queue['seen_run'], queue['next_item']
        active = None
        rows = self._runs(c, queue['profile'], after=seen)
        same = self._same_chat(c, queue['profile'], queue['session_id'], rows)
        for row in rows:
            if same(row['session_id'], row['anchor'], row['canonical']):
                if row['status'] not in TERMINAL:
                    active = row
                    break
                if row['stopped'] or row['status'] != 'completed':
                    following = None    # Send now does not outlive a later stop.
                    if hold is None or hold in ITEM_HOLDS:  # Changing one item must not undo this.
                        hold = 'failed' if row['status'] == 'failed' and not row['stopped'] else 'stopped'
                        ref = row['id']
            seen = row['id']
        blocked = None
        if active is not None:
            blocked = active['status'] if active['status'] in (
                'queued', 'running', 'waiting_for_approval', 'waiting_for_clarification', 'stopping') else 'unresolved'
        return dict(hold=hold, hold_ref=ref, seen_run=seen, next_item=following,
                    blocked=blocked, run_id=active['id'] if active is not None else None)

    @staticmethod
    def _touch(c, queue_id, **values):
        fields = ''.join(f',{name}=?' for name in values)
        c.execute(f'UPDATE message_queues SET revision=revision+1,updated_at=?{fields} WHERE id=?',
                  (time.time(), *values.values(), queue_id))

    # -- reading -----------------------------------------------------------

    def _last_sent(self, c, queue):
        """The run of the item sent last, while no later run of this chat exists."""
        item = c.execute("SELECT id,run_id,request_key FROM message_queue_items WHERE queue_id=? AND state='sent' "
                         'ORDER BY updated_at DESC,rowid DESC LIMIT 1', (queue['id'],)).fetchone()
        if item is None:
            return None
        later = self._runs(c, queue['profile'], after=item['run_id'])
        same = self._same_chat(c, queue['profile'], queue['session_id'], later)
        if any(same(row['session_id'], row['anchor'], row['canonical']) for row in later):
            return None
        return {'id': item['id'], 'run_id': item['run_id'], 'idempotency_key': item['request_key']}

    def _view(self, c, user, session_id, queue):
        if queue is None:
            return dict(items=[], revision=0, limit=LIMIT, paused=None, waiting=None, sent=None)
        items = [dict({key: item[key] for key in ('id', 'input', 'revision', 'state', 'created_at')},
                      idempotency_key=item['request_key'],
                      selection=_loads(item['selection']), default_model=_loads(item['default_model']))
                 for item in self._items(c, queue['id'])]
        view = dict(items=items, revision=queue['revision'], limit=LIMIT, paused=None, waiting=None,
                    sent=self._last_sent(c, queue))
        if not items:
            return view
        look = self._look(c, queue)
        code = look['hold'] or (look['blocked'] if look['blocked'] in ('stopping', 'unresolved') else None)
        if code:
            view['paused'] = dict(code=code, reason=PAUSED[code],
                                  item_id=look['hold_ref'] if code in ITEM_HOLDS else None)
        elif look['blocked'] is None and (code := self._waiting.get(queue['id'])):  # The worker can remove it any time.
            view['waiting'] = dict(code=code, reason=WAITING[code])
        return view

    def view(self, user, session_id, key=None):
        """The list. With a request key also whether that request was accepted here."""
        with closing(self.journal.connect()) as c:
            c.execute('BEGIN')
            self.journal._require_session(c, user['id'], user['profile'], session_id)
            queue = self._find(c, user, session_id)
            view = self._view(c, user, session_id, queue)
            if key is not None:
                item = c.execute('SELECT queue_id,state FROM message_queue_items WHERE user_id=? AND request_key=?',
                                 (user['id'], key)).fetchone()
                known = item is not None and queue is not None and item['queue_id'] == queue['id']
                view['receipt'] = {'idempotency_key': key, 'state': item['state'] if known else None}
            return view

    # -- changes from a device ----------------------------------------------

    @staticmethod
    def _digest(user, session_id, text, selection, default_model):
        parts = [user['profile'], session_id, text, _dumps(selection), _dumps(default_model)]
        return hashlib.sha256(json.dumps(parts).encode()).hexdigest()

    def repeated(self, user, session_id, text, key, selection=None, default_model=None):
        """The list, if this request was already accepted. The reply may have been lost."""
        with closing(self.journal.connect()) as c:
            c.execute('BEGIN')
            self.journal._require_session(c, user['id'], user['profile'], session_id)
            existing = c.execute('SELECT request_digest FROM message_queue_items WHERE user_id=? AND request_key=?',
                                 (user['id'], key)).fetchone()
            if existing is None:
                return None
            if existing['request_digest'] != self._digest(user, session_id, text, selection, default_model):
                raise RunConflict('Idempotency key already used for another queued message')
            return self._view(c, user, session_id, self._find(c, user, session_id))

    def add(self, user, session_id, text, key, selection=None, default_model=None, *, read_default=None):
        """read_default is the default the server found for a request that names no model."""
        saved, default = _dumps(selection), _dumps(default_model or read_default)
        digest = self._digest(user, session_id, text, selection, default_model)
        now = time.time()
        with closing(self.journal.connect()) as c, c:
            c.execute('BEGIN IMMEDIATE')
            self.journal._require_session(c, user['id'], user['profile'], session_id)
            existing = c.execute('SELECT * FROM message_queue_items WHERE user_id=? AND request_key=?',
                                 (user['id'], key)).fetchone()
            if existing is not None:
                if existing['request_digest'] != digest:
                    raise RunConflict('Idempotency key already used for another queued message')
                return self._view(c, user, session_id, self._find(c, user, session_id))
            self._prune(c, user, now)
            queue = self._find(c, user, session_id)
            if queue is not None and queue['hold'] == 'deleting':
                raise RunConflict('This chat is being deleted')
            waiting = self._items(c, queue['id']) if queue is not None else []
            if len(waiting) >= LIMIT:
                raise RunConflict(f'The queue is full. A chat can hold {LIMIT} queued messages.')
            if queue is None:
                # Starting at the clock keeps revisions rising if a pruned queue returns.
                c.execute('INSERT INTO message_queues VALUES(?,?,?,?,?,?,?,?,?,?)',
                          (uuid.uuid4().hex, user['id'], user['profile'], session_id, int(now * 1000),
                           None, None, None, self._seen_before_latest(c, user['profile'], session_id), now))
                queue = self._find(c, user, session_id)
            elif not waiting:
                self._touch(c, queue['id'], hold=None, hold_ref=None, next_item=None,
                            seen_run=self._seen_before_latest(c, user['profile'], session_id))
            position = c.execute('SELECT COALESCE(MAX(position),-1)+1 FROM message_queue_items WHERE queue_id=?',
                                 (queue['id'],)).fetchone()[0]
            c.execute('INSERT INTO message_queue_items VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                      (uuid.uuid4().hex, queue['id'], user['id'], session_id, key, digest, text, saved, default,
                       position, 1, 'queued', None, now, now))
            self._touch(c, queue['id'])
            return self._view(c, user, session_id, self._find(c, user, session_id))

    @staticmethod
    def _prune(c, user, now):
        old = (user['id'], now - KEEP_SECONDS)
        c.execute("DELETE FROM message_queue_items WHERE user_id=? AND updated_at<? AND state IN ('sent','removed')", old)
        c.execute('''DELETE FROM message_queues WHERE user_id=? AND updated_at<?
            AND NOT EXISTS(SELECT 1 FROM message_queue_items i WHERE i.queue_id=message_queues.id)''', old)

    def _require_waiting(self, item):
        if item['state'] == 'sent':
            raise RunConflict('This message has already started, so it cannot be changed.')
        if item['state'] == 'removed':
            raise RunConflict('This message was already removed.')
        if item['state'] == 'sending':
            raise RunConflict('This message is starting now, so it cannot be changed.')

    @staticmethod
    def _require_revision(item, revision):
        if item['revision'] != revision:
            raise RunConflict('This message was changed on another device. Check it and try again.')

    def edit(self, user, session_id, item_id, text, revision, selection=None, default_model=None, *,
             replace_selection=False):
        with closing(self.journal.connect()) as c, c:
            c.execute('BEGIN IMMEDIATE')
            queue, item = self._item(c, user, session_id, item_id)
            self._require_waiting(item)
            saved, default = item['selection'], item['default_model']
            if replace_selection:
                saved, default = _dumps(selection), _dumps(default_model)
            # Saving a model for the item that the queue is paused for accepts it, also the same one again.
            accepted = replace_selection and queue['hold'] in ITEM_HOLDS and queue['hold_ref'] == item_id
            if accepted or (item['input'], item['selection'], item['default_model']) != (text, saved, default):
                self._require_revision(item, revision)
                if not saved and not default and (item['selection'] or item['default_model']):
                    raise RunConflict('This message needs a model. Choose one, then save it again.')
                c.execute('''UPDATE message_queue_items SET input=?,selection=?,default_model=?,
                    revision=revision+1,updated_at=? WHERE id=?''', (text, saved, default, time.time(), item_id))
                self._item_changed(c, queue, item_id)
            return self._view(c, user, session_id, self._find(c, user, session_id))

    def _item_changed(self, c, queue, item_id):
        cleared = ({'hold': None, 'hold_ref': None}
                   if queue['hold'] in ITEM_HOLDS and queue['hold_ref'] == item_id else {})
        self._touch(c, queue['id'], **cleared)

    def remove(self, user, session_id, item_id, revision):
        with closing(self.journal.connect()) as c, c:
            c.execute('BEGIN IMMEDIATE')
            queue, item = self._item(c, user, session_id, item_id)
            if item['state'] != 'removed':
                self._require_waiting(item)
                self._require_revision(item, revision)
                c.execute("UPDATE message_queue_items SET state='removed',input='',updated_at=? WHERE id=?",
                          (time.time(), item_id))
                self._item_changed(c, queue, item_id)
            return self._view(c, user, session_id, self._find(c, user, session_id))

    def next(self, user, session_id, item_id, revision):
        """Run this item next. The current run, if any, is never touched."""
        with closing(self.journal.connect()) as c, c:
            c.execute('BEGIN IMMEDIATE')
            queue, item = self._item(c, user, session_id, item_id)
            self._require_waiting(item)
            self._require_revision(item, revision)
            look = self._look(c, queue)
            if look['hold'] == 'deleting':
                raise RunConflict('This chat is being deleted')
            first = c.execute('SELECT MIN(position) FROM message_queue_items WHERE queue_id=?', (queue['id'],)).fetchone()[0]
            c.execute('UPDATE message_queue_items SET position=? WHERE id=?', (first - 1, item_id))
            hold = {'hold': look['hold'], 'hold_ref': look['hold_ref']}
            if look['hold'] in ITEM_HOLDS and look['hold_ref'] == item_id:
                hold = {'hold': None, 'hold_ref': None}     # Try the same item once more.
            self._touch(c, queue['id'], next_item=item_id, seen_run=look['seen_run'], **hold)
            view = self._view(c, user, session_id, self._find(c, user, session_id))
        if look['blocked'] == 'unresolved':
            view['notice'] = 'This message is now first. It can start once the last run has a confirmed result.'
        elif look['blocked']:
            view['notice'] = 'This message is now first. It starts when the current run finishes.'
        return view

    def blocking_run(self, user, session_id):
        with closing(self.journal.connect()) as c:
            c.execute('BEGIN')
            self.journal._require_session(c, user['id'], user['profile'], session_id)
            queue = self._find(c, user, session_id)
            return self._look(c, queue)['run_id'] if queue is not None else None

    def resume(self, user, session_id):
        with closing(self.journal.connect()) as c, c:
            c.execute('BEGIN IMMEDIATE')
            self.journal._require_session(c, user['id'], user['profile'], session_id)
            queue = self._find(c, user, session_id)
            if queue is None:
                return self._view(c, user, session_id, None)
            look = self._look(c, queue)
            if look['hold'] == 'deleting':
                raise RunConflict('This chat is being deleted')
            if look['blocked'] == 'unresolved':
                raise RunConflict('The last run has no confirmed result yet, so nothing new can start.')
            if look['blocked'] == 'stopping':
                raise RunConflict('The current run is still being stopped. Try again when it has stopped.')
            self._touch(c, queue['id'], hold=None, hold_ref=None, next_item=look['next_item'], seen_run=look['seen_run'])
            return self._view(c, user, session_id, self._find(c, user, session_id))

    # -- dispatch ------------------------------------------------------------

    def ready(self, profile):
        """Queues with something to send, oldest change first. No text."""
        with closing(self.journal.connect()) as c:
            return [dict(row) for row in c.execute('''SELECT q.id,q.user_id FROM message_queues q
                WHERE q.profile=? AND EXISTS(SELECT 1 FROM message_queue_items i
                WHERE i.queue_id=q.id AND i.state IN ('queued','sending')) ORDER BY q.updated_at''', (profile,))]

    @staticmethod
    def _key(item_id):
        return QUEUE_KEY + item_id

    def claim(self, profile, queue_id=None):
        """Take the next item, or record why there is none to take."""
        with closing(self.journal.connect()) as c, c:
            c.execute('BEGIN IMMEDIATE')
            queue = c.execute('SELECT * FROM message_queues WHERE profile=? AND (? IS NULL OR id=?) LIMIT 1',
                              (profile, queue_id, queue_id)).fetchone()
            if queue is None:
                return None
            for item in self._items(c, queue['id']):
                if item['state'] != 'sending':
                    continue
                if item['id'] in self._sending:
                    return None
                # Left by a process that ended. Its own run says if it was sent. A run
                # that only has its key says nothing.
                if self.is_run_of(c, item['id'], item['run_id']):
                    self.mark_sent(c, item['id'], item['run_id'])
                else:
                    c.execute("UPDATE message_queue_items SET state='queued' WHERE id=?", (item['id'],))
                    self._touch(c, queue['id'])
            queue = c.execute('SELECT * FROM message_queues WHERE id=?', (queue['id'],)).fetchone()
            look = self._look(c, queue)
            if (look['hold'], look['next_item']) != (queue['hold'], queue['next_item']):
                self._touch(c, queue['id'], hold=look['hold'], hold_ref=look['hold_ref'],
                            next_item=look['next_item'], seen_run=look['seen_run'])
            elif look['seen_run'] != queue['seen_run']:
                c.execute('UPDATE message_queues SET seen_run=? WHERE id=?', (look['seen_run'], queue['id']))
            chosen = self._choose(self._items(c, queue['id']), look)
            if chosen is None:
                self._waiting.pop(queue['id'], None)
                return None
            delay = 'busy' if self._busy.get(queue['id'], 0) > time.monotonic() else self._delay(c, queue)
            if delay:
                self._waiting[queue['id']] = delay
                return None
            c.execute("UPDATE message_queue_items SET state='sending',updated_at=? WHERE id=?", (time.time(), chosen['id']))
            self._touch(c, queue['id'])
            self._sending.add(chosen['id'])
            return dict(id=chosen['id'], queue_id=queue['id'], session_id=chosen['session_id'], input=chosen['input'],
                        selection=_loads(chosen['selection']), default_model=_loads(chosen['default_model']),
                        run_key=self._key(chosen['id']))

    @staticmethod
    def _choose(items, look):
        """The item that may start now, judged by the runs of its chat."""
        if look['blocked'] or look['hold'] == 'deleting':
            return None
        chosen = next((item for item in items if item['id'] == look['next_item']), None)
        return items[0] if chosen is None and look['hold'] is None and items else chosen

    def require_next(self, c, item):
        """Make the same choice again, in the transaction that inserts the run.

        Loading the chat takes time. Another run may have started and failed since
        the item was taken, or another item may have been moved to the front.
        """
        queue = c.execute('SELECT * FROM message_queues WHERE id=?', (item['queue_id'],)).fetchone()
        chosen = self._choose(self._items(c, queue['id']), self._look(c, queue)) if queue is not None else None
        if chosen is None or (chosen['id'], chosen['state']) != (item['id'], 'sending'):
            raise RunDeferred('Queued message changed before it started', 'active')

    @staticmethod
    def _delay(c, queue):
        """A cheap look, so an item is not taken only to be put back.

        RunJournal.submit decides. It checks the same things again as it admits.
        """
        if c.execute('SELECT 1 FROM deployment_gate').fetchone():
            return 'deployment'
        if c.execute("SELECT 1 FROM session_deletion_operations WHERE user_id=? AND profile=? AND state IN ('prepared','native_unknown')",
                     (queue['user_id'], queue['profile'])).fetchone():
            return 'deletion'
        if c.execute("SELECT COUNT(*) FROM runs WHERE profile=? AND status NOT IN ('completed','failed','cancelled')",
                     (queue['profile'],)).fetchone()[0] >= 4:
            return 'capacity'
        return None

    @staticmethod
    def mark_sent(c, item_id, run_id):
        """Caller holds the writer lock that also inserts, or has just found, the run."""
        row = c.execute("""UPDATE message_queue_items SET state='sent',input='',run_id=?,updated_at=?
            WHERE id=? AND state='sending' RETURNING queue_id""", (run_id, time.time(), item_id)).fetchone()
        if row is None:
            return False
        MessageQueue._touch(c, row['queue_id'])
        c.execute('UPDATE message_queues SET next_item=NULL WHERE id=? AND next_item=?', (row['queue_id'], item_id))
        return True

    @staticmethod
    def is_run_of(c, item_id, run_id):
        """The link is written with the run, so nothing else can claim to be it."""
        return bool(c.execute('''SELECT 1 FROM message_queue_items i JOIN runs r ON r.id=i.run_id
            AND r.user_id=i.user_id WHERE i.id=? AND r.id=?''', (item_id, run_id)).fetchone())

    def sent(self, item):
        self._waiting.pop(item['queue_id'], None)

    def put_back(self, item, *, waiting=None, hold=None):
        """Nothing was admitted: keep the item, then wait or pause with a reason."""
        with closing(self.journal.connect()) as c, c:
            c.execute('BEGIN IMMEDIATE')
            if not c.execute("UPDATE message_queue_items SET state='queued',updated_at=? WHERE id=? AND state='sending'",
                             (time.time(), item['id'])).rowcount:
                return
            self._touch(c, item['queue_id'])
            if hold:
                self._pause(c, item['queue_id'], item['id'], hold)
        if waiting:
            self._waiting[item['queue_id']] = waiting
        else:
            self._waiting.pop(item['queue_id'], None)

    def _pause(self, c, queue_id, item_id, hold):
        """The item is back in the queue. Pause for it, unless another one goes first now."""
        queue = c.execute('SELECT * FROM message_queues WHERE id=?', (queue_id,)).fetchone()
        if hold in ITEM_HOLDS:
            chosen = self._choose(self._items(c, queue_id), self._look(c, queue))
            if chosen is None or chosen['id'] != item_id:
                return
        if queue['hold'] is None or hold == 'stopped' and queue['hold'] in ITEM_HOLDS:
            c.execute('UPDATE message_queues SET hold=?,hold_ref=? WHERE id=?', (hold, item_id, queue_id))
        c.execute('UPDATE message_queues SET next_item=NULL WHERE id=?', (queue_id,))

    def refused(self, run_id, hold, *, again=None):
        """Hermes said that it started nothing: the item returns, and its run never was.

        A run that stays would be a failed one the chat never had, and it would keep
        the key the item needs to start later. With ``again`` it is tried once more
        after that many seconds, and nothing pauses.
        """
        with closing(self.journal.connect()) as c, c:
            c.execute('BEGIN IMMEDIATE')
            run = c.execute('''SELECT rowid,input,profile,EXISTS(SELECT 1 FROM run_stop_intents WHERE run_id=runs.id) AS stopped
                FROM runs WHERE id=? AND upstream_id IS NULL''', (run_id,)).fetchone()
            item = c.execute("SELECT id,queue_id FROM message_queue_items WHERE run_id=? AND state='sent'",
                             (run_id,)).fetchone()
            if run is None or item is None:
                return False
            c.execute("UPDATE message_queue_items SET state='queued',input=?,run_id=NULL,updated_at=? WHERE id=?",
                      (run['input'], time.time(), item['id']))
            # Another chat may have looked as far as this run. Its place stays the same.
            c.execute('''UPDATE message_queues SET seen_run=(SELECT id FROM runs WHERE profile=? AND rowid<?
                ORDER BY rowid DESC LIMIT 1) WHERE seen_run=?''', (run['profile'], run['rowid'], run_id))
            c.execute('DELETE FROM runs WHERE id=?', (run_id,))
            for table in ('run_selections', 'run_history_anchors', 'events', 'run_stop_intents'):
                c.execute(f'DELETE FROM {table} WHERE run_id=?', (run_id,))
            self._touch(c, item['queue_id'])
            if run['stopped'] or again is None:
                self._pause(c, item['queue_id'], item['id'], 'stopped' if run['stopped'] else hold)
            else:
                self._busy[item['queue_id']] = time.monotonic() + again
                # Send now on a paused queue still means this item.
                c.execute('UPDATE message_queues SET next_item=? WHERE id=? AND next_item IS NULL AND hold IS NOT NULL',
                          (item['id'], item['queue_id']))
            return True

    def release(self, item):
        self._sending.discard(item['id'])

    def hold(self, queue_id, code):
        with closing(self.journal.connect()) as c, c:
            c.execute('UPDATE message_queues SET hold=?,hold_ref=NULL,next_item=NULL,revision=revision+1 '
                      'WHERE id=? AND hold IS NULL', (code, queue_id))

    # -- deletion, inside the caller's transaction ------------------------------

    @staticmethod
    def installed(c):
        return bool(c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_queues'").fetchone())

    @staticmethod
    def hold_for_deletion(c, user_id, profile, session_id, aliases, roots, operation_id):
        if not MessageQueue.installed(c):
            return
        rows = c.execute('SELECT id,session_id FROM message_queues WHERE user_id=? AND profile=?',
                         (user_id, profile)).fetchall()
        others = {row['session_id'] for row in rows} - set(aliases)
        known = {}
        if others and roots is not None:
            try:
                known = roots({session_id} | others)
            except ValueError:
                try:
                    known = roots({session_id})
                except ValueError as exc:
                    raise RunConflict('Queued messages could not be checked, so the chat was not deleted') from exc
                for sid in others:
                    try:
                        known.update(roots({sid}))
                    except ValueError:
                        pass    # Not this chat, or its clear lineage would pass here. The receipt still counts.
        for row in rows:
            if row['session_id'] in aliases or known and known.get(row['session_id']) == known[session_id]:
                MessageQueue._touch(c, row['id'], hold='deleting', hold_ref=operation_id, next_item=None)

    @staticmethod
    def finish_deletion(c, user_id, profile, operation_id, deleted, aliases=()):
        if not MessageQueue.installed(c):
            return
        if not deleted:
            c.execute("UPDATE message_queues SET hold='kept',hold_ref=NULL,revision=revision+1 "
                      "WHERE hold='deleting' AND hold_ref=?", (operation_id,))
            return
        MessageQueue._delete(c, [
            row['id'] for row in c.execute('SELECT * FROM message_queues WHERE user_id=? AND profile=?', (user_id, profile))
            if row['session_id'] in aliases or row['hold'] == 'deleting' and row['hold_ref'] == operation_id])

    @staticmethod
    def _delete(c, ids):
        c.executemany('DELETE FROM message_queue_items WHERE queue_id=?', [(value,) for value in ids])
        c.executemany('DELETE FROM message_queues WHERE id=?', [(value,) for value in ids])
