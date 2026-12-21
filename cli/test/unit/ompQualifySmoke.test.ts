import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { shellQuote } from "../../../.agents/skills/verify/scripts/smokeLauncher";
import { BUN_RUNTIME } from "../lib/cliEntry";
import {
  WINDOWS,
  PLATFORM_LINE,
  CASE_TIMEOUT_MS,
  LIFETIME_STEPS,
  createQualifyFixture,
  driverRecords,
  expectDriverSignals,
  expectEmptyAttribution,
  expectSummary,
  fileLines,
  presentLines,
  processGone,
  processLive,
  recordedFolders,
  smokeModes,
  stubDriver,
  type Run,
} from "../lib/ompQualify";

const {
  prepareFolders,
  writeExecutable,
  stubOmp,
  qualify,
  releaseAfterTest,
  removeAfterTest,
  smokeCopy,
  hangingOmp,
  recordingOmp,
  hangingRecords,
} = createQualifyFixture();
let root: string;

beforeAll(() => {
  ({ root } = prepareFolders());
});

describe.skipIf(WINDOWS)(
  `omp-qualify on stubs (Windows prints "${PLATFORM_LINE}")`,
  { timeout: CASE_TIMEOUT_MS },
  () => {
    function smokeExits(run: Run): unknown {
      return smokeModes(run).map((mode) => [
        mode["mode"],
        mode["exit"] ?? null,
        mode["release"] ?? null,
      ]);
    }

    it("at the smoke deadline, gives the V6 driver its grace time after SIGTERM and leaves no process", () => {
      const pids = join(root, "smoke-pids.txt");
      const terms = join(root, "smoke-terms.txt");
      const cleaned = join(root, "smoke-cleaned.txt");
      const release = releaseAfterTest(pids);

      const copy = smokeCopy({ deadline: "2_000" }, [
        'import { appendFileSync, existsSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(pids)}, \`\${process.pid}\\n\`);`,
        'process.on("SIGTERM", () => {',
        `  appendFileSync(${JSON.stringify(terms)}, "term\\n");`,
        "  setTimeout(() => {",
        `    appendFileSync(${JSON.stringify(cleaned)}, \`\${process.pid}\\n\`);`,
        "    process.exit(143);",
        "  }, 1_000);",
        "});",
        `setInterval(() => { if (existsSync(${JSON.stringify(release)})) process.exit(0); }, 100);`,
        "setTimeout(() => process.exit(0), 60_000);",
      ]);
      const run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID smoke", 1);
      expect(smokeExits(run)).toEqual([
        ["load", "timeout", null],
        ["hooks", "timeout", null],
        ["agents", "timeout", null],
        ["plugin-only", "timeout", null],
        ["talk", null, null],
        ["talk-ui", null, null],
      ]);
      expectDriverSignals(run, "SIGTERM");
      expect(fileLines(pids)).toHaveLength(4);
      expect(fileLines(terms)).toHaveLength(4);
      expect(fileLines(cleaned)).toEqual(fileLines(pids));
      expect(
        fileLines(pids)
          .map(Number)
          .filter((pid) => !processGone(pid)),
      ).toEqual([]);
    });

    it.skipIf(process.platform !== "linux")(
      "keeps the folders of the real V6 driver while a marked process outlives its deadline",
      () => {
        const records = hangingRecords("marked");
        removeAfterTest(records.folders);

        const copy = smokeCopy({ deadline: "6_000", grace: "1_000" });
        const run = qualify(hangingOmp(records), ["--checks", "smoke", "--no-talk"], "9.9.9", {
          script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        });
        expectSummary(run, "INVALID smoke", 1);
        expect(
          smokeModes(run).map((mode) => [mode["mode"], mode["status"], mode["exit"] ?? null]),
        ).toEqual([
          ["load", "invalid", "timeout"],
          ["hooks", "invalid", "timeout"],
          ["agents", "invalid", "timeout"],
          ["plugin-only", "invalid", "timeout"],
          ["talk", "unavailable", null],
          ["talk-ui", "unavailable", null],
        ]);
        expectDriverSignals(run, "SIGTERM and SIGKILL");
        expect(records.folders()).toHaveLength(8);
        expect([...presentLines(run)].sort()).toEqual(
          records
            .folders()
            .map((folder) => `present after driver exit ${folder}`)
            .sort(),
        );
        expect(records.folders().filter((folder) => !existsSync(folder))).toEqual([]);
        expect(records.sleepers().length).toBeGreaterThanOrEqual(4);
        expect(records.sleepers().filter((pid) => !processLive(pid))).toEqual([]);
      },
    );

    it("passes a smoke mode whose driver removed its folders, with no qualifier sweep", () => {
      const count = join(root, "qualifier-ps-calls.txt");
      const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();

      const bin = dirname(
        writeExecutable(
          "ps",
          [
            'if [ -z "$DOCKS_KIT_QUALIFY_RUN" ]; then',
            `  calls=$(cat ${shellQuote(count)} 2>/dev/null || echo 0)`,
            `  echo $((calls + 1)) > ${shellQuote(count)}`,
            "fi",
            `exec ${shellQuote(realPs)} "$@"`,
          ].join("\n"),
        ),
      );
      const records = join(root, "removed-driver-records.txt");
      const copy = smokeCopy({ deadline: "60_000" }, stubDriver(records));

      const extensions = join(copy, "SoT", ".omp", "plugin", "extensions");
      const extensionsMode = statSync(extensions).mode & 0o777;
      chmodSync(extensions, 0o555);
      let run: Run;
      try {
        run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
          script: join(copy, "cli", "scripts", "omp-qualify.ts"),
          pathFirst: bin,
        });
      } finally {
        chmodSync(extensions, extensionsMode);
      }
      expectSummary(run, "UNAVAILABLE smoke", 3);
      expect(
        smokeModes(run)
          .slice(0, 4)
          .map((mode) => [mode["status"], mode["release"] ?? null, mode["present"] ?? null]),
      ).toEqual([
        ["pass", null, null],
        ["pass", null, null],
        ["pass", null, null],
        ["pass", null, null],
      ]);

      expect(fileLines(count)).toEqual(["2"]);
      const folders = driverRecords(records).flatMap((record) => [record.scratch, record.registry]);
      expect(folders).toHaveLength(8);
      expect(folders.filter((folder) => existsSync(folder))).toEqual([]);
    });

    it("keeps the folders of a smoke mode and makes it invalid when ps fails during its sweep", () => {
      const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();

      const bin = dirname(
        writeExecutable(
          "ps",
          [
            `if [ -n "$DOCKS_KIT_QUALIFY_RUN" ]; then echo 'ps stub: refused' >&2; exit 1; fi`,
            `exec ${shellQuote(realPs)} "$@"`,
          ].join("\n"),
        ),
      );

      const live = "4f2b5c6d-8e9f-4a0b-9c1d-3e4f5a6b7c8d";
      const next = "6b4d7e8f-0a1b-4c2d-9e3f-5a6b7c8d9e0f";
      const detached = "5a3c6d7e-9f0a-4b1c-8d2e-4f5a6b7c8d9e";
      const json = (name: string, value: unknown): string => {
        const path = join(root, `daemon-${name}.json`);
        writeFileSync(path, JSON.stringify(value));
        return path;
      };
      const unit = (id: string, state: string, hold: string): unknown => ({
        id,
        state,
        policy: { hold },
      });
      const listing = (...units: unknown[]): unknown => ({
        daemon: { pid: 1 },
        reports: [{ units }],
      });
      const first = json(
        "first",
        listing(unit(live, "ready", "leases"), unit(detached, "ready", "detached")),
      );
      const stoppedDetached = json(
        "stopped-detached",
        listing(unit(live, "exited", "leases"), unit(detached, "exited", "detached")),
      );
      const twoToStop = json(
        "two-to-stop",
        listing(
          unit(live, "ready", "leases"),
          unit(next, "ready", "leases"),
          unit(detached, "ready", "detached"),
        ),
      );
      const nextDetached = json(
        "next-detached",
        listing(
          unit(live, "exited", "leases"),
          unit(next, "ready", "detached"),
          unit(detached, "ready", "detached"),
        ),
      );
      const wrongReply = json("wrong-reply", unit(detached, "exited", "detached"));
      const rightReply = json("right-reply", unit(live, "exited", "leases"));

      const copy = smokeCopy({ modes: ["load"] });
      for (const [name, daemon, pathFirst, reason, stops] of [
        ["ps-refused", undefined, bin, "the processes could not be listed", []],
        [
          "stop-reply",
          { lists: [first], stop: wrongReply },
          undefined,
          `the daemon cleanup failed: omp ps stop ${live} --json reported the unit ${detached}, not ${live}`,
          [live],
        ],
        [
          "stop-listing",
          { lists: [first, stoppedDetached], stop: rightReply },
          undefined,
          `the daemon cleanup failed: after omp ps stop ${live}, the unit ${detached}, detached and ready in the first listing, is exited`,
          [live],
        ],
        [
          "next-detached",
          { lists: [twoToStop, nextDetached], stop: rightReply },
          undefined,
          `the daemon cleanup failed: the unit ${next} became detached after the first listing`,
          [live],
        ],
      ] as const) {
        const records = join(root, `unswept-${name}-omp.txt`);
        const folders = (): string[] =>
          recordedFolders(records).flatMap((record) => [record.scratch, record.registry]);
        removeAfterTest(() => [...new Set(folders())]);
        const run = qualify(recordingOmp(records, daemon), ["--checks", "smoke"], "9.9.9", {
          script: join(copy, "cli", "scripts", "omp-qualify.ts"),
          ...(pathFirst === undefined ? {} : { pathFirst }),
        });
        expectSummary(run, "INVALID smoke", 1);
        const [load] = smokeModes(run);
        expectEmptyAttribution(load);
        expect([name, load?.["exit"], fileLines(`${records}.stops`)]).toEqual([name, 3, stops]);
        const used = [...new Set(folders())];
        expect(used).toHaveLength(2);
        const retained = String(load?.["stdout"] ?? "")
          .split("\n")
          .filter((line) => line.startsWith("cleanup: retained "));
        expect(retained).toHaveLength(2);
        for (const folder of used)
          expect(
            retained.find((line) => line.startsWith(`cleanup: retained ${folder}: `)),
          ).toContain(`cleanup: retained ${folder}: ${reason}`);
        expect([...presentLines(run)].sort()).toEqual(
          used.map((folder) => `present after driver exit ${folder}`).sort(),
        );
        expect(used.filter((folder) => !existsSync(folder))).toEqual([]);
      }
    });

    function freshScanCleanup(
      name: string,
      setup: { readonly member?: boolean; readonly stallBarrier?: boolean },
    ): { retained: string[]; members: string[] } {
      const live = "4f2b5c6d-8e9f-4a0b-9c1d-3e4f5a6b7c8d";
      const detached = "5a3c6d7e-9f0a-4b1c-8d2e-4f5a6b7c8d9e";
      const json = (file: string, value: unknown): string => {
        const path = join(root, `${name}-${file}.json`);
        writeFileSync(path, JSON.stringify(value));
        return path;
      };
      const daemon = setup.stallBarrier
        ? undefined
        : {
            lists: [
              json("list", {
                daemon: { pid: 1 },
                reports: [
                  {
                    units: [
                      { id: live, state: "ready", policy: { hold: "leases" } },
                      { id: detached, state: "ready", policy: { hold: "detached" } },
                    ],
                  },
                ],
              }),
            ],
            stop: json("stop", { id: detached, state: "exited", policy: { hold: "detached" } }),
          };
      const records = join(root, `${name}-omp.txt`);
      const members = join(root, `${name}-members.txt`);
      const release = releaseAfterTest(members);
      removeAfterTest(() => [
        ...new Set(recordedFolders(records).flatMap((record) => [record.scratch, record.registry])),
      ]);
      const memberScript = `n=0; while kill -0 "$1" 2>/dev/null && [ ! -e ${shellQuote(release)} ] && [ "$n" -lt ${String(LIFETIME_STEPS)} ]; do sleep 0.1; n=$((n + 1)); done`;
      const spawnMember = [
        `const member = require("node:child_process").spawn("sh", ["-c", ${JSON.stringify(memberScript)}, "member", process.env.DRIVER_PID],`,
        '  { detached: true, stdio: "ignore" });',
        `require("node:fs").appendFileSync(${JSON.stringify(members)}, \`\${member.pid}\\n\`);`,
        "member.unref();",
      ].join(" ");
      const recording = recordingOmp(records, daemon);
      const omp = setup.member
        ? writeExecutable(
            "omp",
            [
              `if [ -n "$DOCKS_KIT_TALK_DIR" ] && [ "$1" != --version ] && [ "$1" != ps ] && mkdir ${shellQuote(`${members}.lock`)} 2>/dev/null; then`,
              `  DRIVER_PID=$PPID ${shellQuote(BUN_RUNTIME)} -e ${shellQuote(spawnMember)}`,
              "fi",
              `exec ${shellQuote(recording)} "$@"`,
            ].join("\n"),
          )
        : recording;
      const copy = smokeCopy({ modes: ["load"], stallBarrier: setup.stallBarrier ?? false });
      const run = qualify(omp, ["--checks", "smoke"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID smoke", 1);
      const [load] = smokeModes(run);
      expectEmptyAttribution(load);
      expect(load?.["exit"]).toBe(3);
      const used = [
        ...new Set(recordedFolders(records).flatMap((record) => [record.scratch, record.registry])),
      ];
      expect(used).toHaveLength(2);
      expect(used.filter((folder) => !existsSync(folder))).toEqual([]);
      const retained = String(load?.["stdout"] ?? "")
        .split("\n")
        .filter((line) => line.startsWith("cleanup: retained "));
      expect(retained).toHaveLength(2);
      const reason = setup.stallBarrier
        ? "a setup call or a registry scan of the run did not settle within the cleanup budget"
        : `the daemon cleanup failed: omp ps stop ${live} --json reported the unit ${detached}, not ${live}`;
      for (const folder of used)
        expect(retained.find((line) => line.startsWith(`cleanup: retained ${folder}: `))).toContain(
          `cleanup: retained ${folder}: ${reason}`,
        );
      return { retained, members: fileLines(members) };
    }

    it.skipIf(process.platform !== "linux")(
      "names the live run member that the fresh member scan found after a failed daemon call",
      () => {
        const { retained, members } = freshScanCleanup("fresh-live", { member: true });
        expect(members).toHaveLength(1);
        for (const line of retained) {
          const listed =
            /; the process\(es\) ([\d, ]+) of the run did not end by the sweep cutoff; the sweep sent no signal/.exec(
              line,
            )?.[1];
          expect(listed?.split(", ")).toContain(members[0]!);
          expect(line).not.toContain("the fresh member scan found no run member");
        }
      },
    );

    it("names the empty fresh member scan after a failed daemon call", () => {
      const { retained } = freshScanCleanup("fresh-empty", {});
      for (const line of retained)
        expect(line).toMatch(/; the fresh member scan found no run member$/);
    });

    it("names no fresh member scan when the retention barrier does not settle", () => {
      const { retained } = freshScanCleanup("fresh-stalled", { stallBarrier: true });
      for (const line of retained)
        expect(line).toMatch(/; no member scan ran, as setup or scan work did not stop$/);
    });
  },
);
