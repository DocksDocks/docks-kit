import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  type Dispatch,
  dispatchRow,
  openTelemetrySnapshot,
  parseDispatch,
  type RunMessage,
  runUsage,
  telemetryEnabledSince,
  telemetryEnabledSinceAsync,
} from "../../../../SoT/.omp/plugin/extensions/review-telemetry-core.ts";
import { kitDbFile, MIGRATIONS } from "../../../src/telemetry/kitDb";
import {
  CODE_LENSES,
  PLAN_LENSES,
  parseDispatchRow,
  REASONS,
} from "../../../src/telemetry/reviewTelemetry";
import { BUN_RUNTIME, cliEntry } from "../../lib/cliEntry";
import {
  EXTENSIONS_DIR,
  extensionRegistrations,
  FAKE_OMP_VERSION,
  type Registrations,
  tempDir,
  withEnv,
} from "../../lib/extensions/harness";
import { childEnv, isolatedHomeEnv, REPO_DIR } from "../../lib/goldenResources";
import { createV1Store, storeSchema } from "../../lib/kitStore";
import { shellQuote } from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const EXTENSION = path.join(EXTENSIONS_DIR, "review-telemetry.ts");
const LINE = "Dispatch: github.com/DocksDocks/fixture#7 code round 3 correctness; reason new-head";
const DISPATCH: Dispatch = {
  repository: "github.com/DocksDocks/fixture",
  plan: 7,
  phase: "code",
  round: 3,
  lens: "correctness",
  reason: "new-head",
};

function assistant(timestamp: number, model: string, total: number): RunMessage {
  return {
    role: "assistant",
    timestamp,
    provider: "openai-codex",
    model,
    usage: {
      input: total - 6,
      output: 3,
      cacheRead: 2,
      cacheWrite: 1,
      totalTokens: total,
      cost: { total: total / 1000 },
    },
  };
}

describe("parseDispatch", () => {
  it.each(REASONS)("reads the reason %s", (reason) => {
    expect(
      parseDispatch(
        `Dispatch: github.com/DocksDocks/fixture#7 plan round 1 full; reason ${reason}`,
      ),
    ).toStrictEqual({
      repository: "github.com/DocksDocks/fixture",
      plan: 7,
      phase: "plan",
      round: 1,
      lens: "full",
      reason,
    });
  });

  it("finds the one line inside an indented task text with CRLF line ends", () => {
    expect(parseDispatch(`Review round 3.\r\n  ${LINE}\r\nRead the diff.\r\n`)).toStrictEqual(
      DISPATCH,
    );
  });

  it.each([
    ["no Dispatch line", "Review round 3 of plan #7."],
    ["no reason", LINE.replace("; reason new-head", "")],
    ["round 0", LINE.replace("round 3", "round 0")],
    ["a repository without a host", LINE.replace("github.com/", "")],
    ["trailing words", `${LINE} please`],
    ["a lower-case label", LINE.replace("Dispatch:", "dispatch:")],
    ["two Dispatch lines", `${LINE}\n${LINE.replace("round 3", "round 4")}`],
    ["a template line", "Dispatch: <host>/<owner>/<repo>#<n> <plan|code> round <k> <lens>"],
  ])("returns nothing for %s", (_label, text) => {
    expect(parseDispatch(text)).toBeUndefined();
  });
});

describe("runUsage", () => {
  it("sums the usage and lists each model of the assistant messages since the start", () => {
    const messages: Array<RunMessage> = [
      assistant(50, "gpt-old", 999),
      { role: "user", timestamp: 100 },
      assistant(110, "gpt-6.2-sol", 100),
      { role: "toolResult", timestamp: 120 },
      assistant(130, "gpt-6.2-sol", 40),
      { ...assistant(140, "claude-sonnet-5-5", 60), provider: "anthropic" },
    ];
    expect(runUsage(messages, 100)).toStrictEqual({
      models: ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"],
      tokens: { input: 182, output: 9, cacheRead: 6, cacheWrite: 3, total: 200 },
      cost: 0.2,
    });
  });

  it("reports tokens and cost as unknown, not 0, when a message lacks its token counts", () => {
    const missing = assistant(120, "gpt-6.2-sol", 0);
    const messages: Array<RunMessage> = [
      assistant(110, "gpt-6.2-sol", 100),
      { ...missing, usage: missing.usage && { ...missing.usage, tokensMissing: true } },
    ];
    expect(runUsage(messages, 100)).toStrictEqual({
      models: ["openai-codex/gpt-6.2-sol"],
      tokens: null,
      cost: null,
    });
    expect(runUsage([{ role: "user", timestamp: 110 }], 100)).toStrictEqual({
      models: [],
      tokens: null,
      cost: null,
    });
  });
});

