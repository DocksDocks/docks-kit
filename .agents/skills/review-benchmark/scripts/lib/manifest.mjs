import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MANIFEST_SCHEMA_VERSION = 1;
const MANIFEST_FILE = 'manifest.json';

const FORBIDDEN_KEYS = new Set(['keys', 'keysDir', 'keyDir', 'secret', 'secrets', 'token']);

function sanitizeRecord(value) {
  if (Array.isArray(value)) return value.map(sanitizeRecord);
  if (value !== null && typeof value === 'object') {
    const clean = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key) || entry === undefined) continue;
      clean[key] = sanitizeRecord(entry);
    }
    return clean;
  }
  return value;
}

export function createManifest({
  repoCommit,
  ompVersion,
  preset = null,
  cases,
  configs,
  runs = 1,
  concurrency = 4,
  timeoutSeconds = 300,
  maxCostUsd = null,
  baselineRef = null,
  judge = null,
  hasExternalKeys = false,
  startedAt = new Date().toISOString(),
}) {
  return sanitizeRecord({
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    status: 'running',
    repoCommit,
    ompVersion,
    preset,
    cases,
    configs: configs.map(({ name, model, effort, tier }) => ({ name, model, effort, tier: tier ?? null })),
    runs,
    concurrency,
    timeoutSeconds,
    maxCostUsd,
    baselineRef,
    judge: judge ? { model: judge.model, effort: judge.effort } : null,
    hasExternalKeys,
    startedAt,
    endedAt: null,
  });
}

export function writeManifest(ws, manifest) {
  fs.mkdirSync(ws, { recursive: true });
  const target = path.join(ws, MANIFEST_FILE);
  const temp = path.join(ws, `.${MANIFEST_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const sanitized = sanitizeRecord(manifest);
  fs.writeFileSync(temp, `${JSON.stringify(sanitized, null, 2)}\n`);
  fs.renameSync(temp, target);
  return target;
}

export function readManifest(ws) {
  const target = path.join(ws, MANIFEST_FILE);
  if (!fs.existsSync(target)) return null;
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

export function updateManifest(ws, patch) {
  const current = readManifest(ws) ?? { schemaVersion: MANIFEST_SCHEMA_VERSION };
  const next = sanitizeRecord({ ...current, ...patch });
  writeManifest(ws, next);
  return next;
}
