# talk tool

The `talk` extension gives each live omp session the tool `talk`. With it, a
session lists the other live sessions, sends them messages, also one
message to a group of sessions, asks a question and gets the reply later as
a message or waits for it, and answers the asks of other sessions. This
document gives the model of the tool and of the
delivery of a message, the reasons for its rules, and the known limits. The
transport is in
`cli/talk/docs/talk-transport.md`. The `/talk` command, the views, the message
cards, and handover are in `cli/talk/docs/talk-ui.md`.

## Contents

- [Load](#load)
- [The tool](#the-tool)
- [Targets](#targets)
- [Messages and attachments](#messages-and-attachments)
- [Delivery](#delivery)
- [Results](#results)
- [Groups and threads](#groups-and-threads)
- [Handover](#handover)
- [Queue and busy rules](#queue-and-busy-rules)
- [Transition hold](#transition-hold)
- [Asks and replies](#asks-and-replies)
- [Session scope](#session-scope)
- [Known limits](#known-limits)

## Load

omp calls the extension factory once for each session of a module
evaluation: the main session and each subagent session. Each such call is a
binding. A subagent on a worker thread has its own `globalThis`, so it has no
`talk` tool.

### Capability probe

Before it registers anything, the factory checks by type each member of
`pi` and of the omp UI modules that `talk` calls. When one is missing, the
binding shows one notice that names each missing part and the talk
capability minimum, omp 19.2.0. That minimum is lower than the kit's omp
floor in `SoT/toolchain.json`. The binding registers nothing else. Each
handler and the tool also check the `ctx` members that they read. A missing
member, or a value of the wrong type, fails that call with an error. `talk`
never guesses a value that omp does not give.

### Process singleton

One omp process can evaluate the module several times on its main thread,
for example an ACP process with several sessions. So the process keeps one
singleton on `globalThis`. It holds the transport runtime, the registration
dispatch, the ask store, and the sweep. The bindings reach the transport
through a facade of functions that return promises, because the Effect
service tags differ per evaluation. A later evaluation of another protocol or
package version registers nothing and writes one notice.

The runtime stays until the process exits. So the listener keeps its
authenticated `not-live` answers for the last registrations that ended (see
Withdrawal in `cli/talk/docs/talk-transport.md`). The runtime gives each
transport warning, such as a failed prune or repair, to the error sink of the
extension, never to stdout: in RPC mode, stdout carries the JSON-RPC stream.

## The tool

`talk` is a top-level tool (`loadMode: "essential"`). omp mounts a tool
without a load mode under Bash. There, a long call moves to a background job,
and the Bash deadline can end the wait of an `ask`.

This paragraph describes an ask with `to` or `instance`. A group ask does
not wait and takes no `wait: true`: see
[Groups and threads](#groups-and-threads).
In a main session that stays open (`tui` or `rpc`), `ask` returns when the
receiver answered its request. For an accepted ask, the result starts with
`Asked:`, holds the ask id and the outcome text of a send, and says that the
reply comes later as a message with the line `Reply to ask <id>.`, that the
session goes on with its work and does not send the ask again, and that the
target can reply for `ASK_TIMEOUT_MS`. A refusal fails the call as the
refusal of a send does. With `wait: true`, the call waits for the reply, at
most `ASK_TIMEOUT_MS` (10 minutes). In a subagent session and in a session
that runs one task and exits (`print` or `json`), an ask with `to` or
`instance` always waits: a reply to the ask of a subagent never enters a
main session, and a busy `print` or `json` session answers `busy`, so a
later reply would be lost.
Each other action ignores `wait`. A waiting ask holds the turn: omp gives the
tool of an extension no steering signal, so a user message that comes
meanwhile waits until the reply, the timeout, or an interrupt by the user.

`send` and `ask` also take a group target: `group`, a list of sessions, or
`folder`, every other live session of a folder. Such a call sends one copy
to each session and gives each copy one thread id. The rules are in
[Groups and threads](#groups-and-threads).

The hidden marker tool `talk_active` exists only for the
[activity check](#activity-check).

The `/talk` views use the listing, the resolver, and the send of the tool
(`listSessions` and `resolveTarget` in `cli/talk/tool/resolve.ts`, and
`sendToPair` in `cli/talk/tool/send.ts`).
So a view gives the same results, ids, and errors as the tool.

Once the body of a request went out, every result names the message id and
the instance id, also a failure. The target can hold the message, so the
model must be able to `cancel` it with `instance` and `messageId`, also after
the peer renamed itself. The result text owns the next step, and the write
state of the body (`RequestTrace`) decides it:

- No body write: "Nothing was sent", with no cancel step. This also covers a
  request that failed in its handshake, an ask whose reply address changed
  before it went out, and an ask that ended before its body went out. The
  body guard of an ask (`beforeBody`, the hook that the `/talk` views use
  too) refuses the write once a waiting ask ended by a timeout, a probe, or an
  abort, and once the signal of an ask without a wait aborted. An ask without
  a wait ends at once at such an abort and does not wait for the transport.
  Such an end before the body write ends the request of the ask too, so its
  socket and its dial slot are free at once: the ask store gives the request
  a signal that it aborts then, and never after the guard allowed the write,
  so a written ask keeps its wait for the acknowledgement. A waiting ask that
  ends by a timeout or a probe before its body write ends its request too.
- A failed body write, or an `unknown-kind` answer: "Nothing was delivered".
- A body that went out, and then `timeout`, `unreachable`, an answer that does
  not decode, a rejection of the transport, or the timeout or the abort of a
  waiting ask: the text tells the model to run `cancel` with both ids and to
  send the message again only after a `Cancelled` result. `submitted`,
  `delivered`, and `unknown` prove no withdrawal. The exceptions:
  - A transport `not-live` after the body, or a probe that proves the end of
    the target: no step, because the registration ended, and a `cancel` with
    those ids fails at its probe with `not-live`.
  - An abort of a waiting ask in a main session that stays open, which a
    later reply reaches. After the acknowledgement of an accepted ask, the ask
    stays valid: the text gives no cancel step, and says that the reply comes
    as a talk message while the target holds the ask. After an
    acknowledgement that refuses the ask, the call fails with that refusal.
    Before the acknowledgement, the text says that the body write of the ask
    started and that the delivery is unknown: the target can have accepted
    the ask, and its reply can then come as a talk message; the cancel step
    is needed only before a new send.

  In a subagent session and in a session that runs one task and exits, no
  later reply arrives, so an abort after the body went out gives the cancel
  step before a new ask.

- A `busy` or `not-live` refusal says that nothing was delivered: the receiver
  keeps no record of it. `cancel` with its ids fails at its probe with
  `not-live` when the registration that they name has ended, and answers
  `not-found` while it is current. After a `busy` for a message id that the
  receiver still holds, `cancel` answers the state of the held message for
  the sender and the registration of that message, and `not-found` for
  another sender.

A failed call throws, so omp shows a tool error. omp keeps only the text of a
thrown error. A failed `handover` returns a result with `isError: true`
instead, so its `details` reach omp.

## Targets

`to` is a discovery selector: it matches against the current listing only.
One match can hold several registrations, and a listed entry can outlive its
registration. So the tool probes each match, the own registration of this
session too. It sends only when exactly one match answered and each other
match is proven ended. Only `ok` answers, and only `not-live` proves an end.
Each other outcome proves neither, so the call fails, lists the candidates,
and sends nothing.

`instance` takes only a full instance id and compares it exactly, so a
session title that equals an instance id cannot capture it. The tool looks
for the id in the listing, then among the entries that this process kept
(`known` of the transport). When the listing fails and no kept entry matches,
the call fails with the listing error, because no lookup proved that the
instance is absent. Then the tool probes that pair, as it probes each match
of `to`, before any request. `send`, `ask`, `cancel`, `handover`, a group
entry, and a send of the `/talk` views use this rule. A probe that proves the
end fails the call with
`talk: the instance <id> is not live (not-live). Nothing was sent.`, and each
other result that is not `ok` fails it with
`talk: the instance <id> did not answer a probe (<result>). Nothing was sent. Check that session, then run the action list again.`
The request goes to the exact pair, so a kept target that ended never reaches
a replacement.

When no match of `to` answered its probe and at least one match did not
prove its end, the refusal tells the model to check the listed sessions and
to run `list` again, because an `instance` of one of them fails at the same
probe. When one match or more answered, it tells the model to use `instance`
with one full instance id. When every match proved its end, the call fails
with `not-live` and gives neither advice.

`send` and `ask` take exactly one of `to`, `instance`, `group`, and
`folder`, and take `thread` only with `group` or `folder`. `handover` and
`cancel` take exactly one of `to` and `instance`. Each other action refuses
`group`, `folder`, and `thread`. `group` holds 1 to `MAX_GROUP_MEMBERS` (16)
entries. An entry with the form of a full instance id resolves as
`instance` does, and each other entry as `to` does. So `talk` reads an entry
of 16 lowercase hex digits as an instance id also when a session has that
name; to reach that session, the model uses its instance id. `thread` takes
a message id. A text field that is blank counts as a field that the call
did not give, so a blank `thread` starts a new thread. The one exception
is `folder`: a folder that is not empty counts as given, also one of only
white space, because a session can publish such a folder. An empty folder
is unset, so the `list` row of a session with an empty folder says that a
folder call cannot take it and names its `instance` id as the way.

## Messages and attachments

The receiving session shows each message as a custom message with versioned
`details` (the Schema in `cli/talk/tool/host.ts`). The text rules:

- Each message carries the trust line. A message can start a turn before the
  receiver reads the `talk` skill, so the trust rule comes with each message.
- The reply hint of an ask is conditional, because a peer cannot authorize an
  action.
- The head line of a handover presents a peer request, not an order.
- Peer metadata (a name, a folder, or a session id) shows as a literal: one
  code span on one line. So a peer cannot start a line or a row, or add
  Markdown structure. An error shows the `to` or `replyTo` value of the call
  as a literal too, because a model can copy a peer name into `to`.
- After the trust line and the optional note (the reply hint of an ask or
  the note of a reply) comes the line `Sent <ISO 8601 UTC time>.`. The time
  is the clock value of the sender. For a message that `talk` held, the line
  also gives the held time, in the form `less than 1 s`, `<n> s`, `<n> min`,
  or `<h> h <m> min`:
  `Sent <time>. talk held this message for <duration> before it gave it to this session.`
  `talk` adds the held time to the text of a queued message when it sends
  it. The details carry that time as `heldMs` and, for an aside, the
  `handoffId` of the handoff. The reply that ends a waiting ask shows the
  `Sent` line too.
- The details hold the sender name, the folder, and each attachment name in
  the one-line form that the text shows, and the session id of the sender
  as it came. They hold no cancel key.
- Each deliver body and reply body of this release carries the cancel key of
  its message: 79 bytes of JSON, which the message limit
  (`MAX_MESSAGE_BYTES`, 512 KiB) counts. So a message holds 79 bytes less
  text than one of a peer without cancel keys.
- A message of a group carries the group line after the trust line and the
  note, and before the `Sent` line:
  `Group thread <id>. The sender lists <n> sessions as its members, and talk did not check this list: <name> (instance <id>), ... When the user's instructions allow a message to each of these sessions, send to the other members with the talk tool: action "send", thread "<id>", and group, their instance ids.`
  The line lists every member, each name as a literal of at most 64
  characters. Like the reply hint of an ask, it is conditional, because a
  peer cannot authorize an action. The details hold the thread id and, for
  each member, the instance id and the name in the same one-line form.

Attachments are unverified data that the sender supplies. `talk` never reads
a file at either end, and a `file` block gives no instruction to open the
named file. The name comes from a peer. It can point at another checkout or
at a remote target that the receiving model's `read` tool opens without a
prompt. An automatic read must pass the receiving session's own tool
permissions, which an extension cannot evaluate before it touches the file.
A Windows path can also reach a network share and send the user's
credentials.

## Delivery

The binding that owns the target registration runs a synchronous guard and
calls `pi.sendMessage` in the same tick. So no session change lands between
the check and the send. A session id that differs while no transition is
pending is a change that the extension did not see: the binding answers
`not-live`, withdraws the registration, and registers the current session
id.

### Wake

Without `noWake`, the message goes out with `triggerTurn: true`, a request
for a turn that omp owns. `talk` sends no separate wake message. omp then
does one of these:

- On an idle TUI or RPC session, the message becomes the prompt of a new
  turn. omp first runs a usage preflight and drops the message when the
  preflight refuses.
- When another turn claims the session first, omp steers the message into
  that turn.
- An ACP session, whose extensions see `rpc` mode, holds the turn until its
  next client prompt.

To a busy session that stays open (`tui` or `rpc`), the message goes out as
an omp aside (`deliverAs: "aside"`), when the
[queue and busy rules](#queue-and-busy-rules) allow the handoff. omp
usually gives the aside to the model at a step boundary of the running turn,
normally the next one. It interrupts no tool call in flight, except that it
ends a running `wait`. `talk` cannot withdraw it after the handoff.

With `noWake`, the message goes out with `triggerTurn: false`, and only to a
session that is not busy.

### Confirmation

After the send, the binding watches the entries of the session for the
message id of a send, or for the handoff id of an aside, so an older entry
with the same message id confirms no aside. A send that is no aside has one
watch for each message id: a newer send with that id takes its place. It
reads omp's live list `getEntriesView()` where omp has it, and each read
inspects only the new entries. So a long watch does not copy or scan the
whole transcript at each check. The `getEntries()` fallback gives a new
array on each read, so there each read scans the whole transcript. The
watch reads the session each `WATCH_INTERVAL_MS` (10 ms) while a watch is
younger than `ANSWER_WAIT_MS` (1 s), and each `LATE_WATCH_INTERVAL_MS`
(250 ms) after that. A new send returns to the short interval. A watch that
sees neither the entry nor a session id change ends `unknown` after
`WATCH_LIMIT_MS`.

The request answers `delivered` or `not-live` when the watch ends so within
`ANSWER_WAIT_MS`, else `submitted`. No deadline proves an outcome: omp can
wait for deferred extension loading, refuse or hold a send, hold an aside
until a step boundary, or put the send into its steer queue, which a later
`/clear` drops without an event. The receiver keeps a bounded number of
outcomes for `cancel`. A dropped outcome reads `not-found`.

## Results

The outcome unions are in `cli/talk/tool/protocol.ts`. Two outcomes need
care:

- `queued`: `talk` holds the message outside the transcript, and `cancel`
  can withdraw it. The text `Queued:` names the causes: the target changes
  its session; the message has `noWake: true` and the target is busy; the
  messages that `talk` handed to omp for the target and that the session
  does not show yet leave no room for it, until enough room is free or the
  target is no longer busy; or an earlier message waits.
- `submitted`: `talk` handed the message to omp. The text `Submitted:` says
  that this confirms the handoff, not the delivery: omp normally gives a
  message to a session that works at a step boundary of its turn, but it can
  fold the message into the context or drop it when the session changes. It
  also says that `talk` can no longer withdraw it.

The text `Busy:` names the causes of a `busy` refusal: the session runs one
task and exits, the queue that `talk` holds for it is full, or it still holds
a message with this id. Only an ask can also read `busy` because the asks
that the session can answer reach their count or byte limit.

`cancel` matches the message id, the instance id, and the cancel key of the
message. The sender derives the key from a random secret of its omp process,
its session id, the instance id of the receiver, and the message id
(HMAC-SHA-256), and sends it in the body and in the `cancel`. So a key that
a `cancel` gives to another registration, such as a session that took the
name of the receiver, does not withdraw the message at the receiver. The
receiver compares the two keys in constant time. The handshake proves only
the secret of the target, so no connection proves the sender. So only the
session that sent a message can cancel it or read its outcome. A `cancel`
also carries `senderSessionId`, which a receiver without cancel keys
matches.

A group call returns one result for all copies. Its first line is
`Group thread <id>: <a> of <n> sessions acknowledged the message as accepted.`
(`the ask` for an ask). Then come one row for each member, in member order,
with its name, its instance id, one outcome word, and the message id of its
copy; the text of each outcome that a row holds, once; the cancel step of
each `Unknown` row; for an ask, when at least one row reads `Delivered`,
`Queued`, or `Submitted`, the sentence that the reply for each such row
comes later as a talk message with the line
`Reply to ask <message id of its row>.`, and that the model does not send
the ask again to these sessions; for an ask, when at least one row reads
another word,
the sentence that those sessions did not get the ask, or that talk does not
know it for an `Unknown` row, and that each of them can get a new ask with
its own call, after the cancel step of an `Unknown` row; and the line
`To continue this thread, use thread "<id>" with group, the instance ids of the rows.`
The outcome word is the acknowledged outcome (`Delivered`, `Queued`,
`Submitted`, `Busy`, `Not live`, or `No reply route`), or, for a request that
failed, the case of the next step of a send: `Not sent`, `Not delivered`,
`Not live`, or `Unknown`. `Unknown` means that the body went out and no
acknowledgement came, so the member can hold the copy. The call succeeds
when at least one member acknowledged its copy as accepted, and its details
hold the thread id and, for each member, the instance id, the message id,
and the outcome word. Else the call fails with the same text.

## Groups and threads

One `send` or `ask` call reaches a group, so an agent does not repeat one
text once for each session.

- Members. `group` names the sessions of the call. `folder` names every
  other live session whose folder, as the registry last published it,
  equals the value; it uses the value without one trailing slash only
  when no session has that exact folder. Each `list` row, the `status`
  line, and each failure text of a folder call that names a folder show it
  as a JSON string that names the folder exactly, in a code span, with a
  `\u` escape for U+007F to U+009F, U+2028, and U+2029; the model gives that
  string as the JSON value of `folder`. Such a failure text shows the value
  of the call. A failure before the folder resolution, such as a group ask
  with `wait: true`, and a group call that no member accepted, name no folder.
  The call resolves and probes every member before it sends anything. One
  entry that does not resolve,
  or one member or one session of the folder whose probe does not answer,
  fails the call with that entry or session, and nothing goes out. The call
  removes a member that it resolved twice, and the calling session. It fails
  when no member is left, or when more than 16 are left; for a folder, the
  text gives the number of its sessions and names lists of at most 16
  sessions as the way.
- Registration. A group call needs the talk registration of the calling
  session, which is a member of its thread. A session without one, such as a
  subagent session, cannot send to a group: no member could answer the
  group. It sends to each session with its own call.
- Copies. The call sends one deliver request to each member, all at the same
  time. Each copy has its own message id, so `cancel` and `reply` work for
  each copy as for one message. Each copy carries the same `thread`: the
  thread id, and as members the calling session and every member of the
  call. A failed request or a refusal of one member does not stop the
  others. `thread` continues a thread with its id; without it, the call makes
  a new id. The wire schema refuses a `thread` with fewer than 2 or more than
  17 members, or above `MAX_THREAD_BYTES` (8,192 bytes) of JSON.
- Answers. The group line names each member with its instance id, so one
  call with `thread` and `group` answers every other member. The list comes
  from the sender, and `talk` does not check it. A later call does not read
  its recipients from a kept member list: each recipient comes from the
  arguments of that call. The details of a message in the transcript of the
  receiver hold the thread of that copy.
- Asks. A group ask sends each copy as an ask without a wait. It does not
  wait, so `wait: true` fails before any send. A session that runs one task
  and exits cannot take the later replies, so its group ask fails before any
  send; it can send to the group, or ask each session with its own call. A
  reply to a group ask goes to the asker only.

## Handover

The `handover` action starts the handover flow of `/talk` (see
`cli/talk/docs/talk-ui.md`, "Handover") and waits until the flow ends. The user
reviews the summary and types the confirm code, so the agent cannot send a
handover alone.

The action needs `ctx.hasUI` as well as `ctx.ui.custom`. omp's no-op UI has
`custom`, but that `custom` never opens a view.

The end of a flow interrupts the promise of its send. So the result follows a
dispatch record outside that promise (`DispatchRecord` in
`cli/talk/tool/contracts.ts`), not what ended the flow. The client sets the write
state from the completion of the socket write, because Bun can return from
`socket.write` before it reports an error such as `EPIPE`. `cancelled` means
that nothing went out, so it carries no ids.

A host error can hold a path or provider diagnostics. So it goes only to a
local notice, and the tool result holds a fixed text. The result never holds
the summary or the note either.

## Queue and busy rules

A session is busy while a turn runs or while omp holds messages that wait.

- A message id that `talk` still holds, in its queue or as a reservation,
  answers `busy` in every mode, also behind a closed gate. The held message
  stays as it is.
- A closed gate queues the message in every mode.
- A busy session that stays open (`ctx.mode` is `tui` or `rpc`) gets a
  message that asks for a turn as an aside, when no queued message that asks
  for a turn is before it and a reservation is free. An RPC session, such as
  a Tern session, has no UI but stays open, so the same rule applies. A
  `noWake` message, a message behind a queued message that asks for a turn,
  and a message without a free reservation join the queue.
- A busy session that runs one task and exits (`print` or `json`) answers
  `busy`, unless the message is a reply that matches a waiter.
- A session that is not busy queues the message while its queue holds one.
- The queue of a registration has a count cap and a byte cap
  (`cli/talk/tool/delivery.ts`). So a peer cannot make the receiving process
  hold unbounded text while the session cannot take messages. A full queue
  answers `busy`. A queued message counts only the UTF-8 bytes of its text,
  so a message whose text fits passes the byte check of the queue. The
  session id of its sender, the reply address of an ask, and the thread of a
  group message are outside that count: each has its own length limit
  (`SessionId`, `MAX_THREAD_BYTES`), so the queue keeps at most
  `MAX_QUEUED_BYTES` of text and those limits for each of its
  `MAX_QUEUED_MESSAGES` messages. An ask can still read `busy` when the
  budget of the pending asks, which counts its
  reply address, is full (see [Ask](#ask)). The pending ask of a queued ask
  keeps the sender name and the folder in the one-line form that the text
  shows.

Each aside takes a reservation of one message and its bytes: the larger of
the UTF-8 bytes of the text that goes to omp, with its held time, and the
UTF-8 bytes of its body as JSON. It is under a handoff id that the receiver
makes and writes into the details. The reservations have the limits of the
queue: at most `MAX_QUEUED_MESSAGES` (64) messages and `MAX_QUEUED_BYTES`
(4 MiB). A reservation ends only when `talk` reads an entry with its handoff
id in the session of the binding, under any session id, or at a new session
(`/new`) whose after-event ends its hold. `talk` reads the new entries for
its reservations when it admits a message, at each try of the queue, in
`talk status`, in each read of a watch, and in each before-handler of a
transition. No watch outcome, no time limit, no value of a sender, and no
other session change ends it. It outlasts its registration, and it can
outlast its message (see [Known limits](#known-limits)).

Each try of the queue sends one message. To a session that is not busy, it
sends the first message. To a busy session that stays open, it sends the
first message that asks for a turn, as an aside, when a reservation is free;
a queued `noWake` message does not hold that message back. After a try that
sent a message, the next try runs with no delay while the queue holds more.
After a try that sent nothing, the next try runs after `QUEUE_RETRY_MS`. So
the messages that a transition held go out in one burst when the gate opens,
as far as reservations are free.

When the registration ends, the binding drops its queue, and each dropped
message reads `not-live`.

`talk status` shows `Queued messages: <count>`, one row for each queued
message (`- from <name>, sent <time>, held for <duration>`), and
`Handed to omp and not yet seen in the session: <count>`, the count of the
reservations.

## Transition hold

omp emits no event when a session transition settles. So the binding holds
messages from each before-event to its after-event.

- Each before-handler closes the gate and waits for the sends in flight,
  within `SEND_WAIT_MS`. A send is in flight while its watch runs. A
  before-handler of a branch or a fork (a switch whose reason is neither
  `new` nor `resume`) waits for every send in flight: omp carries a waiting
  aside into the new session id there. Each other before-handler waits only
  for sends that are no aside. The watch of an aside goes on across the
  transition and ends `delivered`, `not-live` on another session id, or
  `unknown`. A before-handler never cancels, so `talk` never vetoes a
  session change.
- An after-event removes a hold only when exactly one hold matches it, by
  kind and, where both carry them, by `reason` and session file. An
  after-event that matches two holds or none removes none.
- Each hold ends at the latest `HOLD_MS` after its handler returned, for
  example when a later handler cancelled the transition. That end is a bound,
  not proof that the transition settled.
- Held messages go out from a fresh task, never in the task of an
  after-event, because omp restores its snapshot after the after-hook.

## Asks and replies

### Ask

An ask carries a reply address. A main session uses its own registration. A
subagent session uses the registration of the nearest main session that it
descends from, through the agent map of the singleton. When no live reply
address exists, the ask fails at once and sends nothing. So a reply never
goes to an unrelated session of the process. A session has at most one
waiting ask. An ask that does not wait has no waiter, no timer, and no
periodic probe after its dispatch (the target resolution still probes), so
it does not count against that limit, and the asker keeps no record of
it: the model matches the reply by the ask id. An abort before its body write
ends the call at once with nothing sent, and an abort after the write changes
nothing. An ask needs a turn of the target for its reply, so it takes no
`noWake: true`.

The receiver gives each accepted ask a new random reply key and keeps the
ask as pending under it. The reply hint of its text and `details.askId`
show the key. No key goes to a second ask, so a reply by the key of an ask
that was answered, cancelled, expired, or ended finds no pending ask. A
reply to a key goes to the reply address of that ask and carries the
message id of that ask, so the asker matches it. The cancel, the end, the
reply, and the timeout of one ask end only its own pending ask.

The pending asks of a binding have the limits of the queue: at most
`MAX_QUEUED_MESSAGES` (64) asks and `MAX_QUEUED_BYTES` (4 MiB) of what they
keep: the one-line sender name and folder, the sender session id, the reply
address as JSON, and the preview. An ask past either limit gets `busy` before
the receiver keeps a record or a pending ask. A reply, a cancel, an expiry,
and the end of the registration free the room.

The pending asks of a registration end with it. So the waiter of a waiting
ask probes its target every `ASK_PROBE_INTERVAL_MS`, and a probe that proves
the end (`not-live`) ends the call with `not-live` before the ask timeout.

The waiter of a waiting ask starts before the ask goes out, so a fast reply
finds it. The receiver retains the route to the reply address before it
accepts the ask, so the reply needs no registry entry of the asker. A reply
or an abort ends a waiting ask also before the acknowledgement of the ask
arrives.

Each subagent binding beats from a managed timer. The sweep releases the
agent map entry of a binding that stopped its beat, because omp can close a
binding without `session_shutdown`. A suspended binding keeps its beat and
its entry, so a subagent that it starts after it resumes still finds its
ancestors.

### Reply

The deadline and the age of a pending ask use a monotonic clock, so a step
of the wall clock does not change an ask. Each pending ask belongs to the
registration that received it and ends with it. A successor session never
sees it and cannot answer it.

At the asker's process:

1. A reply that matches a waiter completes the waiting call at once, before
   the busy rules and without a transcript append.
2. Otherwise a reply to a subagent's ask reads `not-found` and is dropped. It
   never enters a main session.
3. Otherwise the reply reaches the main session as a message, under the
   delivery rules of a send. This is the path of an ask that did not wait,
   and of an ask whose wait ended by an abort.

When the reply address ended before the reply, the replier gets the result
of the transport, not a reroute.

A reply that finds no pending ask, by its key or as the only one, fails. Its
text says how an ask ends, and that a send answers the sender of an ended
ask when the action `list` shows that sender. The sender of an ask can be a
subagent session, which no send reaches.

## Session scope

### Registrations

Each main binding owns at most one registration. One process can hold
several main sessions, and two bindings can hold the same session id. Each
binding then owns its own registration. A subagent binding has the `talk`
tool but no registration, no timer, and no hold, so a subagent is never a
target.

An after-event that keeps the session id keeps the registration, its queue,
and its pending asks. An after-event that changes the id withdraws the old
registration and registers the new id once the gate is open.

### Activity check

The extension of a binding is active while `pi.getAllTools()` holds a
`talk_active` row with the `parameters` object of this binding and the
source path of its first `session_start`. omp resolves that path through the
current runner, so a suspended extension fails the check before omp removes
its rows. Another extension that replaces the public `talk` row does not
change the check. The factory cannot run the check, because
`getAllTools()` throws while omp loads the factory.

### Admission

The listener asks the singleton in the tick that it admits a request, so a
request never reaches an inactive binding or a changed session id. The
binding chooses the instance id before it calls `register`. So a request
for a registration that is still starting names the exact pair.

### Repair timer and sweep

Each main binding runs a managed timer (`ctx.setInterval`), which omp keeps
running while the extension is suspended. It repairs the registration and
publishes a new name or folder.

The singleton also runs a sweep that no binding owns: a raw `setInterval`
that is `unref`'d. It withdraws the registration of each binding that fails
its activity check. So the registration of a binding that omp closed while
the extension was suspended ends, also when no other binding remains and no
request comes.

## Known limits

omp emits no event when a session transition settles, and its events do not
name their transition. The [transition hold](#transition-hold) covers each
before-event to its after-event, or at most `HOLD_MS`. A message that goes
out while a transition is still unsettled can be lost from the live history
or from the transcript, stay only in the replaced transcript, or land in the
successor. Its result can then read `delivered`, `not-live`, or `submitted`
wrongly. The cases:

- A transition that outlasts `HOLD_MS`.
- Another extension's after-hook that waits for a task boundary.
- A send that is still unconfirmed when a before-handler stops waiting after
  `SEND_WAIT_MS`. An aside that still waits after the 20 s wait of a branch
  or a fork follows into the new session, and its outcome reads `not-live`.
- A send that omp defers past its task while it loads deferred extensions.
- A turn-requesting send that a transition overtakes after omp's usage
  preflight: omp checks the session generation only for a send that waits
  for a context replacement.
- An after-event that ends the hold of another transition. Tree events carry
  neither `reason` nor a session file. When the extension missed the
  before-event of a nested transition while it was suspended and resumed
  before its after-event, that after-event can match the outer transition's
  only hold and open the gate before the outer transition settles.

Other limits:

- A resume that rolls back after its `session_switch` already withdrew the
  old registration: its held messages read `not-live`, and the restored
  session registers again under a new instance id.
- A withdrawal blocks new requests and drops the queue that `talk` holds, but
  it cannot take back a payload that omp already has, for example one in its
  steer queue or its aside queue, or one whose usage preflight still runs.
  That payload can still land in the same transcript, and start a turn
  there, while `talk` is suspended or after the same session id registers
  again.
- A persistence move during an append reports `not-live`, while the sibling
  session keeps the message.
- A `/clear` drops queued steers without an event, so a `submitted` message
  can be lost.
- A message to an idle ACP peer waits for that peer's next client prompt. It
  reads `delivered` only when a prompt appends it within `ANSWER_WAIT_MS`,
  else `submitted`. A waiting ask to it can time out before the prompt comes.
- The asker keeps no record of an ask that did not wait. When the target
  never replies, or replies after its pending ask ended, no message comes,
  and nothing tells the asker that the ask ended.
- After the handoff, the delivery of an aside is omp's work, with no bound
  and no signal for `talk`. omp skips the aside poll of a boundary whose step
  took live steering. It folds the aside into the context in plan mode or
  after a user interrupt. It keeps the aside until the next client prompt in
  a session that defers turns. It drops the aside at a new session, at a
  switch that commits, and at a rewind. `Submitted:` confirms the handoff,
  not the delivery.
- A reservation whose message omp dropped stays until a new session that
  ends its hold, or until the omp process ends. The limits count messages
  and bytes, so such reservations can leave no room for a later message that
  asks for a turn, also after another reservation ended. That message waits
  in the queue until enough room is free or the session is not busy.
- A message can be withdrawn only from the omp process and the talk build
  that sent it. After an omp restart or a load of another talk build, the
  sender derives other keys, and its `cancel` reads `not-found`: the receiver
  found no message with this id and this cancel key. That text does not say
  whether the message is still queued.
- A message from a peer without cancel keys, such as release 0.41.0, carries
  no key, so no `cancel` withdraws it at a receiver with cancel keys. A
  receiver without cancel keys still matches the session id of the sender.
- A folder call compares the folder that the registry last published for
  each session. A session publishes its entry again after a change of its
  folder, in its repair timer, so for a short time a folder call can miss a
  session that just entered the folder, or reach one that just left it. The
  result names each member that got a copy.
- A member whose omp process loaded a talk bundle without groups accepts its
  copy, counts as acknowledged in the result, and shows the message without
  the group line and without the group in its details. The sender cannot
  read the bundle of a member.
- A reply to a group ask goes to the asker only. The other members see it
  only when the asker or a member sends it to the group.