describe("dispatchRow", () => {
  const run = {
    dispatch: DISPATCH,
    sessionId: "session-1",
    agent: "code-reviewer",
    startedAt: 100,
    endedAt: 400,
    messages: [assistant(110, "gpt-6.2-sol", 100)],
    ompVersion: FAKE_OMP_VERSION,
  };

  it.each([
    ...REASONS.map((reason) => ({ phase: "code", lens: "full", reason })),
    ...CODE_LENSES.map((lens) => ({ phase: "code", lens, reason: "new-head" })),
    ...PLAN_LENSES.map((lens) => ({ phase: "plan", lens, reason: "new-head" })),
  ])(
    "builds a row that the record command accepts from the line of a $phase round $lens; reason $reason",
    ({ phase, lens, reason }) => {
      const line = `Dispatch: github.com/DocksDocks/fixture#7 ${phase} round 3 ${lens}; reason ${reason}`;
      const dispatch = parseDispatch(line);
      expect(dispatch).toBeDefined();
      const row = dispatchRow({ ...run, dispatch: dispatch ?? DISPATCH, routes: undefined });
      expect(parseDispatchRow(JSON.stringify(row))).toStrictEqual(row);
    },
  );

  it("splits the spawn patterns into the intended route and its fallbacks, or null when unknown", () => {
    expect(dispatchRow({ ...run, routes: ["a/one:high", "b/two:high"] })).toMatchObject({
      intendedRoute: "a/one:high",
      fallbackRoutes: ["b/two:high"],
    });
    expect(dispatchRow({ ...run, routes: undefined })).toMatchObject({
      intendedRoute: null,
      fallbackRoutes: null,
    });
  });
});

