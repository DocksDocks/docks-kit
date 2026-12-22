import { EventEmitter } from "node:events";
import type * as NetModule from "node:net";

import { Effect, Exit, Layer, Option, Result, Scheduler, Schema } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeClient } from "../../../talk/transport/client";
import { encodeFrame } from "../../../talk/transport/frame";
import { Nonce, computeHmac, decodeHello } from "../../../talk/transport/handshake";
import { type RegistryEntry, TalkRegistry, entryFileName } from "../../../talk/transport/registry";
import { TalkRequestFailed } from "../../../talk/transport/request";
import { TalkFileError } from "../../../talk/transport/trustPosix";

const isFrameObject = Schema.is(Schema.JsonObject);

const net = vi.hoisted(() => ({
  open: undefined as undefined | ((path: string) => unknown),
}));

vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof NetModule>();
  const createConnection = (options: { readonly path?: string }) => {
    if (net.open === undefined) throw new Error("createConnection ran outside a scripted world");
    return net.open(options.path ?? "");
  };
  const wrapped = { ...actual, createConnection };
  return { ...wrapped, default: wrapped };
});

type Behavior = "absent" | "refused" | "unreachable" | "impostor" | "ended" | "live" | "not-live";

type Reread =
  | { readonly kind: "same" }
  | { readonly kind: "none" }
  | { readonly kind: "failure" }
  | { readonly kind: "fresh"; readonly behavior: Behavior };

interface Scenario {
  readonly kept: Behavior;
  readonly reread: Reread;
  readonly sockets: ReadonlyArray<Behavior>;
  readonly alive: boolean;
}

type Outcome =
  | { readonly kind: "answer"; readonly body: unknown }
  | { readonly kind: "failure"; readonly outcome: string; readonly lookupFailed: boolean };

type Event =
  | { readonly kind: "connect"; readonly connection: Connection }
  | { readonly kind: "challenge"; readonly connection: Connection }
  | { readonly kind: "end"; readonly connection: Connection }
  | { readonly kind: "response"; readonly connection: Connection };

const PROCESS_ID = 4242;
const INSTANCE_ID = "0123456789abcdef";
const SESSION_ID = "session-route-model";
const SECRET = "11".repeat(32);
const IMPOSTOR_SECRET = "22".repeat(32);
const KEPT_PATH = `/talk/${PROCESS_ID}-kept.sock`;
const FRESH_PATH = `/talk/${PROCESS_ID}-fresh.sock`;
const REQUEST_KIND = "say";
const REQUEST_BODY = { text: "hello" };
const ANSWER_BODY = { reply: "heard" };
const HONEST: Readonly<Record<Behavior, boolean>> = {
  absent: false,
  refused: false,
  unreachable: false,
  impostor: false,
  ended: true,
  live: true,
  "not-live": true,
};
const CONNECT_CODES: Partial<Record<Behavior, string>> = {
  absent: "ENOENT",
  refused: "ECONNREFUSED",
  unreachable: "EACCES",
};
const STEP_LIMIT = 200;
const MICROTASK_HOPS = 3;

const socketPath = (index: number): string => `/talk/${PROCESS_ID}-p${index}.sock`;

const entryAt = (path: string): RegistryEntry => ({
  version: 1,
  instanceId: INSTANCE_ID,
  sessionId: SESSION_ID,
  name: "peer",
  cwd: "/work",
  processId: PROCESS_ID,
  endpoint: { kind: "unix", path },
  startTime: 0,
  secret: SECRET,
});

const proofOf = (
  secret: string,
  role: "listener" | "client",
  clientNonce: string,
  listenerNonce: string,
): string =>
  computeHmac(Buffer.from(secret, "hex"), {
    role,
    clientNonce: Nonce.make(clientNonce),
    listenerNonce: Nonce.make(listenerNonce),
    instanceId: INSTANCE_ID,
    sessionId: SESSION_ID,
  });

class FakeSocket extends EventEmitter {
  destroyed = false;
  writable = true;
  private pending = new Uint8Array(0);

  constructor(private readonly onFrame: (value: unknown) => void) {
    super();
  }

