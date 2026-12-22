import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isObject, isObjectOrArray } from "effect/Predicate";
import { fetchJson } from "./deadlines.ts";

const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const SLSA_V1 = "https://slsa.dev/provenance/v1";
const CHILD_TIMEOUT_MS = 300_000;
const FETCH_TIMEOUT_MS = 60_000;
const VERIFY_CONCURRENCY = 6;

interface LockEntry {
  readonly key: string;
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
}

const { values } = parseArgs({
  options: {
    base: { type: "string" },
    version: { type: "string" },
    scope: { type: "string" },
    repo: { type: "string" },
    workflow: { type: "string" },
    "source-ref": { type: "string" },
    commit: { type: "string" },
    out: { type: "string" },
  },
  strict: true,
});

function required(name: keyof typeof values): string {
  const value = values[name];
  if (typeof value !== "string" || value === "") {
    console.error(`sdk-lock-verify: --${name} is required`);
    process.exit(2);
  }
  return value;
}

const base = required("base");
const version = required("version");
const scope = required("scope");
const repo = required("repo");
const workflow = required("workflow");
const sourceRef = required("source-ref");
const commit = required("commit");
const out = resolve(required("out"));

const sdk = join(out, "sdk");
const tgz = join(out, "tgz");
const cache = join(out, "cache");
const npmrc = join(out, "npmrc");
for (const dir of [sdk, tgz, cache]) mkdirSync(dir, { recursive: true });
writeFileSync(npmrc, "");
const childEnv = {
  PATH: process.env["PATH"] ?? "",
  BUN_INSTALL_CACHE_DIR: cache,
  npm_config_cache: join(cache, "npm"),
  npm_config_userconfig: npmrc,
};