function cli(home: string, ...args: ReadonlyArray<string>): void {
  const result = spawnSync(BUN_RUNTIME, [cliEntry(), "telemetry", ...args], {
    env: childEnv({ HOME: home, USERPROFILE: home }),
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
}

describe("telemetryEnabledSince", () => {
  const core = path.join(EXTENSIONS_DIR, "review-telemetry-core.ts");

  function seedEnabledWal(file: string, beforeClose?: (db: DatabaseSync) => void): void {
    mkdirSync(path.dirname(file), { mode: 0o700 });
    const seed = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      seed.exec("PRAGMA journal_mode = WAL");
      for (const sql of MIGRATIONS.slice(0, 2)) seed.exec(sql);
      seed.exec("PRAGMA user_version = 2; INSERT INTO telemetry_setting VALUES (1, 100, 100)");
      beforeClose?.(seed);
    } finally {
      seed.close();
    }
  }

  it(
    "reads closed and live consent in the plugin and the verifier",
    async () => {
      const home = tempDir("review-telemetry-wal-");
      const file = kitDbFile(home);
      const insert = (db: DatabaseSync, key: string, start: number) =>
        db
          .prepare(`INSERT INTO review_dispatch (
          dispatch_key, recorded_at, repository, plan, phase, round, lens, reason, agent,
          models, started_at, ended_at, duration_ms, kit_version
        ) VALUES (?, ?, ?, 7, 'code', 3, 'correctness', 'new-head', 'code-reviewer',
          '[]', ?, ?, 1, '1.0.0')`)
          .run(key, start + 1, DISPATCH.repository, start, start + 1);
      seedEnabledWal(file, (seed) => {
        insert(seed, "z", 200);
        insert(seed, "a", 400);
        expect(seed.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()).toEqual({
          busy: 0,
          log: 0,
          checkpointed: 0,
        });
      });
      expect(existsSync(`${file}-wal`)).toBe(false);
      expect(existsSync(`${file}-shm`)).toBe(false);
      const bytes = readFileSync(file);

      const verifier = path.join(REPO_DIR, ".agents/skills/verify/scripts/smokeTelemetry.ts");
      const sourceFor = (useAsync: boolean) => `
        import { writeSync } from "node:fs";
        import { telemetryEnabledSince, telemetryEnabledSinceAsync } from ${JSON.stringify(pathToFileURL(core).href)};
        import { telemetryRows } from ${JSON.stringify(pathToFileURL(verifier).href)};
        const home = process.env.HOME;
        let since;
        writeSync(1, "ready\\n");
        const start = performance.now();
        try {
          since = ${useAsync ? "await telemetryEnabledSinceAsync(home)" : "telemetryEnabledSince(home)"};
        } catch (error) {
          const elapsed = performance.now() - start;
          if (elapsed < 900 || elapsed > 2_000) throw error;
          writeSync(1, error.code + ":" + error.errcode + "\\n");
          process.exit(1);
        }
        console.log(JSON.stringify({ since, keys: telemetryRows(home).map(row => row.dispatch_key) }));
      `;
      const read = async (lock?: "brief" | "held", useAsync = false) => {
        let fd = lock && openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | 0x20);
        let timer: NodeJS.Timeout | undefined;
        const release = () => {
          if (fd !== undefined) closeSync(fd);
          fd = undefined;
        };
        try {
          const child = spawn(BUN_RUNTIME, ["-e", sourceFor(useAsync)], {
            env: isolatedHomeEnv(home),
            timeout: 5_000,
            killSignal: "SIGKILL",
          });
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
            if (lock === "brief" && stdout === "ready\n") timer = setTimeout(release, 60);
          });
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
          });
          expect(await once(child, "close"), stderr).toEqual([lock === "held" ? 1 : 0, null]);
          if (lock === "brief") expect(fd).toBeUndefined();
          return stdout;
        } finally {
          clearTimeout(timer);
          release();
        }
      };
      const on = 'ready\n{"since":100,"keys":["z","a"]}\n';
      const expectClosedWalUntouched = () => {
        expect(readFileSync(file).equals(bytes)).toBe(true);
        if (process.platform === "darwin") {
          expect(existsSync(`${file}-wal`)).toBe(false);
          expect(existsSync(`${file}-shm`)).toBe(false);
        } else {
          expect(existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0).toBe(0);
        }
      };
      expect(await read()).toBe(on);
      expectClosedWalUntouched();

      expect(await read(undefined, true)).toBe(on);
      expectClosedWalUntouched();

      if (process.platform === "darwin") {
        expect(await read("brief")).toBe(on);
        expect(await read("held")).toBe("ready\nERR_SQLITE_ERROR:5\n");
        expectClosedWalUntouched();
        expect(await read("brief", true)).toBe(on);
        expect(await read("held", true)).toBe("ready\nERR_SQLITE_ERROR:5\n");
        expectClosedWalUntouched();
      }

      const writer = new DatabaseSync(file);
      try {
        writer.exec("PRAGMA wal_autocheckpoint = 0");
        insert(writer, "m", 300);
        writer.exec("UPDATE telemetry_setting SET enabled_since = NULL, changed_at = 500");
        expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
        expect(await read()).toBe('ready\n{"keys":["z","m","a"]}\n');
        expect(await read(undefined, true)).toBe('ready\n{"keys":["z","m","a"]}\n');
        expect(readFileSync(file).equals(bytes)).toBe(true);
      } finally {
        writer.close();
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(process.platform !== "darwin").each([
    { name: "reads consent after brief WAL recovery", errcode: 261, held: false, useAsync: false },
    {
      name: "reports error 261 when WAL recovery persists",
      errcode: 261,
      held: true,
      useAsync: false,
    },
    {
      name: "reads consent after a journal marker disappears",
      errcode: 14,
      held: false,
      useAsync: false,
    },
    {
      name: "reports error 14 when a journal marker persists",
      errcode: 14,
      held: true,
      useAsync: false,
    },
    {
      name: "reads consent asynchronously after brief WAL recovery without busy_timeout",
      errcode: 261,
      held: false,
      useAsync: true,
    },
    {
      name: "reports error 14 asynchronously when a journal marker persists",
      errcode: 14,
      held: true,
      useAsync: true,
    },
  ])("$name", ({ errcode, held, useAsync }) => {
    const home = tempDir("review-telemetry-contention-");
    const file = kitDbFile(home);
    seedEnabledWal(file);
    const marker = errcode === 14 ? `${file}-journal` : null;
    if (marker) writeFileSync(marker, "", { flag: "wx", mode: 0o600 });

    const releaseAfterMs = 60;
    const source = `
      import { unlinkSync } from "node:fs";
      import { DatabaseSync } from "node:sqlite";
      import { telemetryEnabledSince, telemetryEnabledSinceAsync } from ${JSON.stringify(pathToFileURL(core).href)};
      const marker = ${JSON.stringify(marker)};
      const exec = DatabaseSync.prototype.exec;
      const busyPragmas = [];
      DatabaseSync.prototype.exec = function (sql) {
        if (typeof sql === "string" && sql.startsWith("PRAGMA busy_timeout")) busyPragmas.push(sql);
        return exec.call(this, sql);
      };
      const prepare = DatabaseSync.prototype.prepare;
      let firstRead;
      DatabaseSync.prototype.prepare = function (...args) {
        const now = performance.now();
        firstRead ??= now;
        if (${!held} && now - firstRead >= ${releaseAfterMs}) {
          DatabaseSync.prototype.prepare = prepare;
          if (marker) unlinkSync(marker);
        } else if (!marker) {
          throw Object.assign(new Error("database is locked"), {
            code: "ERR_SQLITE_ERROR", errcode: 261,
          });
        }
        return prepare.apply(this, args);
      };
      const start = performance.now();
      let outcome;
      try {
        outcome = ${useAsync ? "await telemetryEnabledSinceAsync(process.env.HOME)" : "telemetryEnabledSince(process.env.HOME)"};
      } catch (error) {
        outcome = error.code + ":" + error.errcode;
      }
      console.log(JSON.stringify({ outcome, elapsed: performance.now() - start, busyPragmas }));
    `;
    const result = spawnSync(BUN_RUNTIME, ["-e", source], {
      env: isolatedHomeEnv(home),
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    expect(result.status, result.stderr).toBe(0);
    const parsed: { outcome: unknown; elapsed: number; busyPragmas: Array<string> } = JSON.parse(
      result.stdout.trim(),
    );
    expect(String(parsed.outcome)).toBe(held ? `ERR_SQLITE_ERROR:${errcode}` : "100");
    expect(parsed.elapsed).toBeGreaterThanOrEqual(held ? 900 : releaseAfterMs);
    expect(parsed.elapsed).toBeLessThanOrEqual(2_000);
    expect(parsed.busyPragmas.length).toBeGreaterThan(0);
    expect(
      parsed.busyPragmas.every((pragma) => pragma === `PRAGMA busy_timeout = ${useAsync ? 0 : 75}`),
    ).toBe(true);
    if (marker) expect(existsSync(marker)).toBe(held);
  });

  it("reads a missing kit.db, a v1 kit.db, and an off setting as off, without a write", async () => {
    const home = tempDir("review-telemetry-probe-");
    expect(telemetryEnabledSince(home)).toBeUndefined();
    expect(await telemetryEnabledSinceAsync(home)).toBeUndefined();
    expect(existsSync(kitDbFile(home))).toBe(false);

    createV1Store(home);
    const v1 = storeSchema(home);
    expect(telemetryEnabledSince(home)).toBeUndefined();
    expect(await telemetryEnabledSinceAsync(home)).toBeUndefined();
    expect(storeSchema(home)).toStrictEqual(v1);

    const before = Date.now();
    cli(home, "on");
    expect(telemetryEnabledSince(home)).toBeGreaterThanOrEqual(before);
    expect(await telemetryEnabledSinceAsync(home)).toBeGreaterThanOrEqual(before);

    const snapshot = openTelemetrySnapshot(kitDbFile(home));
    try {
      expect(snapshot.db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 75 });
    } finally {
      snapshot.close();
    }

    cli(home, "off");
    expect(telemetryEnabledSince(home)).toBeUndefined();
    expect(await telemetryEnabledSinceAsync(home)).toBeUndefined();
  });
});