  write(chunk: Uint8Array, callback?: (error?: Error | null) => void): boolean {
    const joined = new Uint8Array(this.pending.byteLength + chunk.byteLength);
    joined.set(this.pending);
    joined.set(chunk, this.pending.byteLength);
    let offset = 0;
    while (joined.byteLength - offset >= 4) {
      const length = new DataView(joined.buffer, offset, 4).getUint32(0);
      if (joined.byteLength - offset - 4 < length) break;
      const text = new TextDecoder().decode(joined.subarray(offset + 4, offset + 4 + length));
      offset += 4 + length;
      this.onFrame(JSON.parse(text));
    }
    this.pending = joined.slice(offset);
    callback?.(null);
    return true;
  }

  end(): this {
    this.writable = false;
    return this;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.writable = false;
    this.emit("close");
    return this;
  }

  pause(): this {
    return this;
  }

  resume(): this {
    return this;
  }

  send(value: Schema.Json): void {
    this.emit("data", Effect.runSync(encodeFrame(value)));
  }
}

class Connection {
  readonly socket: FakeSocket;
  connected: boolean | undefined = undefined;
  clientNonce: string | undefined = undefined;
  challengeSent = false;
  proofReceived = false;
  clientProofValid = false;
  end: "ready" | "ended" | undefined = undefined;
  requestIds: Array<Schema.Json | undefined> = [];
  responded = false;

  constructor(
    readonly path: string,
    readonly behavior: Behavior,
    readonly listenerNonce: string,
    private readonly world: World,
  ) {
    this.socket = new FakeSocket((value) => this.receive(value));
    this.socket.on("close", () => this.closed());
  }

  get honest(): boolean {
    return HONEST[this.behavior];
  }

  private closed(): void {
    if (this.world.winner !== undefined || CONNECT_CODES[this.behavior] !== undefined) return;
    if (this.behavior === "impostor" && this.challengeSent) return;
    this.world.violations.push(`${this.path}: the client closed the route before its scripted end`);
  }

  private hello(value: unknown): void {
    const decoded = Effect.runSync(Effect.result(decodeHello(value)));
    if (Result.isFailure(decoded)) {
      this.world.violations.push(`${this.path}: hello does not decode`);
      return;
    }
    const { instanceId, sessionId, nonce } = decoded.success;
    if (instanceId !== INSTANCE_ID || sessionId !== SESSION_ID) {
      this.world.violations.push(`${this.path}: hello names another target`);
      return;
    }
    this.clientNonce = nonce;
  }

  private receive(frame: unknown): void {
    if (frame === null) throw new TypeError("Cannot read properties of null (reading 'type')");
    if (!isFrameObject(frame)) return;
    if (frame.type === "hello") this.hello(frame);
    else if (frame.type === "proof") {
      this.proofReceived = true;
      const expected =
        this.clientNonce === undefined
          ? undefined
          : proofOf(SECRET, "client", this.clientNonce, this.listenerNonce);
      this.clientProofValid = frame.hmac === expected;
      if (this.honest && !this.clientProofValid) {
        this.world.violations.push(`${this.path}: the client proof does not match the secret`);
      }
    } else if (frame.type === "request") {
      this.requestIds.push(frame.id);
      if (!this.honest || !this.clientProofValid || this.end !== "ready") {
        this.world.violations.push(`I4: a body on ${this.path} before both proofs and ready`);
      }
    }
  }

  event(): Event | undefined {
    if (this.socket.destroyed) return undefined;
    if (this.connected === undefined) return { kind: "connect", connection: this };
    if (!this.connected) return undefined;
    if (this.clientNonce !== undefined && !this.challengeSent)
      return { kind: "challenge", connection: this };
    if (this.challengeSent && this.proofReceived && this.end === undefined) {
      if (this.behavior === "impostor" || this.clientProofValid)
        return { kind: "end", connection: this };
    }
    if (this.end === "ready" && this.requestIds.length > 0 && !this.responded) {
      return { kind: "response", connection: this };
    }
    return undefined;
  }

