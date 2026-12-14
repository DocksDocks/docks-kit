/// <reference types="bun" />

// A talk peer for the spawned-Bun transport test (#249 E9). It imports the
// built bundle (argv[2]), runs the transport, and answers JSON lines on stdin:
// `{ "id": n, "op": "...", ... }` -> `{ "id": n, "ok": true, "value": ... }` or
// `{ "id": n, "ok": false, "tag": ..., "outcome": ..., "reason": ... }`.
// It prints `{ "ready": true, ... }` once the transport runs.
// Ops: register, update, withdraw, list, request, probe, retain, known,
// refuse (the admission hook refuses that target from now on), status,
// dispose (ends the transport, the process stays), exit.
// Request kinds: `echo` answers its body, `whoami` answers the pair of the
// registration that received it, `wait` never answers, and `die` fails with
// a defect.
// Environment: `TALK_PEER_REPAIR_MS` sets the repair interval (default 1000),
// and `TALK_PEER_HANDSHAKE_MS` the handshake deadline (default: the transport's).

import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { Effect, ManagedRuntime, Predicate, type Schema } from "effect";

import type * as Talk from "../../../talk/index";

const bundle = process.argv[2];
if (bundle === undefined) throw new Error("usage: bun peer.ts <talk.js>");
// The bundle path comes from argv, so a static import cannot name it.
const talk = (await import(pathToFileURL(bundle).href)) as typeof Talk;

const repairIntervalMs = Number(process.env["TALK_PEER_REPAIR_MS"] ?? "1000");
const handshake = process.env["TALK_PEER_HANDSHAKE_MS"];
// The targets that the admission hook refuses, by `<instance id>/<session id>`.
const refused = new Set<string>();
const pairKey = (pair: Talk.Target): string => `${pair.instanceId}/${pair.sessionId}`;
const runtime = ManagedRuntime.make(
  talk.TalkTransport.layer({
    repairIntervalMs,
    handshakeTimeoutMs: handshake === undefined ? undefined : Number(handshake),
    admit: (registration) => !refused.has(pairKey(registration)),
  }),
);
const { TalkTransport } = talk;

const print = (line: unknown): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

interface Command {
  readonly id: number;
  readonly op: string;
  readonly sessionId?: string;
  readonly name?: string;
  readonly cwd?: string;
  readonly instanceId?: string;
  readonly target?: Talk.Target;
  readonly kind?: string;
  readonly body?: Schema.Json;
  readonly timeoutMs?: number;
}

const run = <A, E>(effect: Effect.Effect<A, E, Talk.TalkTransport>): Promise<A> =>
  runtime.runPromise(effect);

const target = (command: Command): Talk.Target => {
  if (command.target === undefined) throw new Error(`${command.op} needs a target`);
  return command.target;
};

async function perform(command: Command): Promise<unknown> {
  switch (command.op) {
    case "register": {
      const { sessionId } = command;
      if (sessionId === undefined) throw new Error("register needs a sessionId");
      return run(
        TalkTransport.use((transport) =>
          transport.register({ sessionId, name: command.name ?? "peer", cwd: process.cwd() }),
        ),
      );
    }
    case "update":
      return run(
        TalkTransport.use((transport) =>
          transport.update(target(command), {
            name: command.name ?? "peer",
            cwd: command.cwd ?? process.cwd(),
          }),
        ),
      );
    case "retain":
      return run(TalkTransport.use((transport) => transport.retain(target(command))));
    case "known": {
      const { instanceId } = command;
      if (instanceId === undefined) throw new Error("known needs an instanceId");
      const pair = await run(TalkTransport.use((transport) => transport.known(instanceId)));
      return pair._tag === "Some" ? pair.value : null;
    }
    case "refuse":
      refused.add(pairKey(target(command)));
      return null;
    case "withdraw":
      return run(TalkTransport.use((transport) => transport.withdraw(target(command))));
    case "list":
      return run(TalkTransport.use((transport) => transport.list));
    case "request":
      return run(
        TalkTransport.use((transport) =>
          transport.request(
            target(command),
            command.kind ?? "echo",
            command.body ?? null,
            command.timeoutMs,
          ),
        ),
      );
    case "probe":
      // A batch of one target: the failure of that target fails the op.
      return run(
        TalkTransport.use((transport) =>
          Effect.flatMap(transport.probeAll([target(command)]), ([result]) =>
            result === undefined
              ? Effect.die(new Error("probeAll gave no result"))
              : Effect.fromResult(result),
          ),
        ),
      );
    case "status":
      return run(TalkTransport.use((transport) => transport.status));
    case "dispose":
      await runtime.dispose();
      return null;
    case "exit":
      await runtime.dispose();
      print({ id: command.id, ok: true, value: null });
      process.exit(0);
      break;
    default:
      throw new Error(`unknown op ${command.op}`);
  }
}

const field = (error: unknown, name: string): unknown =>
  Predicate.hasProperty(error, name) ? error[name] : undefined;

await run(
  TalkTransport.use((transport) =>
    Effect.all([
      transport.handle("echo", (body, context) =>
        Effect.succeed({ echo: body, by: context.registration.sessionId }),
      ),
      transport.handle("wait", () => Effect.never),
      transport.handle("whoami", (_body, { registration }) =>
        Effect.succeed({ instanceId: registration.instanceId, sessionId: registration.sessionId }),
      ),
      transport.handle("die", () => Effect.die("the die kind fails on purpose")),
    ]),
  ),
);
const status = await run(TalkTransport.use((transport) => transport.status));
print({ ready: true, pid: process.pid, folder: status.folder });

for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue;
  const command = JSON.parse(line) as Command;
  perform(command).then(
    (value) => print({ id: command.id, ok: true, value: value ?? null }),
    (error: unknown) =>
      print({
        id: command.id,
        ok: false,
        tag: field(error, "_tag"),
        outcome: field(error, "outcome"),
        reason: field(error, "reason") ?? String(error),
      }),
  );
}
await runtime.dispose();
