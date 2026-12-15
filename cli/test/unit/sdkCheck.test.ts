import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BunCall,
  type BunResult,
  allowListEnv,
  bunRunner,
  companionPinMismatches,
  countResult,
  nativeAddon,
  sdkCheck,
  sdkDeclarations,
} from "../../scripts/sdk-check";
import { tempDir } from "../lib/extensions/harness";

afterEach(() => {
  vi.unstubAllEnvs();
});

const ADDON = nativeAddon(process.platform, process.arch);

function lockedCheckout(): string {
  const checkout = tempDir("sdk-check-");
  mkdirSync(join(checkout, "cli", "sdk-check"), { recursive: true });
  writeFileSync(join(checkout, "cli", "sdk-check", "package.json"), JSON.stringify(CHECK_MANIFEST));
  writeFileSync(join(checkout, "cli", "sdk-check", "bun.lock"), "{}\n");
  return checkout;
}

function checkLines(
  checkout: string,
  run: (call: BunCall) => BunResult,
  execPath = join(tempDir("sdk-bun-"), "bun"),
  results: Array<boolean> = [],
): ReadonlyArray<string> {
  const lines: Array<string> = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    results.push(sdkCheck(checkout, { execPath, run }));
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
  return lines;
}

function writeInstall(project: string, addon: boolean): void {
  const modules = join(project, "node_modules");
  mkdirSync(join(modules, "@oh-my-pi", "pi-coding-agent"), { recursive: true });
  writeFileSync(
    join(modules, "@oh-my-pi", "pi-coding-agent", "package.json"),
    JSON.stringify(SDK_MANIFEST),
  );
  if (!addon) return;
  mkdirSync(join(modules, ADDON.leaf), { recursive: true });
  writeFileSync(join(modules, ADDON.leaf, ADDON.file), "addon");
}

const FAILED: BunResult = { ok: false, stdout: "", output: "" };
const INSTALLED: BunResult = { ok: true, stdout: "", output: "" };
const RUN_LOCK = join("cli", "sdk-check", "check-sdk.lock");

const SDK_MANIFEST = {
  name: "@oh-my-pi/pi-coding-agent",
  version: "19.2.1",
  dependencies: { "@oh-my-pi/omptype": "19.2.1", "@oh-my-pi/pi-ai": "19.2.1", zod: "4.6.6" },
};
const CHECK_MANIFEST = {
  devDependencies: {
    "@oh-my-pi/omptype": "19.2.1",
    "@oh-my-pi/pi-ai": "19.2.1",
    "@oh-my-pi/pi-coding-agent": "19.2.1",
  },
};

describe("SDK declarations", () => {
  it("names an @oh-my-pi key and an npm alias to an @oh-my-pi package in the given sections", () => {
    const manifest = {
      dependencies: { effect: "4.1.7", wire: "npm:@oh-my-pi/pi-wire@19.2.1" },
      devDependencies: { "@oh-my-pi/pi-ai": "19.2.1", vitest: "npm:vitest@5.1.2" },
      peerDependencies: { "@oh-my-pi/pi-tui": "19.2.1" },
    };
    expect(sdkDeclarations(manifest, ["dependencies", "devDependencies"])).toEqual([
      "dependencies aliases wire to npm:@oh-my-pi/pi-wire@19.2.1",
      "devDependencies names @oh-my-pi/pi-ai",
    ]);
  });
});

