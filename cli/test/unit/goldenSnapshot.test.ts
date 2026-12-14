import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { payloadPaths, payloadText } from "../../src/payload";
import {
  normalizeOutput,
  pinNormalizer,
  seededTreeProblems,
  snapshotTree,
  snapshotTreeResult,
  writeSeededTree,
  type SeededTree,
} from "../lib/goldenSnapshot";
import { floorVersion, verifiedVersion } from "../lib/toolchainManifest";

function withSnapshotRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "golden-snapshot-test-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const SEED: SeededTree = {
  root: ".pi/agent/intercom",
  files: { "config.json": '{\r\n  "user": true\r\n}\r\n', "notes/marker": "kept\n" },
};

describe("snapshotTree", () => {
  it("names a payload copy by its SoT path and records a changed copy by its digest", () => {
    withSnapshotRoot((root) => {
      const [copied, changed] = payloadPaths("SoT/.omp/plugin/rules/");
      if (copied === undefined || changed === undefined) throw new Error("no two payload rules");
      writeFileSync(join(root, "copy.md"), payloadText(copied));
      writeFileSync(join(root, "changed.md"), `${payloadText(changed)}x`);
      writeFileSync(join(root, "crlf.md"), payloadText(copied).replaceAll("\n", "\r\n"));

      expect(snapshotTree(root)).toEqual({
        "copy.md": `payload:${copied}`,
        "changed.md": expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        "crlf.md": expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      });
    });
  });
});

describe("pinNormalizer", () => {
  const row = (cells: ReadonlyArray<string>): string =>
    cells.map((cell, index) => (index < cells.length - 1 ? cell.padEnd(9) : cell)).join(" ");
  const report = (installed: string, floor: string, verified: string): string =>
    `${row(["omp", installed, floor, verified, "ok"])}\n`;
  const pins = (floor: string, verified: string) => ({ omp: { floor, verified }, git: {} });

  it("gives the same text for a pin of another length, and keeps a value that is no pin", () => {
    const short = pinNormalizer(pins("19.5.1", "19.5.1"))(report("19.5.1", "19.5.1", "19.5.1"));
    const long = pinNormalizer(pins("19.10.1", "19.10.1"))(report("19.10.1", "19.10.1", "19.10.1"));
    const stale = pinNormalizer(pins("19.10.1", "19.10.1"))(report("19.5.1", "19.10.1", "19.10.1"));

    expect(long).toBe(short);
    expect(short).toContain("<PIN:omp.floor|omp.verified> <PIN:omp.floor|omp.verified> ok");
    expect(stale).not.toBe(short);
    expect(stale).toContain("19.5.1");
  });

  it("names the floor and the verified pin apart when their values differ", () => {
    expect(pinNormalizer(pins("19.4.0", "19.5.1"))(report("19.5.1", "19.4.0", "19.5.1"))).toBe(
      `${"omp".padEnd(9)} <PIN:omp.verified> <PIN:omp.floor> <PIN:omp.verified> ok\n`,
    );
  });

  it("replaces a pin only as a whole version", () => {
    const normalize = pinNormalizer({ bun: { floor: "1.4.5", verified: "1.4.5-beta" } });

    expect(normalize("bun 1.4.5-beta, 1.4.5, 11.4.5, 1.4.50, 1.4.5.1, bun-v1.4.5, 1.4.5.")).toBe(
      "bun <PIN:bun.verified>, <PIN:bun.floor>, 11.4.5, 1.4.50, 1.4.5.1, bun-v1.4.5, <PIN:bun.floor>.",
    );
  });
});

describe("normalizeOutput", () => {
  it("replaces each toolchain pin with a placeholder that names its tool, and keeps any other version", () => {
    const output = `omp ${verifiedVersion("omp")} bun ${floorVersion("bun")} npm 0.0.1\n`;

    expect(normalizeOutput(output, "/golden-home", "/golden-stubs")).toMatch(
      /^omp <PIN:[a-z.|]*omp\.verified> bun <PIN:bun\.floor[a-z.|]*> npm 0\.0\.1\n$/,
    );
  });
});

describe("snapshotTreeResult", () => {
  it("gives the whole snapshot of a readable tree", () => {
    withSnapshotRoot((root) => {
      mkdirSync(join(root, "plugin"));
      writeFileSync(join(root, "plugin", "talk.js"), "bundle\n");

      expect(snapshotTreeResult(root)).toEqual({ kind: "snapshot", tree: snapshotTree(root) });
    });
  });

  // A permission does not stop root, and Windows ignores the POSIX mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "gives a problem and no partial snapshot when a file cannot be read",
    () => {
      withSnapshotRoot((root) => {
        writeFileSync(join(root, "a-readable"), "kept\n");
        writeFileSync(join(root, "b-unreadable"), "secret\n");
        chmodSync(join(root, "b-unreadable"), 0o000);

        // The whole result: a failure holds no tree, so no partial snapshot leaks out.
        expect(snapshotTreeResult(root)).toEqual({
          kind: "failed",
          problem: expect.stringMatching(/^ {2}the snapshot of HOME cannot be read: .*EACCES/),
        });
      });
    },
  );
});

