import fs from 'node:fs';
import path from 'node:path';

export const DEV_SMOKE_CODE_8 = [
  { id: 'code-102-r1', arm: 'C1' },
  { id: 'code-96-r1', arm: 'C1' },
  { id: 'code-14-pr15', arm: 'C1' },
  { id: 'code-89-r1', arm: 'C1' },
  { id: 'code-22-pr24', arm: 'C1' },
  { id: 'code-57-pr58', arm: 'C1' },
  { id: 'code-100-r3-d115', arm: 'Cd' },
  { id: 'code-123-r4-e146', arm: 'Cd' },
];

export const DEV_SMOKE_PLAN_8 = [
  { id: 'ud-96-r1', arm: 'P1' },
  { id: 'ud-109-r1', arm: 'P1' },
  { id: 'plan-57-r1', arm: 'P1' },
  { id: 'ud-100-r1', arm: 'P1' },
  { id: 'ud-111-r1', arm: 'P1' },
  { id: 'plan-89-r1', arm: 'P1' },
  { id: 'plan-102-r2-d115', arm: 'Pd' },
  { id: 'plan-103-r2-d115', arm: 'Pd' },
];

export const DEV_SMOKE_16 = [...DEV_SMOKE_CODE_8, ...DEV_SMOKE_PLAN_8];

const PRESETS = {
  'dev-smoke-16': DEV_SMOKE_16,
  'dev-smoke-code-8': DEV_SMOKE_CODE_8,
  'dev-smoke-plan-8': DEV_SMOKE_PLAN_8,
};

const DEFAULT_ARMS = {
  code: 'C1',
  'code-delta': 'Cd',
  plan: 'P1',
  'plan-delta': 'Pd',
};

function defaultArmForKind(kind) {
  const arm = DEFAULT_ARMS[kind];
  if (!arm) throw new Error(`unknown case kind: ${kind}`);
  return arm;
}

function readCaseRecord(file) {
  if (!fs.existsSync(file)) throw new Error(`case file not found: ${file}`);
  const caseData = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    id: caseData.id,
    kind: caseData.kind,
    split: caseData.split,
    issue: caseData.issue,
    file,
    caseData,
  };
}

export function resolvePreset(name, casesDir) {
  const entries = PRESETS[name];
  if (!entries) {
    throw new Error(`unknown preset ${name}; use ${Object.keys(PRESETS).join(', ')}`);
  }
  return entries.map(({ id, arm }) => {
    const file = path.join(casesDir, 'dev', `${id}.json`);
    const record = readCaseRecord(file);
    if (record.split !== 'dev') {
      throw new Error(`preset ${name} case ${id} has split ${record.split}, expected dev`);
    }
    const expectedArm = defaultArmForKind(record.kind);
    if (arm !== expectedArm) {
      throw new Error(`preset ${name} case ${id} has arm ${arm}, expected ${expectedArm} for kind ${record.kind}`);
    }
    return { ...record, arm };
  });
}

function locateCaseFile(spec, casesDir) {
  if (spec.endsWith('.json') && fs.existsSync(spec)) return path.resolve(spec);
  const candidates = [
    path.join(casesDir, 'dev', `${spec}.json`),
    path.join(casesDir, 'heldout', `${spec}.json`),
    path.join(casesDir, `${spec}.json`),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error(`case ${spec} not found under ${casesDir}`);
  return found;
}

export function resolveCaseSelection({ preset, cases, split }, casesDir) {
  const chosen = [preset !== undefined, cases !== undefined, split !== undefined].filter(Boolean).length;
  if (chosen === 0) {
    throw new Error('specify one of --preset, --cases, or --split');
  }
  if (chosen > 1) {
    throw new Error('use only one of --preset, --cases, or --split');
  }
  if (preset !== undefined) return resolvePreset(preset, casesDir);
  if (cases !== undefined) {
    const ids = (Array.isArray(cases) ? cases : String(cases).split(','))
      .map((item) => item.trim())
      .filter(Boolean);
    if (ids.length === 0) throw new Error('--cases needs at least one case id');
    const seen = new Set();
    return ids.map((spec) => {
      const file = locateCaseFile(spec, casesDir);
      const record = readCaseRecord(file);
      if (seen.has(record.id)) throw new Error(`--cases lists ${record.id} twice`);
      seen.add(record.id);
      return { ...record, arm: defaultArmForKind(record.kind) };
    });
  }
  if (split !== 'dev' && split !== 'heldout') {
    throw new Error(`--split must be dev or heldout, not ${split}`);
  }
  const splitDir = path.join(casesDir, split);
  if (!fs.existsSync(splitDir)) throw new Error(`split folder not found: ${splitDir}`);
  const files = fs
    .readdirSync(splitDir)
    .filter((name) => name.endsWith('.json') && !name.endsWith('.key.json'))
    .sort();
  return files.map((name) => {
    const record = readCaseRecord(path.join(splitDir, name));
    return { ...record, arm: defaultArmForKind(record.kind) };
  });
}