  deliver(kind: Event["kind"]): void {
    if (kind === "connect") {
      const code = CONNECT_CODES[this.behavior];
      this.connected = code === undefined;
      if (this.path === KEPT_PATH) {
        this.world.keptSettled(code === "ENOENT" || code === "ECONNREFUSED");
      }
      if (code === undefined) this.socket.emit("connect");
      else {
        this.socket.emit("error", Object.assign(new Error(`connect ${code}`), { code }));
        this.socket.destroy();
      }
      return;
    }
    if (kind === "challenge") {
      this.challengeSent = true;
      const secret = this.behavior === "impostor" ? IMPOSTOR_SECRET : SECRET;
      this.socket.send({
        type: "challenge",
        nonce: this.listenerNonce,
        hmac: proofOf(secret, "listener", this.clientNonce ?? "", this.listenerNonce),
      });
      return;
    }
    if (kind === "end") {
      this.end = this.behavior === "ended" ? "ended" : "ready";
      if (this.honest) this.world.claimedBy(this);
      this.socket.send({ type: this.end });
      return;
    }
    this.responded = true;
    const result: Schema.Json =
      this.behavior === "not-live" ? { status: "not-live" } : { status: "ok", body: ANSWER_BODY };
    this.socket.send({ type: "response", id: this.requestIds[0] ?? -1, result });
  }
}

class World {
  readonly violations: Array<string> = [];
  readonly connections: Array<Connection> = [];
  reads = 0;
  keptAbsent: boolean | undefined = undefined;
  winner: Connection | undefined = undefined;

  constructor(readonly scenario: Scenario) {}

  behaviorOf(path: string): Behavior | undefined {
    if (path === KEPT_PATH) return this.scenario.kept;
    if (path === FRESH_PATH && this.scenario.reread.kind === "fresh")
      return this.scenario.reread.behavior;
    const index = this.scenario.sockets.findIndex((_, at) => socketPath(at) === path);
    return index < 0 ? undefined : this.scenario.sockets[index];
  }

  readonly open = (path: string): FakeSocket => {
    const behavior = this.behaviorOf(path);
    if (behavior === undefined) {
      this.violations.push(`a dial of ${path}, which no route of the scenario names`);
    }
    if (this.opened(path)) this.violations.push(`a second dial of ${path}`);
    if (path === FRESH_PATH && this.reads < 2) {
      this.violations.push("a dial of the fresh endpoint before the re-read of the entry");
    }
    const isProcessIdSocket = this.scenario.sockets.some((_, index) => socketPath(index) === path);
    if (isProcessIdSocket && this.keptAbsent === undefined) {
      this.violations.push(`${path}: process-id socket dialed before the kept connect settled`);
    }
    const listenerNonce = (this.connections.length + 1).toString(16).padStart(2, "0").repeat(32);
    const connection = new Connection(path, behavior ?? "absent", listenerNonce, this);
    this.connections.push(connection);
    return connection.socket;
  };

  read(fileName: string): Effect.Effect<Option.Option<RegistryEntry>, TalkFileError> {
    this.reads += 1;
    if (fileName !== entryFileName(INSTANCE_ID, SESSION_ID)) {
      this.violations.push(`a read of ${fileName}, which names another target`);
    }
    if (this.reads === 1) return Effect.succeedSome(entryAt(KEPT_PATH));
    if (this.reads > 2) this.violations.push("more than one re-read of the entry");
    if (this.keptAbsent !== true) {
      this.violations.push("a re-read of the entry without an Absent kept dial");
    }
    const { reread } = this.scenario;
    if (reread.kind === "failure") {
      return Effect.fail(
        new TalkFileError({ path: fileName, reason: "a scripted lookup failure" }),
      );
    }
    if (reread.kind === "none") return Effect.succeedNone;
    return Effect.succeedSome(entryAt(reread.kind === "fresh" ? FRESH_PATH : KEPT_PATH));
  }

  keptSettled(absent: boolean): void {
    this.keptAbsent = absent;
  }

  claimedBy(connection: Connection): void {
    this.winner ??= connection;
  }

  opened(path: string): boolean {
    return this.connections.some((connection) => connection.path === path);
  }

  checkRequiredCalls(): void {
    if (this.winner !== undefined) return;
    if (!this.opened(KEPT_PATH)) this.violations.push("the kept endpoint got no dial");
    if (this.keptAbsent === undefined) return;
    for (const [index] of this.scenario.sockets.entries()) {
      if (!this.opened(socketPath(index))) {
        this.violations.push(
          `process-id socket ${index} got no dial after the first connect settled`,
        );
      }
    }
    if (!this.keptAbsent) return;
    if (this.reads < 2) this.violations.push("an Absent kept dial got no re-read of the entry");
    else if (this.scenario.reread.kind === "fresh" && !this.opened(FRESH_PATH)) {
      this.violations.push("the fresh endpoint of the re-read got no dial");
    }
  }

