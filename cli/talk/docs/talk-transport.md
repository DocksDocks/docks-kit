# talk transport

`talk` lets live omp sessions send messages to each other without a broker.
This document gives the design of its build, its registry, and its
transport, the reasons for its rules, and the known limits. The source lives
in `cli/talk/`, outside the npm `files` list.

## Build

`bun cli/scripts/build-talk.ts` bundles the source into
`SoT/.omp/plugin/extensions/talk.js`, the file that the kit plugin ships.
After a change under `cli/talk/`, run `bun run regen`: it runs the build.

The bundle starts with the complete license text of the ported pi-intercom
source and of each package that adds code, so each copy of `talk.js` carries
the notices that the licenses require. The build fails when such a package
has no license file.

The build keeps `@oh-my-pi/*` external, because omp supplies those modules at
run time. It allows a host module only as a dynamic `import` of one string
literal. The check is a lexer, not a parser. It does not see a loader that
the code reaches through another name, such as `const load = require` or
`import.meta["require"]`, or a loader name written with escapes, such as
`requ\u0069re`. It can also read an unusual construct of the emitted code
wrongly.

The build replaces `talk.js` through a temporary file and a rename, so it
never writes through a link at that name. It follows a link in the path of
the output folder, so give a folder that you own.

## Registry folder

Each live main session has one entry in the registry folder of the user
(`cli/talk/transport/folder.ts`). Only tests and verify flows set
`DOCKS_KIT_TALK_DIR`. It is no user setting.

### Threat model

`talk` protects the entries against another local account without root or
Administrators rights. A rule that the user or root sets, such as an ACL or
a link onto shared storage, is the user's choice, and `talk` does not change
it on an existing object. One exception: on macOS, `talk` runs `chmod -N` on
a registry folder that it creates, which clears the ACL entries that the new
folder inherited from its parent. Existing objects and the ACLs of ancestor
folders stay unchanged.

### Names

`talk` creates, replaces, refreshes, and removes only its own entry, socket,
and temporary file names, directly in the registry folder. omp's daemon
files never match these names, so a user who points `OMP_DAEMON_DIR` at the
talk folder keeps omp's files intact. Each registration gets a new random
instance id, so a session that registers again after a withdrawal is a new
target.

### Trust rules (POSIX)

Before each secret read and each secret write, `talk` checks the path again:

- Each ancestor must belong to the user or root and must not be writable by
  others, except a sticky folder. The walk checks each link hop.
- The registry folder must be a real folder of the user with mode 0700. On
  macOS, it must show no ACL entry. This check is defense in depth, not a
  proof.
- A folder that fails the check after `talk` created it is removed only while
  it is empty.
- An entry file is published through an exclusive, no-follow open of a
  temporary name and a rename. `talk` sets the mode with `fchmod` after the
  open, because the umask can narrow the open mode.
- A client skips any object other than a regular file without an open, so a
  FIFO or a device cannot block the read. After the open, `fstat` must show
  the same regular file of the user with mode exactly 0600.
- An entry file has a size cap, which a read checks before it reads.

A request whose entry lookup fails a check gets `unreachable` with the
reason, not `not-found`.

### Windows

Each entry file holds only a DPAPI blob that seals the whole entry for the
current user. Another account can neither read nor forge the secret, the
endpoint, or the process id. Every command that `talk` starts has a
deadline.

## Endpoints

On Linux and macOS, each omp process listens on one Unix socket with a fresh
name for each bind. Bun binds without a mode, so the umask and, on Linux, a
default ACL of the folder decide the bits of the socket. A client needs write
permission on the socket to connect. `talk` never changes the mode of a
socket. After each bind, the listener checks the owner write bit, and when
the check fails, registration fails. So a umask or a default ACL that removes
owner write prevents registration.

On Windows, the listener uses TCP on `127.0.0.1` with a port that the system
picks. The listener keeps its port across a repair, so a kept endpoint stays
valid.

## Protocol

- Frames: a length header, then UTF-8 JSON. A frame above the cap closes the
  connection.
- Handshake: each side proves the registration secret with an HMAC over its
  role, both nonces, the instance id, and the session id, and compares in
  constant time. The secret never crosses the connection. A listener answers
  `ended` for a registration that it served and that ended, after the full
  proof. So a `not-live` or `ended` answer is authenticated.
- The listener caps the connections before `ready` and the time to the end of
  the handshake, so an unauthenticated client cannot hold it.
- Admission: the listener asks the `admit` hook in the tick that it admits a
  request for a registration, `ping` included. A refusal answers `not-live`
  and withdraws the registration.

### Registrations

One listener can hold several live registrations of one session id. Each
registration has its own instance id, secret, and entry. Requests and
withdrawals address a registration by its pair: the instance id and the
session id. `register` takes an optional instance id, so the caller knows the
exact pair before the entry is published.