interface Recorder {
  readonly env: Readonly<Record<string, string>>;
  readonly started: () => string;
  readonly done: () => string;
}

function recorder(home: string): Recorder {
  const bin = path.join(home, "bin");
  mkdirSync(bin);
  const started = path.join(home, "record-started.log");
  const done = path.join(home, "record-done.log");
  const shim = path.join(bin, "docks-kit");
  writeFileSync(
    shim,
    [
      "#!/bin/sh",
      "row=$(cat)",
      `printf '%s\\n' "$row" >> ${shellQuote(started)}`,
      `printf '%s' "$row" | ${shellQuote(BUN_RUNTIME)} ${shellQuote(cliEntry())} "$@"`,
      `printf '%s\\n' "$row" >> ${shellQuote(done)}`,
      "",
    ].join("\n"),
  );
  chmodSync(shim, 0o755);
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  return {
    env: {
      PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      HOME: home,
      USERPROFILE: home,
    },
    started: () => read(started),
    done: () => read(done),
  };
}

function handler(registrations: Registrations<unknown>, name: string) {
  const found = registrations.handlers.get(name);
  if (found === undefined) throw new Error(`no ${name} handler`);
  return found;
}

async function reviewerRun(
  shim: Recorder,
  sessionId: string,
  during: () => void = () => {},
): Promise<void> {
  const reviewerCtx = {
    agent: { kind: "sub", id: "Lens", name: "code-reviewer", depth: 1, parentId: "Main" },
    sessionManager: { getSessionId: () => sessionId },
  };
  const main = await extensionRegistrations<unknown>(EXTENSION);
  const reviewer = await extensionRegistrations<unknown>(EXTENSION);
  await withEnv(shim.env, async () => {
    await handler(main, "before_subagent_spawn")(
      { agent: "code-reviewer", patterns: ["a/one:high", "b/two:high"] },
      { agent: { kind: "main", id: "Main", name: "main", depth: 0 } },
    );
    await handler(reviewer, "before_agent_start")(
      { reason: "prompt", prompt: `Review this.\n${LINE}\n` },
      reviewerCtx,
    );
    during();
    const answered = Date.now() + 1;
    await handler(reviewer, "agent_end")(
      {
        messages: [{ role: "user", timestamp: answered }, assistant(answered, "gpt-6.2-sol", 100)],
      },
      reviewerCtx,
    );
  });
}