describe("seededTreeProblems", () => {
  it("finds no problem when the seeded folder keeps its bytes and entries", () => {
    withSnapshotRoot((root) => {
      writeSeededTree(root, SEED);

      expect(seededTreeProblems(root, SEED)).toEqual([]);
    });
  });

  // A permission does not stop root, and Windows ignores the POSIX mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a seeded file that cannot be read as a problem, without a throw",
    () => {
      withSnapshotRoot((root) => {
        writeSeededTree(root, SEED);
        chmodSync(join(root, ".pi", "agent", "intercom", "config.json"), 0o000);

        expect(seededTreeProblems(root, SEED)).toEqual([
          expect.stringMatching(
            /^ {2}seeded file \.pi\/agent\/intercom\/config\.json cannot be read: .*EACCES/,
          ),
        ]);
      });
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a seeded folder that cannot be listed as a problem, without a throw",
    () => {
      withSnapshotRoot((root) => {
        writeSeededTree(root, SEED);
        const notes = join(root, ".pi", "agent", "intercom", "notes");
        chmodSync(notes, 0o000);
        try {
          expect(seededTreeProblems(root, SEED)).toEqual([
            expect.stringMatching(
              /^ {2}seeded folder \.pi\/agent\/intercom entries cannot be read: .*EACCES/,
            ),
            expect.stringMatching(
              /^ {2}seeded file \.pi\/agent\/intercom\/notes\/marker cannot be read: .*EACCES/,
            ),
          ]);
        } finally {
          // The cleanup must list the folder.
          chmodSync(notes, 0o700);
        }
      });
    },
  );

  it("compares raw bytes, so a CRLF to LF rewrite is a problem", () => {
    withSnapshotRoot((root) => {
      writeSeededTree(root, SEED);
      writeFileSync(
        join(root, ".pi", "agent", "intercom", "config.json"),
        '{\n  "user": true\n}\n',
      );

      expect(seededTreeProblems(root, SEED)).toEqual([
        "  seeded file .pi/agent/intercom/config.json changed its bytes",
      ]);
    });
  });

  it("reports a new entry, such as a sync lock file, and a missing entry", () => {
    withSnapshotRoot((root) => {
      writeSeededTree(root, SEED);
      const folder = join(root, ".pi", "agent", "intercom");
      writeFileSync(join(folder, ".docks-kit-sync-lock.db"), "");
      rmSync(join(folder, "notes", "marker"));

      expect(seededTreeProblems(root, SEED)).toEqual([
        '  seeded folder .pi/agent/intercom entries differ: expected ["config.json","notes","notes/marker"] actual [".docks-kit-sync-lock.db","config.json","notes"]',
        "  seeded file .pi/agent/intercom/notes/marker is missing",
      ]);
    });
  });

  it.skipIf(process.platform === "win32")(
    "reports each missing file when one name with a line break joins like two expected names",
    () => {
      withSnapshotRoot((root) => {
        const seed: SeededTree = { root: "seeded", files: { a: "first\n", b: "second\n" } };
        writeSeededTree(root, seed);
        const folder = join(root, "seeded");
        rmSync(join(folder, "a"));
        rmSync(join(folder, "b"));
        writeFileSync(join(folder, "a\nb"), "joined\n");

        expect(seededTreeProblems(root, seed)).toEqual([
          '  seeded folder seeded entries differ: expected ["a","b"] actual ["a\\nb"]',
          "  seeded file seeded/a is missing",
          "  seeded file seeded/b is missing",
        ]);
      });
    },
  );

  it("reports a seeded folder that the run removed", () => {
    withSnapshotRoot((root) => {
      writeSeededTree(root, SEED);
      rmSync(join(root, ".pi"), { recursive: true });

      expect(seededTreeProblems(root, SEED)).toEqual([
        "  seeded folder .pi/agent/intercom is missing",
      ]);
    });
  });
});

describe("snapshotTree", () => {
  it("hashes binary CRLF bytes without text normalization", () => {
    withSnapshotRoot((root) => {
      writeFileSync(join(root, "with-crlf.mp3"), Buffer.from([0x61, 0x0d, 0x0a, 0x62]));
      writeFileSync(join(root, "with-lf.mp3"), Buffer.from([0x61, 0x0a, 0x62]));

      const tree = snapshotTree(root);
      expect(tree["with-crlf.mp3"]).not.toBe(tree["with-lf.mp3"]);
    });
  });

  it("still canonicalizes CRLF in explicitly textual artifacts", () => {
    withSnapshotRoot((root) => {
      writeFileSync(join(root, "with-crlf.txt"), "a\r\nb");
      writeFileSync(join(root, "with-lf.txt"), "a\nb");

      const tree = snapshotTree(root);
      expect(tree["with-crlf.txt"]).toBe(tree["with-lf.txt"]);
    });
  });

  it("normalizes absolute symlink targets under the snapshot home", () => {
    withSnapshotRoot((root) => {
      mkdirSync(join(root, "links"));
      symlinkSync(join(root, "destination"), join(root, "links", "current"));

      expect(snapshotTree(root)["links/current"]).toBe("link:<HOME>/destination");
    });
  });
});
