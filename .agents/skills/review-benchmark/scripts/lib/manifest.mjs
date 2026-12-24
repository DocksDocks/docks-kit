import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MANIFEST_SCHEMA_VERSION = 1;
const MANIFEST_FILE = 'manifest.json';

const FORBIDDEN_KEYS = new Set(['keys', 'keysDir', 'keyDir', 'secret', 'secrets', 'token']);
const REDACTED_KEYS_TOKEN = '<redacted-keys-dir>';

function normalizeSecretPaths(secretPaths) {
  if (!Array.isArray(secretPaths) || secretPaths.length === 0) return [];
  const expanded = new Set();
  const addIfSafe = (candidate) => {
    if (!candidate || candidate === path.parse(candidate).root) return;
    expanded.add(candidate);
  };
  for (const raw of secretPaths) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if ((trimmed.includes('/') || trimmed.includes('\\')) && !/^[./\\]+$/.test(trimmed)) {
      addIfSafe(trimmed);
    }
    const resolved = path.resolve(trimmed);
    addIfSafe(resolved);
    try {
      addIfSafe(fs.realpathSync(resolved));
    } catch {}
  }
  return [...expanded].sort((left, right) => right.length - left.length);
}

export function redactSensitiveText(text, secretPaths = []) {
  if (typeof text !== 'string' || text.length === 0) return text;
  const targets = normalizeSecretPaths(secretPaths);
  let output = text;
  for (const target of targets) {
    output = output.replaceAll(target, REDACTED_KEYS_TOKEN);
  }
  return output;
}

function sanitizeRecord(value, secretPaths = []) {
  if (typeof value === 'string') return redactSensitiveText(value, secretPaths);
  if (Array.isArray(value)) return value.map((item) => sanitizeRecord(item, secretPaths));
  if (value !== null && typeof value === 'object') {
    const clean = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key) || entry === undefined) continue;
      clean[key] = sanitizeRecord(entry, secretPaths);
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
  verifier = null,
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
    ...(verifier
      ? { verifier: { name: verifier.name, model: verifier.model, effort: verifier.effort, tier: verifier.tier ?? null } }
      : {}),
    hasExternalKeys,
    startedAt,
    endedAt: null,
  });
}

export function writeManifest(ws, manifest, { redactPaths = [] } = {}) {
  fs.mkdirSync(ws, { recursive: true });
  const target = path.join(ws, MANIFEST_FILE);
  const temp = path.join(ws, `.${MANIFEST_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const sanitized = sanitizeRecord(manifest, redactPaths);
  fs.writeFileSync(temp, `${JSON.stringify(sanitized, null, 2)}\n`);
  fs.renameSync(temp, target);
  return target;
}

export function readManifest(ws) {
  const target = path.join(ws, MANIFEST_FILE);
  if (!fs.existsSync(target)) return null;
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

export function updateManifest(ws, patch, { redactPaths = [] } = {}) {
  const current = readManifest(ws) ?? { schemaVersion: MANIFEST_SCHEMA_VERSION };
  const next = sanitizeRecord({ ...current, ...patch }, redactPaths);
  writeManifest(ws, next, { redactPaths });
  return next;
}
