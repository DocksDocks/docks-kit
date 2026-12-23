import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RUN_CACHE_SCHEMA_VERSION = 1;
const JUDGMENT_CACHE_SCHEMA_VERSION = 1;

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

export function sha256Hex(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(canonicalize(value));
  return createHash('sha256').update(text).digest('hex');
}

export function runCacheKey(identity) {
  return sha256Hex({ schemaVersion: RUN_CACHE_SCHEMA_VERSION, ...identity });
}

export function judgmentCacheKey(identity) {
  return sha256Hex({ schemaVersion: JUDGMENT_CACHE_SCHEMA_VERSION, ...identity });
}

function cacheFilePath(ws, namespace, key) {
  return path.join(ws, '.cache', namespace, `${key}.json`);
}

export function readCacheEntry(ws, namespace, key) {
  const file = cacheFilePath(ws, namespace, key);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function writeCacheEntry(ws, namespace, key, payload) {
  const file = cacheFilePath(ws, namespace, key);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${key}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`);
  fs.renameSync(temp, file);
  return file;
}