const recorded = (log: string, sessionId: string): boolean =>
  log
    .split("\n")
    .slice(0, -1)
    .some((line) => line.includes(`"dispatchKey":"${sessionId}"`));

const WAIT = { timeout: 20_000, interval: 100 };

async function waitForRecorded(shim: Recorder, sessionIds: ReadonlyArray<string>): Promise<void> {
  await vi.waitFor(() => {
    const done = shim.done();
    for (const sessionId of sessionIds) {
      expect(recorded(done, sessionId)).toBe(true);
    }
  }, WAIT);
}

function rows(home: string): Array<Record<string, unknown>> {
  if (!existsSync(kitDbFile(home))) return [];
  const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare("SELECT * FROM review_dispatch").all();
  } finally {
    db.close();
  }
}

describe.skipIf(process.platform === "win32")("the review-telemetry extension", () => {
  it(
    "records a reviewer run that starts and ends while telemetry is on",
    async () => {
      const home = tempDir("review-telemetry-");
      cli(home, "on");
      const shim = recorder(home);
      await reviewerRun(shim, "session-7");

      await waitForRecorded(shim, ["session-7"]);
      const recordedRows = rows(home);
      expect(recordedRows).toHaveLength(1);
      expect(recordedRows[0]).toMatchObject({
        dispatch_key: "session-7",
        repository: DISPATCH.repository,
        plan: 7,
        phase: "code",
        round: 3,
        lens: "correctness",
        reason: "new-head",
        agent: "code-reviewer",
        models: '["openai-codex/gpt-6.2-sol"]',
        intended_route: "a/one:high",
        fallback_routes: '["b/two:high"]',
        total_tokens: 100,
        cost: 0.1,
        omp_version: FAKE_OMP_VERSION,
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "hands off nothing for a run that starts while telemetry is off, also when it is turned on before the end",
    async () => {
      const home = tempDir("review-telemetry-off-");
      const shim = recorder(home);
      await reviewerRun(shim, "session-7", () => cli(home, "on"));
      await reviewerRun(shim, "session-8");
      await waitForRecorded(shim, ["session-8"]);
      expect(recorded(shim.started(), "session-7")).toBe(false);
      expect(rows(home).map((row) => row["dispatch_key"])).toStrictEqual(["session-8"]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "hands off nothing for a run when telemetry is turned on during its consent probe",
    async () => {
      const home = tempDir("review-telemetry-opt-in-");
      cli(home, "on");
      const enabledSince = telemetryEnabledSince(home);
      if (enabledSince === undefined) throw new Error("telemetry did not turn on");
      const shim = recorder(home);
      const probe = vi.spyOn(DatabaseSync.prototype, "prepare");
      const now = vi.spyOn(Date, "now").mockReturnValue(enabledSince - 1);
      try {
        probe.mockImplementationOnce(function (this: DatabaseSync, sql: string) {
          probe.mockRestore();
          now.mockReturnValue(enabledSince);
          return this.prepare(sql);
        });
        await reviewerRun(shim, "session-7");
        await reviewerRun(shim, "session-8");
      } finally {
        probe.mockRestore();
        now.mockRestore();
      }

      await waitForRecorded(shim, ["session-8"]);
      expect(recorded(shim.started(), "session-7")).toBe(false);
      expect(rows(home)).toMatchObject([{ dispatch_key: "session-8", started_at: enabledSince }]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "stores nothing for a run that telemetry off and on again split into two intervals",
    async () => {
      const home = tempDir("review-telemetry-gap-");
      cli(home, "on");
      const shim = recorder(home);
      await reviewerRun(shim, "session-7", () => {
        cli(home, "off");
        cli(home, "on");
      });
      await waitForRecorded(shim, ["session-7"]);
      expect(rows(home)).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "matches mixed-case subagent names and evicts oldest spawnRoutes entries past the cap",
    async () => {
      const home = tempDir("review-telemetry-routes-");
      cli(home, "on");
      const shim = recorder(home);
      const main = await extensionRegistrations<unknown>(EXTENSION);
      const mixedReviewer = await extensionRegistrations<unknown>(EXTENSION);
      const evictedReviewer = await extensionRegistrations<unknown>(EXTENSION);
      const recentReviewer = await extensionRegistrations<unknown>(EXTENSION);
      const mixedCtx = {
        agent: { kind: "sub", id: "Mixed", name: "Code-Reviewer", depth: 1, parentId: "MainCase" },
        sessionManager: { getSessionId: () => "session-case" },
      };
      const evictedCtx = {
        agent: { kind: "sub", id: "Old", name: "code-reviewer", depth: 1, parentId: "Parent-0" },
        sessionManager: { getSessionId: () => "session-evicted" },
      };
      const recentCtx = {
        agent: { kind: "sub", id: "New", name: "code-reviewer", depth: 1, parentId: "Parent-260" },
        sessionManager: { getSessionId: () => "session-recent" },
      };
      await withEnv(shim.env, async () => {
        await handler(main, "before_subagent_spawn")(
          { agent: "Code-Reviewer", patterns: ["case/one:high", "case/two:high"] },
          { agent: { kind: "main", id: "MainCase", name: "main", depth: 0 } },
        );
        await handler(mixedReviewer, "before_agent_start")(
          { reason: "prompt", prompt: `Review.\n${LINE}\n` },
          mixedCtx,
        );
        const ts1 = Date.now() + 1;
        await handler(mixedReviewer, "agent_end")(
          { messages: [{ role: "user", timestamp: ts1 }, assistant(ts1, "gpt-6.2-sol", 100)] },
          mixedCtx,
        );

        for (let i = 0; i <= 260; i += 1) {
          await handler(main, "before_subagent_spawn")(
            { agent: "code-reviewer", patterns: [`p-${i}/one:high`] },
            { agent: { kind: "main", id: `Parent-${i}`, name: "main", depth: 0 } },
          );
        }
        await handler(evictedReviewer, "before_agent_start")(
          { reason: "prompt", prompt: `Review.\n${LINE}\n` },
          evictedCtx,
        );
        await handler(recentReviewer, "before_agent_start")(
          { reason: "prompt", prompt: `Review.\n${LINE}\n` },
          recentCtx,
        );
        const ts2 = Date.now() + 1;
        await handler(evictedReviewer, "agent_end")(
          { messages: [{ role: "user", timestamp: ts2 }, assistant(ts2, "gpt-6.2-sol", 100)] },
          evictedCtx,
        );
        await handler(recentReviewer, "agent_end")(
          { messages: [{ role: "user", timestamp: ts2 }, assistant(ts2, "gpt-6.2-sol", 100)] },
          recentCtx,
        );
      });

      await waitForRecorded(shim, ["session-case", "session-evicted", "session-recent"]);
      const recordedRows = rows(home);
      expect(recordedRows).toHaveLength(3);
      const byKey = new Map(recordedRows.map((row) => [row["dispatch_key"], row]));
      expect(byKey.get("session-case")).toMatchObject({
        intended_route: "case/one:high",
        fallback_routes: '["case/two:high"]',
      });
      expect(byKey.get("session-evicted")).toMatchObject({
        intended_route: null,
        fallback_routes: null,
      });
      expect(byKey.get("session-recent")).toMatchObject({
        intended_route: "p-260/one:high",
        fallback_routes: "[]",
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refreshes spawnRoutes LRU recency on lookup so a read entry survives eviction of the next oldest",
    async () => {
      const home = tempDir("review-telemetry-lru-");
      cli(home, "on");
      const shim = recorder(home);
      const main = await extensionRegistrations<unknown>(EXTENSION);
      const runSub = async (parentId: string, sessionId: string) => {
        const sub = await extensionRegistrations<unknown>(EXTENSION);
        const subCtx = {
          agent: { kind: "sub", id: sessionId, name: "code-reviewer", depth: 1, parentId },
          sessionManager: { getSessionId: () => sessionId },
        };
        await handler(sub, "before_agent_start")(
          { reason: "prompt", prompt: `Review.\n${LINE}\n` },
          subCtx,
        );
        const ts = Date.now() + 1;
        await handler(sub, "agent_end")(
          { messages: [{ role: "user", timestamp: ts }, assistant(ts, "gpt-6.2-sol", 100)] },
          subCtx,
        );
      };
      await withEnv(shim.env, async () => {
        for (let i = 0; i < 256; i += 1) {
          await handler(main, "before_subagent_spawn")(
            { agent: "code-reviewer", patterns: [`lru-${i}/one:high`] },
            { agent: { kind: "main", id: `LruParent-${i}`, name: "main", depth: 0 } },
          );
        }
        await runSub("LruParent-0", "session-lru-touch-0");
        await handler(main, "before_subagent_spawn")(
          { agent: "code-reviewer", patterns: ["lru-256/one:high"] },
          { agent: { kind: "main", id: "LruParent-256", name: "main", depth: 0 } },
        );
        await runSub("LruParent-0", "session-lru-0");
        await runSub("LruParent-1", "session-lru-1");
        await runSub("LruParent-256", "session-lru-256");
      });

      await waitForRecorded(shim, [
        "session-lru-touch-0",
        "session-lru-0",
        "session-lru-1",
        "session-lru-256",
      ]);
      const recordedRows = rows(home);
      expect(recordedRows).toHaveLength(4);
      const byKey = new Map(recordedRows.map((row) => [row["dispatch_key"], row]));
      expect(byKey.get("session-lru-touch-0")).toMatchObject({
        intended_route: "lru-0/one:high",
      });
      expect(byKey.get("session-lru-0")).toMatchObject({
        intended_route: "lru-0/one:high",
      });
      expect(byKey.get("session-lru-1")).toMatchObject({
        intended_route: null,
        fallback_routes: null,
      });
      expect(byKey.get("session-lru-256")).toMatchObject({
        intended_route: "lru-256/one:high",
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "copies spawn patterns defensively, omits routes when parentId is undefined, and clamps endedAt on backward clock steps",
    async () => {
      const home = tempDir("review-telemetry-hardening-");
      cli(home, "on");
      const enabledSince = telemetryEnabledSince(home);
      if (enabledSince === undefined) throw new Error("telemetry did not turn on");
      const shim = recorder(home);
      const main = await extensionRegistrations<unknown>(EXTENSION);
      const copySub = await extensionRegistrations<unknown>(EXTENSION);
      const orphanSub = await extensionRegistrations<unknown>(EXTENSION);
      const clockSub = await extensionRegistrations<unknown>(EXTENSION);

      const copyCtx = {
        agent: { kind: "sub", id: "CopySub", name: "code-reviewer", depth: 1, parentId: "CopyP" },
        sessionManager: { getSessionId: () => "session-copy" },
      };
      const orphanCtx = {
        agent: { kind: "sub", id: "OrphanSub", name: "code-reviewer", depth: 1 },
        sessionManager: { getSessionId: () => "session-orphan" },
      };
      const clockCtx = {
        agent: { kind: "sub", id: "ClockSub", name: "code-reviewer", depth: 1, parentId: "ClkP" },
        sessionManager: { getSessionId: () => "session-clock" },
      };

      await withEnv(shim.env, async () => {
        const patterns = ["orig/one:high", "orig/two:high"];
        await handler(main, "before_subagent_spawn")(
          { agent: "code-reviewer", patterns },
          { agent: { kind: "main", id: "CopyP", name: "main", depth: 0 } },
        );
        patterns.splice(0, patterns.length, "mutated/bad:low");

        await handler(main, "before_subagent_spawn")(
          { agent: "code-reviewer", patterns: ["bogus/undefined-parent:high"] },
          { agent: { kind: "main", id: "undefined", name: "main", depth: 0 } },
        );

        await handler(copySub, "before_agent_start")(
          { reason: "prompt", prompt: `Review.\n${LINE}\n` },
          copyCtx,
        );
        await handler(orphanSub, "before_agent_start")(
          { reason: "prompt", prompt: `Review.\n${LINE}\n` },
          orphanCtx,
        );
        const ts = Date.now() + 1;
        await handler(copySub, "agent_end")(
          { messages: [{ role: "user", timestamp: ts }, assistant(ts, "gpt-6.2-sol", 100)] },
          copyCtx,
        );
        await handler(orphanSub, "agent_end")(
          { messages: [{ role: "user", timestamp: ts }, assistant(ts, "gpt-6.2-sol", 100)] },
          orphanCtx,
        );

        const startedAt = enabledSince + 500;
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(startedAt);
        try {
          await handler(clockSub, "before_agent_start")(
            { reason: "prompt", prompt: `Review.\n${LINE}\n` },
            clockCtx,
          );
          nowSpy.mockReturnValue(startedAt - 400);
          await handler(clockSub, "agent_end")(
            {
              messages: [
                { role: "user", timestamp: startedAt },
                assistant(startedAt, "gpt-6.2-sol", 100),
              ],
            },
            clockCtx,
          );
        } finally {
          nowSpy.mockRestore();
        }
      });

      await waitForRecorded(shim, ["session-copy", "session-orphan", "session-clock"]);
      const recordedRows = rows(home);
      expect(recordedRows).toHaveLength(3);
      const byKey = new Map(recordedRows.map((row) => [row["dispatch_key"], row]));
      expect(byKey.get("session-copy")).toMatchObject({
        intended_route: "orig/one:high",
        fallback_routes: '["orig/two:high"]',
      });
      expect(byKey.get("session-orphan")).toMatchObject({
        intended_route: null,
        fallback_routes: null,
      });
      expect(byKey.get("session-clock")).toMatchObject({
        started_at: enabledSince + 500,
        ended_at: enabledSince + 500,
        duration_ms: 0,
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "waits past a brief concurrent BEGIN IMMEDIATE write lock when reading rows",
    async () => {
      const home = tempDir("review-telemetry-busy-");
      let child: ReturnType<typeof spawn> | undefined;
      let exited: Promise<Array<unknown>> | undefined;
      try {
        cli(home, "on");
        const file = kitDbFile(home);
        const holdScript = `
          import { writeSync } from "node:fs";
          import { DatabaseSync } from "node:sqlite";
          const db = new DatabaseSync(${JSON.stringify(file)});
          try {
            db.exec("PRAGMA locking_mode = EXCLUSIVE");
            db.exec("BEGIN IMMEDIATE");
            db.prepare(\`INSERT INTO review_dispatch (
              dispatch_key, recorded_at, repository, plan, phase, round, lens, reason, agent,
              models, started_at, ended_at, duration_ms, kit_version
            ) VALUES ('session-locked', 201, ?, 7, 'code', 3, 'correctness', 'new-head', 'code-reviewer',
              '[]', 200, 201, 1, '1.0.0')\`).run(${JSON.stringify(DISPATCH.repository)});
            writeSync(1, "locked\\n");
            await new Promise((resolve) => setTimeout(resolve, 300));
            db.exec("COMMIT");
          } finally {
            db.close();
          }
        `;
        const proc = spawn(BUN_RUNTIME, ["-e", holdScript], {
          env: isolatedHomeEnv(home),
          timeout: 5_000,
          killSignal: "SIGKILL",
        });
        child = proc;
        let stdout = "";
        let stderr = "";
        exited = once(proc, "close");
        exited.catch(() => {});
        const locked = new Promise<void>((resolve, reject) => {
          proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
            if (stdout.includes("locked\n")) resolve();
          });
          proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
          });
          proc.once("error", reject);
          proc.once("close", (code, signal) => {
            if (!stdout.includes("locked\n")) {
              reject(
                new Error(`lock holder exited (${String(code)}, ${String(signal)}): ${stderr}`),
              );
            }
          });
        });
        await locked;
        const result = rows(home);
        expect(await exited, stderr).toEqual([0, null]);
        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({ dispatch_key: "session-locked" });
      } finally {
        if (
          child !== undefined &&
          child.pid !== undefined &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          child.kill("SIGKILL");
          await exited;
        }
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});