describe("check:sdk", () => {
  it("refuses to install the check package without its lockfile", () => {
    const checkout = tempDir("sdk-check-");
    mkdirSync(join(checkout, "cli", "sdk-check"), { recursive: true });
    writeFileSync(
      join(checkout, "cli", "sdk-check", "package.json"),
      JSON.stringify(CHECK_MANIFEST),
    );
    const lines: Array<string> = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      expect(sdkCheck(checkout)).toBe(false);
    } finally {
      log.mockRestore();
    }
    expect(lines).toEqual([
      "[check:sdk] FAIL cli/sdk-check/bun.lock is missing, so no install ran",
    ]);
    expect(existsSync(join(checkout, "cli", "sdk-check", "node_modules"))).toBe(false);
  });

  it("gives each Bun child only PATH and private folders", () => {
    vi.stubEnv("BUN_CONFIG_NO_VERIFY", "1");
    vi.stubEnv("npm_config_registry", "https://registry.example");
    const checkout = lockedCheckout();
    const calls: Array<BunCall> = [];
    let realRoot = "";
    const lines = checkLines(checkout, (call) => {
      calls.push(call);
      realRoot = realpathSync.native(dirname(call.cwd));
      return { ok: false, stdout: "", output: "error: IntegrityCheckFailed" };
    });
    expect(lines).toEqual([
      "[check:sdk] ok cli/sdk-check/bun.lock exists, so the install is locked",
      "[check:sdk] FAIL the locked install of cli/sdk-check failed",
    ]);
    const [install] = calls;
    expect(calls).toHaveLength(1);
    expect(install?.args).toEqual([
      "install",
      "--frozen-lockfile",
      "--linker",
      "hoisted",
      "--no-env-file",
    ]);
    const root = dirname(install?.cwd ?? checkout);
    expect(install?.cwd).toBe(join(root, "project"));
    expect(realRoot.startsWith(checkout)).toBe(false);
    expect(install?.env).toEqual(allowListEnv(root));
    expect(Object.keys(install?.env ?? {}).sort()).toEqual(
      [
        "APPDATA",
        "BUN_INSTALL_CACHE_DIR",
        "HOME",
        "LOCALAPPDATA",
        "PATH",
        "PI_NATIVES_DIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "USERPROFILE",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
      ].sort(),
    );
    for (const [name, value] of Object.entries(install?.env ?? {})) {
      if (name !== "PATH") expect(value.startsWith(root), name).toBe(true);
    }
    expect(existsSync(root)).toBe(false);
  });

  it("gives each check child the private environment and the isolation flags", () => {
    const checkout = lockedCheckout();
    const calls: Array<BunCall> = [];
    checkLines(checkout, (call) => {
      calls.push(call);
      if (call.args[0] !== "install") return FAILED;
      writeInstall(call.cwd, true);
      return INSTALLED;
    });
    const [install, ...checks] = calls;
    expect(checks).toHaveLength(4);
    for (const call of checks) {
      expect(call.env, call.args.join(" ")).toEqual(install?.env);
      expect(call.cwd).toBe(checkout);
      expect(call.args.slice(0, 2), call.args.join(" ")).toEqual(["--no-env-file", "--no-install"]);
    }
  });

  it("holds a checkout lock: a second run refuses, and a run removes its own lock", () => {
    const checkout = lockedCheckout();
    const lock = join(checkout, RUN_LOCK);
    writeFileSync(lock, "4242\n");
    const calls: Array<BunCall> = [];
    const results: Array<boolean> = [];
    const refused = checkLines(
      checkout,
      (call) => {
        calls.push(call);
        return FAILED;
      },
      undefined,
      results,
    );
    expect(calls).toHaveLength(0);
    expect(results).toEqual([false]);
    expect(refused.at(-1)).toBe(
      `[check:sdk] FAIL another check:sdk run holds ${RUN_LOCK}; remove it when no run is active`,
    );
    expect(readFileSync(lock, "utf8")).toBe("4242\n");

    unlinkSync(lock);
    const held: Array<boolean> = [];
    checkLines(checkout, () => {
      held.push(existsSync(lock));
      return FAILED;
    });
    expect(held).toEqual([true]);
    expect(existsSync(lock)).toBe(false);
  });

  it("stops a Bun child that runs past its deadline", () => {
    const started = Date.now();
    const result = bunRunner(200).run({
      args: ["-e", "for (;;) {}"],
      cwd: tempDir("sdk-child-"),
      env: { PATH: process.env["PATH"] ?? "" },
    });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("did not end within 0.2 s");
  });

  it("reports a cleanup failure and still removes the temporary project", () => {
    const checkout = lockedCheckout();
    const tools = '{"scratch_new":{}}';
    writeFileSync(join(checkout, "cli", "sdk-check", "hygiene-tools.json"), tools);
    const linked = join(checkout, "cli", "sdk-check", "node_modules");
    let root = "";
    const results: Array<boolean> = [];
    const lines = checkLines(
      checkout,
      (call) => {
        if (call.args[0] === "install") {
          root = dirname(call.cwd);
          writeInstall(call.cwd, true);
          return INSTALLED;
        }
        if (lstatSync(linked).isSymbolicLink()) {
          unlinkSync(linked);
          mkdirSync(linked);
          writeFileSync(join(linked, "kept"), "kept");
        }
        const script = call.args.at(-1) ?? "";
        const name = script.endsWith("approval-check.ts") ? "approval" : "catalog";
        const stdout = script.endsWith("tool-schemas.ts")
          ? tools
          : script.endsWith("-check.ts")
            ? `${name}: 1 cases, 0 differences\n`
            : "";
        return { ok: true, stdout, output: stdout };
      },
      undefined,
      results,
    );
    const failures = lines.filter((line) => line.includes(" FAIL "));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(
      `[check:sdk] FAIL could not remove ${join("cli", "sdk-check", "node_modules")}: `,
    );
    expect(results).toEqual([false]);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(join(checkout, RUN_LOCK))).toBe(false);
  });

  it.each([
    { label: "a missing addon", addon: false, besideBun: false },
    { label: "an addon beside Bun", addon: true, besideBun: true },
  ])("refuses without the verified native addon: $label", ({ addon, besideBun }) => {
    const checkout = lockedCheckout();
    const execPath = join(tempDir("sdk-bun-"), "bun");
    if (besideBun) writeFileSync(join(dirname(execPath), ADDON.file), "other addon");
    const calls: Array<BunCall> = [];
    const lines = checkLines(
      checkout,
      (call) => {
        calls.push(call);
        writeInstall(call.cwd, addon);
        return { ok: true, stdout: "", output: "" };
      },
      execPath,
    );
    expect(calls).toHaveLength(1);
    expect(lines.at(-1)).toBe(
      besideBun
        ? `[check:sdk] FAIL ${join(dirname(execPath), ADDON.file)} could load in place of the verified native addon`
        : `[check:sdk] FAIL the verified native addon ${ADDON.leaf}/${ADDON.file} is not in the install`,
    );
    expect(
      lstatSync(join(checkout, "cli", "sdk-check", "node_modules"), { throwIfNoEntry: false }),
    ).toBe(undefined);
  });

  it.each(["a folder", "a dangling link", "a link to another folder"])(
    "replaces a stale node_modules: %s",
    (stale) => {
      const checkout = lockedCheckout();
      const linked = join(checkout, "cli", "sdk-check", "node_modules");
      const other = join(tempDir("sdk-other-"), "modules");
      mkdirSync(other);
      writeFileSync(join(other, "kept"), "kept");
      if (stale === "a folder") {
        mkdirSync(linked);
        writeFileSync(join(linked, "stale"), "stale");
      } else {
        symlinkSync(
          stale === "a dangling link" ? join(checkout, "missing") : other,
          linked,
          "junction",
        );
      }
      let project = "";
      const seen: Array<string> = [];
      const lines = checkLines(checkout, (call) => {
        if (call.args[0] === "install") {
          writeInstall(call.cwd, true);
          project = realpathSync.native(join(call.cwd, "node_modules"));
          return { ok: true, stdout: "", output: "" };
        }
        seen.push(realpathSync.native(linked));
        expect(existsSync(join(linked, "stale"))).toBe(false);
        return FAILED;
      });
      expect(lines).toContain(
        "[check:sdk] ok locked install in a temporary project with an allow-list environment",
      );
      expect(new Set(seen)).toEqual(new Set([project]));
      expect(lstatSync(linked, { throwIfNoEntry: false })).toBe(undefined);
      expect(readFileSync(join(other, "kept"), "utf8")).toBe("kept");
    },
  );

  it("accepts companion pins that equal the pins of the installed SDK", () => {
    expect(companionPinMismatches(CHECK_MANIFEST, SDK_MANIFEST)).toEqual([]);
  });

  it("names a companion that the check package pins at another version or not at all", () => {
    const checkManifest = {
      devDependencies: { "@oh-my-pi/pi-ai": "19.2.0", "@oh-my-pi/pi-coding-agent": "19.2.1" },
    };
    expect(companionPinMismatches(checkManifest, SDK_MANIFEST)).toEqual([
      "@oh-my-pi/omptype undefined, @oh-my-pi/pi-coding-agent requires 19.2.1",
      "@oh-my-pi/pi-ai 19.2.0, @oh-my-pi/pi-coding-agent requires 19.2.1",
    ]);
  });

  it("names a companion that the installed SDK no longer requires", () => {
    const sdkManifest = { ...SDK_MANIFEST, dependencies: { "@oh-my-pi/pi-ai": "19.2.1" } };
    expect(companionPinMismatches(CHECK_MANIFEST, sdkManifest)).toEqual([
      "@oh-my-pi/omptype 19.2.1, @oh-my-pi/pi-coding-agent requires undefined",
    ]);
  });

  it("passes a count check only on exit 0 with its own summary of at least one case and no difference", () => {
    expect(countResult("approval", true, "approval: 12 cases, 0 differences\n")).toEqual({
      ok: true,
      line: "approval: 12 cases, 0 differences",
    });
    expect(countResult("catalog", true, "")).toEqual({
      ok: false,
      line: "catalog: the check printed no count",
    });
    expect(countResult("approval", true, "approval: 0 cases, 0 differences\n").ok).toBe(false);
    expect(countResult("approval", true, "approval: 3 cases, 1 differences\n").ok).toBe(false);
    expect(countResult("approval", false, "approval: 12 cases, 0 differences\n").ok).toBe(false);
    expect(countResult("catalog", true, "approval: 12 cases, 0 differences\n").ok).toBe(false);
  });
});