  events(): Array<Event> {
    return this.connections.flatMap((connection) => {
      const event = connection.event();
      return event === undefined ? [] : [event];
    });
  }
}

const absentOutcome = (scenario: Scenario): Outcome => ({
  kind: "failure",
  outcome: scenario.alive ? "unreachable" : "not-live",
  lookupFailed: false,
});

const dialOutcome = (behavior: Behavior, scenario: Scenario): Outcome | undefined => {
  if (behavior === "absent" || behavior === "refused") return absentOutcome(scenario);
  if (behavior === "unreachable")
    return { kind: "failure", outcome: "unreachable", lookupFailed: false };
  if (behavior === "impostor")
    return { kind: "failure", outcome: "auth-failed", lookupFailed: false };
  return undefined;
};

const keptPathOutcome = (scenario: Scenario): Outcome | undefined => {
  if (scenario.kept !== "absent" && scenario.kept !== "refused")
    return dialOutcome(scenario.kept, scenario);
  const { reread } = scenario;
  if (reread.kind === "failure")
    return { kind: "failure", outcome: "unreachable", lookupFailed: true };
  if (reread.kind === "fresh") return dialOutcome(reread.behavior, scenario);
  return absentOutcome(scenario);
};

const outcomeOf = (exit: Exit.Exit<unknown, unknown>): Outcome | string => {
  if (Exit.isSuccess(exit)) return { kind: "answer", body: exit.value };
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (failure !== undefined && failure.error instanceof TalkRequestFailed) {
    return {
      kind: "failure",
      outcome: failure.error.outcome,
      lookupFailed: failure.error.lookupFailed === true,
    };
  }
  return `the request ended with an unexpected cause: ${String(exit.cause)}`;
};