function runAsync(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string> | "inherit" = childEnv,
): Promise<string> {
  const { promise, resolve: done, reject } = Promise.withResolvers<string>();
  const child = spawn(command, [...args], {
    cwd,
    env: env === "inherit" ? process.env : env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, CHILD_TIMEOUT_MS);
  const call = `${command} ${args.join(" ")}`;
  child.on("error", (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.on("close", (status) => {
    clearTimeout(timer);
    if (timedOut) {
      reject(new Error(`${call} did not end within ${CHILD_TIMEOUT_MS / 1000} s`));
      return;
    }
    if (status !== 0) {
      reject(new Error(`${call} exited ${status}: ${stderr.trim()}`));
      return;
    }
    done(stdout);
  });
  return promise;
}

function lockEntries(text: string): ReadonlyMap<string, LockEntry> {
  const lock: unknown = Bun.JSONC.parse(text);
  const packages = isObject(lock) ? lock["packages"] : undefined;
  const entries = new Map<string, LockEntry>();
  if (!isObjectOrArray(packages)) return entries;
  for (const [key, value] of Object.entries(packages)) {
    if (!Array.isArray(value)) continue;
    const [ident, , , integrity]: readonly unknown[] = value;
    if (typeof ident !== "string") continue;
    const at = ident.lastIndexOf("@");
    entries.set(key, {
      key,
      name: ident.slice(0, at),
      version: ident.slice(at + 1),
      integrity: typeof integrity === "string" ? integrity : "",
    });
  }
  return entries;
}

async function changedEntries(): Promise<Array<LockEntry>> {
  const checkout = process.cwd();
  const [baseManifestText, baseLock] = await Promise.all([
    runAsync("git", ["show", `${base}:cli/sdk-check/package.json`], checkout, "inherit"),
    runAsync("git", ["show", `${base}:cli/sdk-check/bun.lock`], checkout, "inherit"),
  ]);
  const baseManifest: unknown = JSON.parse(baseManifestText);
  if (baseManifest === null) throw new TypeError("the base cli/sdk-check/package.json is null");
  if (isObject(baseManifest)) {
    for (const section of ["dependencies", "devDependencies"]) {
      const deps = baseManifest[section];
      if (!isObjectOrArray(deps)) continue;
      for (const name of Object.keys(deps)) {
        if (name.startsWith(scope)) Reflect.set(deps, name, version);
      }
    }
  }
  writeFileSync(join(sdk, "package.json"), `${JSON.stringify(baseManifest, null, 2)}\n`);
  writeFileSync(join(sdk, "bun.lock"), baseLock);
  await runAsync(process.execPath, ["install", "--ignore-scripts", "--lockfile-only"], sdk);

  const before = lockEntries(baseLock);
  return [...lockEntries(readFileSync(join(sdk, "bun.lock"), "utf8")).values()].filter((entry) => {
    const old = before.get(entry.key);
    return (
      old === undefined ||
      old.name !== entry.name ||
      old.version !== entry.version ||
      old.integrity !== entry.integrity
    );
  });
}

let changed: Array<LockEntry>;
try {
  changed = await changedEntries();
} catch (error) {
  console.log(`FAIL lock: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

async function verify(entry: LockEntry): Promise<string | undefined> {
  if (!entry.name.startsWith(scope)) return `outside ${scope}`;
  if (entry.version !== version) return `version ${entry.version}, not ${version}`;
  const spec = `${entry.name}@${entry.version}`;
  const [packSettled, attestSettled] = await Promise.allSettled([
    runAsync("npm", ["pack", spec, "--ignore-scripts", "--json", "--pack-destination", tgz], out),
    fetchJson(`https://registry.npmjs.org/-/npm/v1/attestations/${spec}`, FETCH_TIMEOUT_MS),
  ]);
  if (packSettled.status === "rejected") throw packSettled.reason;
  const packed: unknown = JSON.parse(packSettled.value);
  if (packed === null) throw new TypeError("npm pack returned null");
  const first = isObjectOrArray(packed) ? packed[0] : undefined;
  const filename = isObject(first) ? first["filename"] : undefined;
  if (filename !== undefined && filename !== null && typeof filename !== "string")
    throw new TypeError("npm pack returned a non-string filename");
  const file = join(tgz, filename ?? "");
  const bytes = readFileSync(file);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (integrity !== entry.integrity) return `tarball ${integrity}, lock ${entry.integrity}`;
  if (attestSettled.status === "rejected") throw attestSettled.reason;
  const response = attestSettled.value;
  if (!response.ok) return `attestations HTTP ${response.status}`;
  if (response.body === null || response.body === undefined)
    throw new TypeError("the npm registry returned no attestations response body");
  const attestations = isObject(response.body) ? response.body["attestations"] : undefined;
  if (attestations === undefined || attestations === null) return "no SLSA v1 provenance";
  if (!Array.isArray(attestations))
    throw new TypeError("the npm registry returned a non-array attestations field");
  const slsa: unknown = attestations.find((item: unknown) => {
    if (item === null) throw new TypeError("the npm registry returned a null attestation");
    return isObject(item) && item["predicateType"] === SLSA_V1;
  });
  if (!isObject(slsa) || slsa["bundle"] === undefined) return "no SLSA v1 provenance";
  const bundle = `${file}.sigstore.json`;
  writeFileSync(bundle, JSON.stringify(slsa["bundle"]));
  const verified: unknown = JSON.parse(
    await runAsync(
      "gh",
      [
        "attestation",
        "verify",
        file,
        "--bundle",
        bundle,
        "--format",
        "json",
        "--hostname",
        "github.com",
        "--digest-alg",
        "sha512",
        "--repo",
        repo,
        "--signer-workflow",
        `${repo}/${workflow}`,
        "--source-ref",
        sourceRef,
        "--source-digest",
        commit,
        "--cert-oidc-issuer",
        OIDC_ISSUER,
        "--deny-self-hosted-runners",
      ],
      out,
      "inherit",
    ),
  );
  if (!Array.isArray(verified)) throw new TypeError("gh attestation verify returned no array");
  const subjects = verified.flatMap((result: unknown): unknown => {
    if (result === null) throw new TypeError("gh attestation verify returned a null result");
    const verification = isObject(result) ? result["verificationResult"] : undefined;
    const statement = isObject(verification) ? verification["statement"] : undefined;
    return isObject(statement) ? (statement["subject"] ?? []) : [];
  });
  const purl = `pkg:npm/${entry.name.replace("@", "%40")}@${entry.version}`;
  const hex = createHash("sha512").update(bytes).digest("hex");
  const [only] = subjects;
  const digest = isObject(only) ? only["digest"] : undefined;
  if (
    subjects.length !== 1 ||
    !isObject(only) ||
    only["name"] !== purl ||
    !isObject(digest) ||
    digest["sha512"] !== hex
  ) {
    const names = subjects.map((subject) => {
      if (subject === null) throw new TypeError("gh attestation verify returned a null subject");
      return isObject(subject) ? subject["name"] : undefined;
    });
    return `verified subjects ${JSON.stringify(names)}, not ${purl} with the tarball SHA-512`;
  }
  return undefined;
}

const problems: Array<string | undefined> = Array.from({ length: changed.length });
let nextEntry = 0;
await Promise.all(
  Array.from({ length: Math.min(VERIFY_CONCURRENCY, changed.length) }, async () => {
    while (nextEntry < changed.length) {
      const index = nextEntry++;
      try {
        problems[index] = await verify(changed[index]);
      } catch (error) {
        problems[index] = error instanceof Error ? error.message : String(error);
      }
    }
  }),
);
let failed = 0;
for (let index = 0; index < changed.length; index += 1) {
  const entry = changed[index];
  const problem = problems[index];
  if (problem === undefined) {
    console.log(`ok entry ${entry.name}@${entry.version}`);
  } else {
    failed += 1;
    console.log(`FAIL entry ${entry.name}@${entry.version}: ${problem}`);
  }
}
if (failed > 0 || changed.length === 0) {
  console.log(`sdk lock: ${failed} of ${changed.length} changed entries failed`);
  process.exit(1);
}
console.log(`sdk lock: ${changed.length} changed entries verified`);
