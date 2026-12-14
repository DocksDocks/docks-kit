# talk tool

The `talk` extension gives each live omp session the tool `talk`. With it, a
session lists the other live sessions, sends them messages, asks a question
and waits for the reply, and answers the asks of other sessions. This
document gives the model of the tool and of the delivery of a message, the
reasons for its rules, and the known limits. The transport is in
`cli/talk/docs/talk-transport.md`. The `/talk` command, the views, the message
cards, and handover are in `cli/talk/docs/talk-ui.md`.

## Contents

- [Load](#load)
- [The tool](#the-tool)
- [Targets](#targets)
- [Messages and attachments](#messages-and-attachments)
- [Delivery](#delivery)
- [Results](#results)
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

The hidden marker tool `talk_active` exists only for the
[activity check](#activity-check).

The `/talk` views use the listing, the resolver, and the send of the tool
(`listSessions`, `resolveTarget`, and `sendTo` in `cli/talk/tool/tool.ts`).
So a view gives the same results, ids, and errors as the tool.

Once the body of a request went out, every result names the message id and
the instance id, also a failure. The target can hold the message, so the
model must be able to `cancel` it with `instance` and `messageId`, also after
the peer renamed itself. The result text owns the next step, and the write
state of the body (`RequestTrace`) decides it:

- No body write: "Nothing was sent", with no cancel step. This also covers a
  request that failed in its handshake and an ask whose reply address changed
  before it went out.
- A failed body write, or an `unknown-kind` answer: "Nothing was delivered".
- A body that went out, and then `timeout`, `unreachable`, an answer that does
  not decode, or a rejection of the transport: the text tells the model to run
  `cancel` with both ids and to send the message again only after a
  `Cancelled` result. `submitted`, `delivered`, and `unknown` prove no
  withdrawal.
- A transport `not-live` after the body: no step, because the registration
  ended and `cancel` reads `not-live` too.
- An ask that ends by timeout, abort, or probe: once its waiter settled, its
  request writes no body. The waiter guards the write through `beforeBody`,
  the hook that the `/talk` views use too. When the write was allowed before
  the end, the text gives the cancel step; else it says that nothing was sent.
- A `busy` or `not-live` refusal says that nothing was delivered: the receiver
  keeps no record of it, so `cancel` would answer `not-found`.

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
instance is absent. The request itself proves liveness, so a request to a
kept target that ended never reaches a replacement.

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

### Confirmation

After the send, the binding watches the entries of the session for the
message id. It reads omp's live list `getEntriesView()` where omp has it,
and each read inspects only the new entries. So a long watch does not copy or
scan the whole transcript at each check. The `getEntries()` fallback gives a
new array on each read, so there each read scans the whole transcript.

The request answers `delivered` or `not-live` when the watch ends so within
`ANSWER_WAIT_MS`, else `submitted`. No deadline proves an outcome: omp can
wait for deferred extension loading, refuse or hold a send, or put the send
into its steer queue, which a later `/clear` drops without an event. The
receiver keeps a bounded number of outcomes for `cancel`. A dropped outcome
reads `not-found`.

## Results

The outcome unions are in `cli/talk/tool/protocol.ts`. Two outcomes need
care:

- `queued`: `talk` holds the message outside the transcript, and `cancel`
  can withdraw it.
- `submitted`: `talk` handed the message to omp. This is no proof that omp
  still holds it, and `talk` can no longer withdraw it.

`cancel` matches the message id, the instance id, and the session id of the
sender. So a session can only cancel or read the messages that it sent.

## Handover

The `handover` action starts the handover flow of `/talk` (see
`cli/talk/docs/talk-ui.md`, "Handover") and waits until the flow ends. The user
reviews the summary and types the confirm code, so the agent cannot send a
handover alone.

The action needs `ctx.hasUI` as well as `ctx.ui.custom`. omp's no-op UI has
`custom`, but that `custom` never opens a view.

The end of a flow interrupts the promise of its send. So the result follows a
dispatch record outside that promise (`DispatchRecord` in
`cli/talk/tool/tool.ts`), not what ended the flow. The client sets the write
state from the completion of the socket write, because Bun can return from
`socket.write` before it reports an error such as `EPIPE`. `cancelled` means
that nothing went out, so it carries no ids.

A host error can hold a path or provider diagnostics. So it goes only to a
local notice, and the tool result holds a fixed text. The result never holds
the summary or the note either.

## Queue and busy rules

- A busy session that stays open (`ctx.mode` is `tui` or `rpc`) queues the
  message. An RPC session, such as a Tern session, has no UI but stays open,
  so it queues too.
- A busy session that runs one task and exits (`print` or `json`) answers
  `busy`, unless the message is a reply that matches a waiter.
- A closed gate queues the message in every mode.
- The queue of a registration has a count cap and a byte cap
  (`cli/talk/tool/delivery.ts`). So a peer cannot make the receiving process
  hold unbounded text while the session cannot take messages. A full queue
  answers `busy`.

When the registration ends, the binding drops its queue, and each dropped
message reads `not-live`.

## Transition hold

omp emits no event when a session transition settles. So the binding holds
messages from each before-event to its after-event.

- Each before-handler closes the gate and waits until no send is in flight,
  within `SEND_WAIT_MS`. It never cancels, so `talk` never vetoes a session
  change.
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
waiting ask. An ask needs a turn of the target for its reply, so it takes no
`noWake: true`.

The pending asks of a registration end with it. So the waiter probes its
target every `ASK_PROBE_INTERVAL_MS`, and a probe that proves the end
(`not-live`) ends the call with `not-live` before the ask timeout.

The waiter starts before the ask goes out, so a fast reply finds it. The
receiver retains the route to the reply address before it accepts the ask,
so the reply needs no registry entry of the asker. A reply or an abort ends
the call also before the acknowledgement of the ask arrives.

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
   delivery rules of a send.

When the reply address ended before the reply, the replier gets the result
of the transport, not a reroute.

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
  `SEND_WAIT_MS`.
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
  steer queue or one whose usage preflight still runs. That payload can still
  land in the same transcript, and start a turn there, while `talk` is
  suspended or after the same session id registers again.
- A persistence move during an append reports `not-live`, while the sibling
  session keeps the message.
- A `/clear` drops queued steers without an event, so a `submitted` message
  can be lost.
- A message to an idle ACP peer waits for that peer's next client prompt. It
  reads `delivered` only when a prompt appends it within `ANSWER_WAIT_MS`,
  else `submitted`. An ask to it can time out before the prompt comes.
