# talk UI

The `talk` extension gives an interactive omp session a `/talk` command, the
shortcut `alt+t`, views to list sessions, write a message, and confirm its
destination, a card for each talk message, and handover. This document gives
their design, the reasons for their rules, and the known limits. The `talk`
tool, the delivery of a message, and the results are in
`cli/talk/docs/talk-tool.md`. The transport is in `cli/talk/docs/talk-transport.md`.

## Contents

- [Modes](#modes)
- [The /talk command](#the-talk-command)
- [Flows](#flows)
- [List view](#list-view)
- [Compose view](#compose-view)
- [Confirm view](#confirm-view)
- [Shortcut](#shortcut)
- [Message cards](#message-cards)
- [Handover](#handover)
- [UI host probe](#ui-host-probe)
- [Known limits](#known-limits)

## Modes

The views work only when `ctx.mode` is `tui`: omp in a terminal, or omp in a
Tern pane. Tern runs omp in TUI mode and draws its UI over the Tern Surface
Protocol, so the views show natively there. In the other modes, `/talk` and
`alt+t` open no view and show a notice. The `talk` tool works in every mode,
except its `handover` action, which starts a flow.

## The /talk command

The word `handover` as the first word always starts the handover
sub-command, and the rest of the text is the target. Every other text is one
target, so a session name with spaces works. A session whose name starts
with the word `handover` gets a message from the list, or by its session id
or a session id prefix.

A target resolves with the rules of the tool field `to` (see
`cli/talk/docs/talk-tool.md`, "Targets"). It resolves to exactly one registration
pair before a view opens or a side turn starts.

### Completion

omp asks for completions synchronously and gives no context. So the
completion reads a snapshot: the names of the last listing of the binding.
When two listings overlap, only the one that started last refreshes it. The
completion leaves out a name whose first word is `handover`, because `/talk`
would read it as the sub-command.

## Flows

A flow is one run of `/talk`, of `alt+t`, or of the `handover` action of the
`talk` tool: a listing or a target resolution, the views, and at most one
send. Each binding has one flow slot. A new flow from the command or the
shortcut ends the open one. The `handover` action never ends an open flow:
it refuses while one is open.

A flow belongs to the session id of the context that started it. It ends
when its tool call is aborted, at the before-event of each session
transition, at `session_clear` and `session_shutdown` of the binding, and
when the session id of its context changes. An ended flow aborts its pending
step, closes its open view, mounts no other view, sends nothing, and shows
no notice.

Each transport call of a flow runs with the `AbortSignal` of the flow. Right
before each transport call, the flow checks that it did not end and that its
session id did not change. The client runs the same check once more after
the handshake, right before it writes the request body, because omp can move
the transcript to a new session id without a transition event, also while
the handshake runs. A request whose body already went out can reach the
peer. The flow does not say that it was withdrawn.

Each view is an overlay, so no other dialog of omp replaces it in the editor
slot. When omp closed the overlay without `done`, the next check of the flow
ends the view as a cancel.

A key that leads to the next talk view settles the view, but the view stays
shown and focused until the factory of the next view runs. omp mounts an
overlay a microtask after `ctx.ui.custom`, so a key that omp dispatched in
between would otherwise reach the composer. A settled view consumes every
key: `escape` and `alt+t` end the flow at once, and every other key does
nothing. A settled compose field or review field also ignores each late
paste and edit, also an edit that Tern reports to it. So the text that the
confirm view shows and that the flow sends is the text at the key. The
settled view closes inside the factory of the next view, before omp opens
the next overlay, because omp gives the focus back to the node that was
focused when an overlay opened. When that node is gone, omp gives the focus
to its composer. A key that ends the flow aborts the flow signal before the
view closes, so a pending step stops at once.

The command handler awaits its flow, because omp awaits a command handler
without a deadline. The shortcut handler starts its flow and returns,
because no omp source states the deadline of a shortcut handler.

### Destination

Each list row and each resolved target maps to one registration pair. The
send goes to that pair through the `instance` path of the tool, never by
name again. Before it sends, the flow lists the registry once more and probes
the pair. So a peer that ended while a view was open gets nothing, and a
session that took over its name gets nothing. A handover whose confirmed send
is refused before its body goes out gives that refusal as its tool result,
with the outcome and the instance id. A refusal that holds a host error gives
a fixed text there, and the error goes only to the notice.

Every peer string passes the cleaners of `cli/talk/tool/attachments.ts`
before it reaches a node.

## List view

The list view opens only after the listing and its probes. With
`size: "screen"`, omp does not turn the picker into the bounded sheet of
Tern, and Tern lays out and scrolls the list itself. The view sends nothing.
It selects a pair.

### Size guard

When the pane is too small for the list, the view shows no list and asks for
a larger pane. The picker cannot draw such a request: omp clips a frame that
does not fit, and no row of it can hold a whole request. So the flow shows a
resize view in place of the list. An undersized frame never reads as an
empty registry.

The resize view is a full-screen overlay whose root is one `text` node.
omp's bare sheet centers a single child vertically, so the request is the
middle row of the screen, and the only row of a one-row pane. The view shows
the longest cue that fits the width, and no word is cut. A pane too narrow
for a word shows a symbol:

- The `unicode` and `nerd` presets show `⤢` (U+2922), the expand symbol of
  omp. Its East Asian Width is neutral, so it takes one cell also in a
  terminal that draws ambiguous characters wide. The nerd glyph of the same
  symbol is a private-use character, whose width is ambiguous, so the view
  does not use it.
- The `ascii` preset is for terminals and fonts that show only ASCII, and omp
  gives it no expand glyph. So the view uses ASCII arrows and the ASCII
  expand glyph of omp.

When the list fits again, the resize view stays open and focused while the
flow lists the registry again. So no key reaches the composer of omp between
the warning and the list. The list then shows the fresh rows and keeps the
selection of the operator while that pair is still listed. Enter and `h`
never act on a list that does not fit.

## Compose view

The compose field holds one line and has no prompt. omp scrolls an `input`
without the width of its prompt, so a prompt can hide the caret of a long
text. The placeholder names the destination. omp draws the placeholder only
when one more cell stays free after the caret, so the view picks the longest
form that fits. Each edit passes `safeMultiline`, and then each line feed
becomes a space, so the one-line field shows the whole text that the view
sends.

## Confirm view

No text leaves through a view before the operator confirms the destination
in the confirm view. Its first row names the full instance id and the
confirm code. When that row does not fit the width, the view shows no code
and takes no key that sends.

### Confirm code

Each confirm view draws a fresh code of two different random lowercase
letters, never the last code of the binding. Only the two letters, typed in
order as two separate key presses, send. A repeat, a paste, a key after a
paste, or any other key clears the typed letters.

The reasons:

- The operator must read the row that names the full instance id to know
  the code.
- The two letters are different, so a held key cannot send: the legacy key
  decoder reports each repeated byte as a press.
- A new code each time stops a typed habit from a last confirm.

The view cannot tell a paste that the terminal does not bracket from
typing, because it arrives as separate key presses.

## Shortcut

`alt+t` opens the list view, as `/talk` does. While a `/talk` view is open,
the view gets `alt+t` and the shortcut does not fire: each view then closes
or ends the flow. `pi.getShortcutConflict` throws while omp loads the
factory, so the binding checks for a conflict at `session_start` and warns
once.

## Message cards

The card reads the versioned `details` of the message (the Schema in
`cli/talk/tool/host.ts`). The `content` text stays as the tool writes it, so
the model reads the same text. The card head reads
`talk <kind> from <name> · <folder> · <YYYY-MM-DD HH:MM>`, with the local
date and time of the send, and ends with ` · held <duration>` for a message
that talk held. Under the head come the note of an ask or a reply, then, for
a message of a group, one dim line `Group thread <id>: <names>` with the
thread id and each member name of the details as a literal. Only the card
draws this line with a colon: the group line of the message text has a
period after the id. The card leaves out the head line, the trust line, the
group line of the text, and the `Sent` line, and shows no attachment
content. It passes each shown line
through `oneLine`, so a peer cannot send a control character to the
terminal. A collapsed card cleans only the lines that it shows. When the
details do not decode, omp draws its default card with the text.

## Handover

`/talk handover <target>`, Enter in the handover-mode list, `h` in a list,
and the `handover` action of the `talk` tool start a handover. A side turn
writes a summary of this session's work. The operator reviews and edits it
locally, confirms the destination, and the approved text goes to the target
with a request for a turn there.

### Side turn

The flow calls `ctx.runEphemeralTurn` with the template (`HANDOVER_PROMPT`)
and the signal of the flow. omp runs the side turn with the current model on
a copy of the conversation. The side turn appends nothing to the session,
can run during a main turn, and discards each tool call. omp cuts a long
reply and marks the cut.

A waiting view holds the focus while the side turn runs, so no key reaches
the composer of omp. `escape` and `alt+t` end the flow. The flow checks its
signal and its session id before it mounts the review.

### Review

The review is a full-screen `editor` overlay. The reply of the side turn is
model text, so the review cleans it with `safeMultiline`, and each edit
passes the same cleaner. So the send carries exactly the text of the
review. A reply that is empty after the cleaner opens no review. When omp
cut the reply, the review replaces omp's cut mark with a line that names
the cut.

### Send

After the confirm code, the flow sends the reviewed text to the exact pair
as a `deliver` request with `kind: "handover"` and a wake. The wake is a
request, not a promise: for a busy interactive receiver, talk hands the
message to omp, which usually gives it to the running turn at a step
boundary, or talk queues it under the rules of
`cli/talk/docs/talk-tool.md`, "Queue and busy rules". `kind` is a field of
the deliver body and of `details`, not a tool field. An ask is never a
handover.

While the send runs, a waiting view holds the focus. `escape` ends the flow:
a send whose body did not go out sends nothing, and a body that went out can
reach the peer.

### Agent-started handover

The `handover` action runs this flow for the one pair that its `to` or
`instance` resolves to. The views, the confirm code, and the send are the
ones above. The differences:

- The flow shows no start notice, because omp shows a notice that a tool
  call posts only after the call ends. The waiting view of the side turn
  names the agent and the target instead. Its start always reads the origin
  and the instance id, so a row that the pane cuts still shows them.
- The review mounts only after omp drew the waiting view once, so the line
  that names the agent had a frame even when the side turn ends at once.
- The review holds the `message` of the call as a note, then the draft. The
  note does not change the template, but the side-turn model sees it,
  because omp copies the pending tool call with its arguments into the
  side-turn request. The user approves only what goes to the peer.
- The first row of the confirm view names the agent. The view draws that row
  in full or takes no code, so the user always sees at the approval that the
  agent started the handover.
- Right before the send, the flow checks that the pair is not a
  registration of this binding, the published one that is not attached yet
  included. The client asks the same check right before the body write.
- `escape` in the confirm view returns to the review with the text kept, and
  the tool call still waits.

`cli/talk/docs/talk-tool.md`, "Handover", gives the tool result.

### Privacy

A `/talk` flow calls only two methods of `ctx.ui`: `custom` and `notify`. In
TUI mode both stay local, while omp sends `select`, `editor`, `approve`,
`askDialog`, and `formDialog` to a Collab guest, and the first answer wins
for the first three. So the list, the draft, and the confirm code never
reach a guest, and a guest cannot approve a send.

## UI host probe

omp supplies `@oh-my-pi/pi-tui` at run time, so the factory loads it with
literal dynamic imports (`cli/talk/ui/host.ts`), the only form that the build
allows. An older omp has a `@oh-my-pi/pi-tui` with another component API, so
the probe checks the exports and not only the module. The declarations in
`cli/talk/types/` cover only the host exports that talk probes and calls,
so no host package is installed.

## Known limits

- RPC and ACP clients get no views. They can use the `talk` tool, but not
  its `handover` action, which refuses.
- An ACP client does not see a notice that talk shows with `ctx.ui.notify`:
  ACP writes `notify` only to a debug log. This includes the notice of
  [Modes](#modes) and the shortcut warning.
- omp documents message renderers only for the interactive UI. How an RPC or
  ACP client shows a talk message is unknown. The `content` text stays as
  the tool writes it.
- The pseudo-terminal flow of the verify skill (`omp-smoke.ts talk-ui`) runs
  on Linux in a terminal. No check ran the views on macOS or in a Tern pane.
- The completion reads the snapshot of the last listing, so it can offer a
  name that ended or miss a new one. The list view and the send check the
  registry again.
- The list does not refresh while it is open. A row that ended while the
  view was open reads `not-live` at the send.
- The compose view holds one line and no attachments. Use the `talk` tool for
  attachments, and handover for a long text.
- The confirm code does not prove that omp drew the row with the instance id.
- omp cuts a long side-turn reply. The template asks for less, but a model
  can write more. The review then names the cut.