A session id has at most 256 UTF-16 code units (`MAX_SESSION_ID_LENGTH` in
`cli/talk/transport/handshake.ts`). A `hello`, an entry, or a body with a
longer session id does not decode, and `register` refuses it. omp writes
session ids of 36 characters.

`update` publishes a live registration again with a new name and folder and
the same identity, so an entry that a client kept still reaches it.

### Withdrawal

The listener first marks the registration ended and answers each request
that it holds for it with `not-live`. Then it removes the entry file. A
failed removal stays pending, and each repair pass retries it. The listener
keeps the ids and secrets of the last `KEPT_ENDED_REGISTRATIONS`
registrations that ended, so it can still prove their end. Past that count,
it forgets the registration that ended first, never one whose entry removal
is pending. It counts again after each withdrawal and after each repair pass
that completes a pending removal. A request for a forgotten registration
fails the handshake and reads `unreachable`.

### Routes

A client keeps the entries of the last `KEPT_ENTRIES` targets that it listed,
retained, or reached, so a missing entry file alone does not stop a send. It
forgets the oldest entry first; a request for a forgotten pair reads the entry
file again. A request tries these routes for the pair:

1. The kept-endpoint route: the kept endpoint first. When that socket is
   missing or refuses the connection, the client reads the entry file of the
   pair once more and dials its endpoint when it changed.
2. On POSIX, each other socket in the folder whose name carries the process id
   of the kept entry. These routes need no live entry, so a listener that
   withdrew its last registration and then bound a new socket still gives its
   proof of the end.

Only the first connection that completes the mutual proof sends the request
body, and then every other route stops. The client never retries after it
sent the body. When every route ends without the proof, the request gives the
result of the kept-endpoint route. A socket that the client found by its
process id alone never replaces that result.

A process counts as not alive only when `process.kill(pid, 0)` fails with
`ESRCH`.

An entry can hold `processStart`, a start token of the process that wrote
it, which no clock step changes:

- Linux: the boot id (`/proc/sys/kernel/random/boot_id`) and the start time
  field of `/proc/<pid>/stat`, in clock ticks since boot. The parser reads
  the fields after the last `)`, because the command name can hold spaces and
  parentheses.
- macOS: `ps -o lstart=` with `LC_ALL=C` and `TZ=UTC0`. It prints the start
  time that the kernel records once at fork (`p_start`).
- Windows: no token.

When every route of a request finds the endpoint missing or refusing while
the process id is alive, and the entry has a token, the client reads the
token of the process that holds the process id now. A different token reads
`not-live`. Every other case reads `unreachable`. Release 0.39.0 ignores the
unknown key when it reads an entry, and it writes only its own entries.

### Dial slots

Every connection to one target process takes one dial slot
(`DIAL_SLOTS`) from its connect to its close, whoever opens it. So this
process never holds more than `DIAL_SLOTS` of the connections that a
listener admits before `ready`.

### Pruning

A listing removes an entry and its socket only when the entry decoded, its
endpoint is missing or refuses the connection, and its process id is not
alive. A timeout, `EACCES`, `EMFILE`, or a failed handshake never prunes.

On POSIX, a listing also removes a socket file that no decoded entry names,
when the process id in its name is not alive and its connect attempt is
refused. So a socket of a live process stays, also one that a starting
process bound and does not listen on yet. omp can exit on a signal without an
exit hook, so this rule removes the socket that such a process left.

### Repair

Each repair pass checks each entry of the listener on its own, so one failed
entry does not stop the others. It publishes a missing or changed entry
again, creates a missing registry folder again, and binds a new socket when
its socket went away. On POSIX, the listener also refreshes the times of its
entry files at an interval, so cleanup by age keeps them.

## Known limits

- Cleanup by age can remove an entry once its process has been stopped
  longer than the system's age less the refresh interval
  (`TRANSPORT_DEFAULTS`). The system age is 10 days on systemd. When the
  process continues, the next repair pass publishes the entry again.
- A client tells a reused process id from the target only when the entry has
  a token and the token of the current process can be read. Without one (an
  entry of an older build, Windows, another system, or an unreadable token)
  it reports `unreachable`, not `not-live`. The macOS token has a resolution
  of one second, so a process that takes the process id within the second in
  which the owner started reads as the owner. A reused process id also makes
  a process-id route dial the sockets of another process. Those dials fail
  the proof and change no result.
- A listing prunes an entry only when its process id is not alive. So the
  entry of a crashed session whose process id another process took stays in
  the folder until that process ends. Its probe reads `not-live`, so `list`
  omits it and `to` does not count it.
- A registry that the user shares between computers or PID namespaces lets
  one peer prune the live entry of another. The repair of the target
  publishes it again.
