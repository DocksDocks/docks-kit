import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RUN_CACHE_SCHEMA_VERSION = 1;
const JUDGMENT_CACHE_SCHEMA_VERSION = 1;
const VERIFIER_CACHE_SCHEMA_VERSION = 1;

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
  const input =
    typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(canonicalize(value));
  return createHash('sha256').update(input).digest('hex');
}

export function hashDirectoryTree(dir) {
  if (!fs.existsSync(dir)) return null;
  const hash = createHash('sha256');
  const walk = (currentDir, relPrefix) => {
    const entries = fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        hash.update(`L\0${rel}\0${fs.readlinkSync(full)}\0`);
      } else if (entry.isDirectory()) {
        hash.update(`D\0${rel}\0`);
        walk(full, rel);
      } else if (entry.isFile()) {
        const bytes = fs.readFileSync(full);
        hash.update(`F\0${rel}\0${bytes.length}\0`);
        hash.update(bytes);
        hash.update('\0');
      }
    }
  };
  walk(dir, '');
  return hash.digest('hex');
}

export function runCacheKey(identity) {
  return sha256Hex({ schemaVersion: RUN_CACHE_SCHEMA_VERSION, ...identity });
}

export function judgmentCacheKey(identity) {
  return sha256Hex({ schemaVersion: JUDGMENT_CACHE_SCHEMA_VERSION, ...identity });
}

export function verifierCacheKey(identity) {
  return sha256Hex({ schemaVersion: VERIFIER_CACHE_SCHEMA_VERSION, ...identity });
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
