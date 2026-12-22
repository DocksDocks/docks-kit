import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scanRun } from "../../../.agents/skills/verify/scripts/processSweep.ts";

describe("processSweep concrete per-PID read failures", () => {
  it.skipIf(process.platform !== "linux")(
    "preserves the first concrete /proc read failure when another PID read stalls",
    async () => {
      let failedPid: number | undefined;
      const started = Date.now();
      const result = await scanRun(
        { markers: ["sweep-concrete-eio"], folders: [] },
        started + 5_000,
        "linux",
        (path) => {
          if (path === `/proc/${String(process.pid)}/stat`) {
            return Promise.resolve(readFileSync(path));
          }
          const match = /^\/proc\/(\d+)\/environ$/.exec(path);
          if (match !== null) {
            const pid = Number(match[1]);
            if (failedPid === undefined) {
              failedPid = pid;
              return Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }));
            }
            return new Promise<Buffer>(() => {});
          }
          return Promise.resolve(readFileSync(path));
        },
      );
      expect(failedPid).toBeDefined();
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(result).toEqual({
        failure: `/proc/${String(failedPid)}/environ cannot be read (EIO)`,
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "preserves a later concrete /proc read failure at cutoff instead of replacing it with a generic cutoff failure",
    async () => {
      let stalledPid: number | undefined;
      let failedPid: number | undefined;
      const result = await scanRun(
        { markers: ["sweep-concrete-eio-at-cutoff"], folders: [] },
        Date.now() + 300,
        "linux",
        (path) => {
          if (path === `/proc/${String(process.pid)}/stat`) {
            return Promise.resolve(readFileSync(path));
          }
          const match = /^\/proc\/(\d+)\/environ$/.exec(path);
          if (match !== null) {
            const pid = Number(match[1]);
            if (stalledPid === undefined) {
              stalledPid = pid;
              return new Promise<Buffer>(() => {});
            }
            if (failedPid === undefined) {
              failedPid = pid;
              return Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }));
            }
            return Promise.resolve(Buffer.from(""));
          }
          return Promise.resolve(readFileSync(path));
        },
      );
      expect(stalledPid).toBeDefined();
      expect(failedPid).toBeDefined();
      expect(result).toEqual({
        failure: `/proc/${String(failedPid)}/environ cannot be read (EIO)`,
      });
    },
  );
});