const checkInvariants = (world: World, exit: Exit.Exit<unknown, unknown> | undefined): void => {
  const { violations, connections, winner, scenario } = world;
  if (exit === undefined) return void violations.push("I6: the request did not settle");
  const open = connections.filter((connection) => !connection.socket.destroyed);
  if (open.length > 0) violations.push(`I6: ${open.length} connection(s) stayed open`);
  const bodies = connections.flatMap((connection) => connection.requestIds.map(() => connection));
  if (bodies.length > 1) violations.push(`I1: ${bodies.length} request bodies`);
  const actual = outcomeOf(exit);
  let expected: Outcome | undefined;
  if (winner?.end === "ready") {
    if (bodies.length !== 1 || bodies[0] !== winner)
      violations.push("I2: the body is not on the winner");
    expected =
      winner.behavior === "not-live"
        ? { kind: "failure", outcome: "not-live", lookupFailed: false }
        : { kind: "answer", body: ANSWER_BODY };
  } else if (winner?.end === "ended") {
    if (bodies.length > 0) violations.push("I3: a body after the winner answered ended");
    expected = { kind: "failure", outcome: "not-live", lookupFailed: false };
  } else {
    expected = keptPathOutcome(scenario);
    if (expected === undefined)
      violations.push("I5: an honest route ended the request without a claim");
  }
  if (expected !== undefined && JSON.stringify(actual) !== JSON.stringify(expected)) {
    violations.push(`result ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
};

class StepDispatcher implements Scheduler.SchedulerDispatcher {
  private readonly tasks: Array<{ readonly priority: number; readonly task: () => void }> = [];

  scheduleTask(task: () => void, priority: number): void {
    this.tasks.push({ priority, task });
  }

  flush(): void {
    while (this.tasks.length > 0) {
      let next = 0;
      for (let index = 1; index < this.tasks.length; index += 1) {
        if (this.tasks[index].priority < this.tasks[next].priority) next = index;
      }
      const [entry] = this.tasks.splice(next, 1);
      entry.task();
    }
  }

  get idle(): boolean {
    return this.tasks.length === 0;
  }
}

const drain = async (dispatcher: StepDispatcher): Promise<void> => {
  let quiet = 0;
  while (quiet < MICROTASK_HOPS) {
    dispatcher.flush();
    await Promise.resolve();
    quiet = dispatcher.idle ? quiet + 1 : 0;
  }
};

const registryLayer = (world: World) =>
  Layer.succeed(
    TalkRegistry,
    TalkRegistry.of({
      folder: "/talk",
      endpointKind: "unix",
      prepare: Effect.die("prepare is outside the scenario"),
      folderPresent: Effect.die("folderPresent is outside the scenario"),
      publish: () => Effect.die("publish is outside the scenario"),
      check: () => Effect.die("check is outside the scenario"),
      refresh: () => Effect.die("refresh is outside the scenario"),
      release: () => Effect.void,
      read: (fileName) => Effect.suspend(() => world.read(fileName)),
      list: Effect.die("list is outside the scenario"),
      remove: () => Effect.die("remove is outside the scenario"),
      removeSocket: () => Effect.die("removeSocket is outside the scenario"),
      sockets: Effect.sync(() =>
        world.scenario.sockets.map((_, index) => ({
          path: socketPath(index),
          processId: PROCESS_ID,
        })),
      ),
      processStart: () => Effect.succeed(undefined),
    }),
  );

interface Run {
  readonly choices: ReadonlyArray<number>;
  readonly counts: ReadonlyArray<number>;
  readonly violations: ReadonlyArray<string>;
}

let activeWorld: World | undefined;
let probesOutsideWorld: Array<string> = [];

const stepEvents = (events: ReadonlyArray<Event>, choice: number): ReadonlyArray<Event> => {
  if (choice < events.length) return [events[choice]];
  const pair = choice - events.length;
  const first = Math.floor(pair / (events.length - 1));
  const rest = pair % (events.length - 1);
  return [events[first], events[rest >= first ? rest + 1 : rest]];
};

const runOnce = async (scenario: Scenario, prefix: ReadonlyArray<number>): Promise<Run> => {
  const world = new World(scenario);
  activeWorld = world;
  net.open = world.open;
  const dispatcher = new StepDispatcher();
  const scheduler: Scheduler.Scheduler = {
    executionMode: "async",
    shouldYield: () => false,
    makeDispatcher: () => dispatcher,
  };
  const program = Effect.scoped(
    Effect.gen(function* () {
      const client = yield* makeClient({
        requestTimeoutMs: 60_000,
        probeTimeoutMs: 60_000,
        secondaryDialStaggerMs: 0,
      });
      return yield* client.request(
        { instanceId: INSTANCE_ID, sessionId: SESSION_ID },
        REQUEST_KIND,
        REQUEST_BODY,
      );
    }),
  ).pipe(
    Effect.provide(Layer.merge(registryLayer(world), TestClock.layer())),
    Effect.provideService(Scheduler.Scheduler, scheduler),
  );
  let exit: Exit.Exit<unknown, unknown> | undefined;
  const fiber = Effect.runFork(program, { scheduler });
  fiber.addObserver((done) => {
    exit = done;
  });
  const choices: Array<number> = [];
  const counts: Array<number> = [];
  let paired = false;
  for (let step = 0; step < STEP_LIMIT; step += 1) {
    await drain(dispatcher);
    world.checkRequiredCalls();
    const events = world.events();
    if (events.length === 0) break;
    const choice = step < prefix.length ? prefix[step] : 0;
    choices.push(choice);
    counts.push(paired ? events.length : events.length * events.length);
    paired ||= choice >= events.length;
    for (const event of stepEvents(events, choice)) event.connection.deliver(event.kind);
  }
  await drain(dispatcher);
  checkInvariants(world, exit);
  net.open = undefined;
  activeWorld = undefined;
  return { choices, counts, violations: world.violations };
};

const explore = async (scenario: Scenario): Promise<void> => {
  let prefix: ReadonlyArray<number> = [];
  for (;;) {
    const run = await runOnce(scenario, prefix);
    expect(
      run.violations,
      `${JSON.stringify(scenario)} in the order ${JSON.stringify(run.choices)}`,
    ).toEqual([]);
    let at = run.counts.length - 1;
    while (at >= 0 && run.choices[at] + 1 >= run.counts[at]) at -= 1;
    if (at < 0) return;
    prefix = [...run.choices.slice(0, at), run.choices[at] + 1];
  }
};

const BEHAVIORS: ReadonlyArray<Behavior> = [
  "absent",
  "refused",
  "unreachable",
  "impostor",
  "ended",
  "live",
  "not-live",
];
const ABSENT_KEPT: ReadonlyArray<Behavior> = ["absent", "refused"];
const REREADS: ReadonlyArray<Reread> = [{ kind: "same" }, { kind: "none" }, { kind: "failure" }];

const keptScenarios = (sockets: ReadonlyArray<Behavior>): Array<Scenario> =>
  BEHAVIORS.flatMap((kept) =>
    ABSENT_KEPT.includes(kept)
      ? REREADS.flatMap((reread) =>
          [true, false].map((alive) => ({ kept, reread, sockets, alive })),
        )
      : [{ kept, reread: { kind: "same" } as const, sockets, alive: true }],
  );

const freshScenarios = (sockets: ReadonlyArray<Behavior>): Array<Scenario> =>
  ABSENT_KEPT.flatMap((kept) =>
    BEHAVIORS.flatMap((fresh) =>
      [true, false].map((alive) => ({
        kept,
        reread: { kind: "fresh", behavior: fresh } as const,
        sockets,
        alive,
      })),
    ),
  );

const noSocket = (): Array<Scenario> => [...keptScenarios([]), ...freshScenarios([])];

const keptAndOneSocket = (): Array<Scenario> =>
  BEHAVIORS.flatMap((socket) => keptScenarios([socket]));

const freshAndOneSocket = (): Array<Scenario> =>
  BEHAVIORS.flatMap((socket) => freshScenarios([socket]));

const SOCKET_PAIRS: ReadonlyArray<ReadonlyArray<Behavior>> = BEHAVIORS.flatMap((first, index) =>
  BEHAVIORS.slice(index).map((second) => [first, second]),
);
const TWO_LIVE: ReadonlyArray<Behavior> = ["live", "live"];
const KEPT_ANSWERS: ReadonlyArray<"live" | "ended"> = ["live", "ended"];
const FRESH_FAILURES: ReadonlyArray<"unreachable" | "impostor"> = ["unreachable", "impostor"];

const keptAndTwoSockets = (): Array<Scenario> => [
  ...SOCKET_PAIRS.map((sockets) => ({
    kept: "absent" as const,
    reread: { kind: "same" } as const,
    sockets,
    alive: true,
  })),
  ...KEPT_ANSWERS.map((kept) => ({
    kept,
    reread: { kind: "same" } as const,
    sockets: TWO_LIVE,
    alive: true,
  })),
];

const freshAndTwoSockets = (): Array<Scenario> =>
  FRESH_FAILURES.map((fresh) => ({
    kept: "absent" as const,
    reread: { kind: "fresh", behavior: fresh } as const,
    sockets: TWO_LIVE,
    alive: true,
  }));

const SCENARIO_GROUPS: ReadonlyArray<readonly [string, ReadonlyArray<Scenario>]> = [
  ["no process-id socket", noSocket()],
  ["the kept endpoint and one process-id socket", keptAndOneSocket()],
  ["a re-read to a fresh endpoint and one process-id socket", freshAndOneSocket()],
  ["the kept endpoint and two process-id sockets", keptAndTwoSockets()],
  ["a re-read to a fresh endpoint and two process-id sockets", freshAndTwoSockets()],
];

const scenarioLabel = (scenario: Scenario): string =>
  [
    `kept ${scenario.kept}`,
    `re-read ${scenario.reread.kind === "fresh" ? `a fresh ${scenario.reread.behavior} endpoint` : scenario.reread.kind}`,
    `sockets [${scenario.sockets.join(", ")}]`,
    scenario.alive ? "process alive" : "process gone",
  ].join(", ");

const SCENARIO_CASES: ReadonlyArray<readonly [string, string, Scenario]> = SCENARIO_GROUPS.flatMap(
  ([group, scenarios]) =>
    scenarios.map((scenario) => [group, scenarioLabel(scenario), scenario] as const),
);

beforeEach(() => {
  probesOutsideWorld = [];
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    const world = activeWorld;
    const probe = `a liveness probe of ${String(pid)} with signal ${String(signal)}`;
    if (world === undefined) probesOutsideWorld.push(probe);
    else if (pid !== PROCESS_ID || signal !== 0) world.violations.push(probe);
    if (world?.scenario.alive !== false) return true;
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  net.open = undefined;
  activeWorld = undefined;
});

describe("talk request routes", () => {
  it("builds at least one scenario for each group", () => {
    expect(SCENARIO_GROUPS.filter(([, scenarios]) => scenarios.length === 0)).toEqual([]);
  });

  it.each(SCENARIO_CASES)(
    "keeps every invariant in every order of %s: %s",
    async (_group, _label, scenario) => {
      await explore(scenario);
      expect(probesOutsideWorld).toEqual([]);
    },
  );
});
