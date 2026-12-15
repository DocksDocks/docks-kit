import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fetchJson, runChild } from "./deadlines.ts";

const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const SLSA_V1 = "https://slsa.dev/provenance/v1";
const CHILD_TIMEOUT_MS = 300_000;
const FETCH_TIMEOUT_MS = 60_000;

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

function run(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string> | "inherit" = childEnv,
): string {
  return runChild(command, args, cwd, env === "inherit" ? process.env : env, CHILD_TIMEOUT_MS);
}

function lockEntries(text: string): ReadonlyMap<string, LockEntry> {
  const lock: unknown = Bun.JSONC.parse(text);
  const packages = Object(Object(lock).packages) as Record<string, unknown>;
  const entries = new Map<string, LockEntry>();
  for (const [key, value] of Object.entries(packages)) {
    if (!Array.isArray(value)) continue;
    const [ident, , , integrity] = value as ReadonlyArray<unknown>;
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

function changedEntries(): Array<LockEntry> {
  const checkout = process.cwd();
  const baseManifest = JSON.parse(
    run("git", ["show", `${base}:cli/sdk-check/package.json`], checkout, "inherit"),
  ) as Record<string, unknown>;
  for (const section of ["dependencies", "devDependencies"]) {
    const deps = baseManifest[section];
    if (typeof deps !== "object" || deps === null) continue;
    for (const name of Object.keys(deps)) {
      if (name.startsWith(scope)) (deps as Record<string, string>)[name] = version;
    }
  }
  const baseLock = run("git", ["show", `${base}:cli/sdk-check/bun.lock`], checkout, "inherit");
  writeFileSync(join(sdk, "package.json"), `${JSON.stringify(baseManifest, null, 2)}\n`);
  writeFileSync(join(sdk, "bun.lock"), baseLock);
  run(process.execPath, ["install", "--ignore-scripts", "--lockfile-only"], sdk);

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
  changed = changedEntries();
} catch (error) {
  console.log(`FAIL lock: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

async function verify(entry: LockEntry): Promise<string | undefined> {
  if (!entry.name.startsWith(scope)) return `outside ${scope}`;
  if (entry.version !== version) return `version ${entry.version}, not ${version}`;
  const spec = `${entry.name}@${entry.version}`;
  const packed = JSON.parse(
    run("npm", ["pack", spec, "--ignore-scripts", "--json", "--pack-destination", tgz], out),
  ) as ReadonlyArray<{ filename: string }>;
  const file = join(tgz, packed[0]?.filename ?? "");
  const bytes = readFileSync(file);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (integrity !== entry.integrity) return `tarball ${integrity}, lock ${entry.integrity}`;
  const response = await fetchJson(
    `https://registry.npmjs.org/-/npm/v1/attestations/${spec}`,
    FETCH_TIMEOUT_MS,
  );
  if (!response.ok) return `attestations HTTP ${response.status}`;
  const body = response.body as {
    attestations?: ReadonlyArray<{ predicateType?: string; bundle?: unknown }>;
  };
  const slsa = body.attestations?.find((item) => item.predicateType === SLSA_V1);
  if (slsa?.bundle === undefined) return "no SLSA v1 provenance";
  const bundle = `${file}.sigstore.json`;
  writeFileSync(bundle, JSON.stringify(slsa.bundle));
  const verified = JSON.parse(
    run(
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
  ) as ReadonlyArray<{
    verificationResult?: {
      statement?: { subject?: ReadonlyArray<{ name?: string; digest?: { sha512?: string } }> };
    };
  }>;
  const subjects = verified.flatMap(
    (result) => result.verificationResult?.statement?.subject ?? [],
  );
  const purl = `pkg:npm/${entry.name.replace("@", "%40")}@${entry.version}`;
  const hex = createHash("sha512").update(bytes).digest("hex");
  const [only] = subjects;
  if (subjects.length !== 1 || only?.name !== purl || only.digest?.sha512 !== hex) {
    return `verified subjects ${JSON.stringify(subjects.map((subject) => subject.name))}, not ${purl} with the tarball SHA-512`;
  }
  return undefined;
}

let failed = 0;
for (const entry of changed) {
  let problem: string | undefined;
  try {
    problem = await verify(entry);
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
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
