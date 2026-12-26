// omp.mjs holds every fact of omp (Oh My Pi) that the benchmark scripts rely on: the project files and settings, the
// agent frontmatter, the efforts, the service tiers, the tool names, the URI schemes, the installed-skill paths, the
// reply rule, the dispatch cap, and the transcript records. The facts are true for the omp releases from the floor to
// the `verified` pin of SoT/toolchain.json. When an omp release changes one of them, change it here: prepare.mjs and
// score.mjs import each fact from this module, and the preflight of `prepare.mjs agents` and the shape check of
// `score.mjs transcripts` stop on a change that they can see.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './lib/yaml.mjs';

// The omp command. The scripts find it on PATH, so a test can put a fake `omp` first.
export const OMP_COMMAND = 'omp';
// `omp --version` prints `omp/<version>`.
export const OMP_VERSION_OUTPUT = /^omp\/(\d+\.\d+\.\d+[^\s]*)\s*$/;

// The checkout that holds the scripts, whose SoT/toolchain.json holds the omp pins.
const CHECKOUT = path.resolve(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), '../../../..');

// The omp floor and the `verified` omp release of SoT/toolchain.json in the checkout `checkout`.
export function ompPins(checkout = CHECKOUT) {
  const file = path.join(checkout, 'SoT', 'toolchain.json');
  const omp = JSON.parse(fs.readFileSync(file, 'utf8'))?.tools?.omp;
  if (typeof omp?.floor !== 'string' || typeof omp?.verified !== 'string') {
    throw new Error(`${file} has no omp floor and verified release`);
  }
  return { floor: omp.floor, verified: omp.verified };
}

// The drift rule of `prepare.mjs case` and `score.mjs report`: the scorer, its transcript shape check, and its fixtures
// were made for the transcripts of the `verified` release only, so both stop on runs of another release, with this
// advice after the versions that they name.
export const verifiedPinAdvice = (verified) =>
  `score.mjs and the omp fixtures of this checkout were made for omp ${verified}, the verified pin of SoT/toolchain.json; run omp ${verified}, or raise the pin first as the Pin bump section of .agents/skills/verify/SKILL.md says`;

// omp loads the project agents from this folder of the working folder of the session. A project agent wins over a
// user, plugin, or bundled agent with the same name.
export const AGENT_DIR = '.omp/agents';
// The canonical project config file. omp merges it over the legacy project file LEGACY_PROJECT_SETTINGS.
export const PROJECT_CONFIG = '.omp/config.yml';
// The legacy project settings file ("Project legacy" in the omp settings docs). The scripts only remove their old
// entries from it.
export const LEGACY_PROJECT_SETTINGS = '.omp/settings.json';
// The settings that the scripts write or check, as `omp config get <key>` names them.
export const SETTINGS = {
  // A map from an agent name to a service tier. An entry overrides `tier.subagent` for that agent.
  tierOverrides: 'task.agentServiceTierOverrides',
  // When true, the `effort` of a task replaces the `thinking-level` of the agent, so the pinned effort would not hold.
  enableEffort: 'task.enableEffort',
  // When false, a task agent without an output schema has no `yield` tool and replies with its last message.
  structured: 'task.structured',
};
// The path of SETTINGS.tierOverrides in a settings object.
export const TIER_OVERRIDES_PATH = SETTINGS.tierOverrides.split('.');

// The frontmatter key and the levels of omp that pin the effort of an agent.
export const EFFORT_KEY = 'thinking-level';
export const EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
// An omp model selector can carry an effort suffix. The benchmark takes the effort from its own options only.
export const EFFORT_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max|auto|inherit)$/;
// The frontmatter keys that set the model or the effort of an agent. omp reads a key in kebab case and in camelCase,
// so the list also holds `thinkingLevel`. A copied agent loses all of them.
export const MODEL_KEYS = ['model', 'thinking-level', 'thinkingLevel', 'thinking', 'effort'];
// The frontmatter keys that load a skill when the agent starts, in both spellings. omp resolves them to the installed
// skill.
export const AUTOLOAD_KEYS = ['autoload-skills', 'autoloadSkills'];
// The frontmatter key that lists the tools of an agent (`tools: read, grep`), the key that lists the agents that it may
// spawn, and the key that gives it the REPLY_TOOL tool with its output schema (structured mode) also when
// SETTINGS.structured is false.
export const TOOLS_KEY = 'tools';
export const SPAWNS_KEY = 'spawns';
export const STRUCTURED_KEY = 'structured';
// The tools that run a command and that query a language server. Both can open files that no `path` argument names.
export const COMMAND_TOOLS = ['bash', 'lsp'];

// The frontmatter reader with which omp 19.4.1 loads an agent file (packages/utils/src/frontmatter.ts, parseFrontmatter
// with its defaults). It reads `\r\n` and a lone `\r` as LF and drops HTML comments before an opening `---`. A text
// that starts with `---` has a frontmatter when a later line starts with `---`: the first `\n---` from index 3 closes
// it, so a closing line can have trailing spaces or more dashes. The body is the text after those four characters,
// trimmed; a text without a frontmatter is all body, untrimmed.
const LEADING_HTML_COMMENTS = /^(?:(?:\s*<!--[\s\S]*?-->)+)/;
// omp drops every HTML comment of the metadata once, before it parses the metadata (frontmatter.ts:170).
const HTML_COMMENTS = /<!--[\s\S]*?-->/g;

// The parts of `text` as omp reads them: `metadata`, the raw text between the opening line and the closing line;
// `after`, the normalized text right after the three dashes that close the frontmatter, the rest of the closing line
// included; `rawAfter`, the text of the source from the same place on, with its own line endings; and `body`, `after`
// trimmed, the body that omp gives the agent. A text without a frontmatter gives undefined.
export function ompFrontmatterParts(text) {
  const lf = text.replace(/\r\n?/g, '\n');
  const comments = LEADING_HTML_COMMENTS.exec(lf);
  const rest = comments ? lf.slice(comments[0].length) : '';
  const normalized = comments && /^\s*---/.test(rest) ? rest.replace(/^\s+/, '') : lf;
  if (!normalized.startsWith('---')) return undefined;
  const end = normalized.indexOf('\n---', 3);
  if (end === -1) return undefined;
  const after = normalized.slice(end + 4);
  const rawAfter = text.slice(sourceIndex(text, lf.length - normalized.length + end + 4));
  return { metadata: normalized.slice(4, end), after, rawAfter, body: after.trim() };
}

// The index in `text` of the character at `index` of `text` with each `\r\n` and each lone `\r` read as one `\n`.
function sourceIndex(text, index) {
  let at = 0;
  for (let read = 0; read < index; read += 1) at += text.startsWith('\r\n', at) ? 2 : 1;
  return at;
}

// The camelCase spelling of a frontmatter key, as omp stores each key: `thinking-level` gives `thinkingLevel`.
export const ompKey = (key) => key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

// `value` with each key in camelCase (ompKey) at any depth, as normalizeFrontmatterKeys of omp 19.4.1 gives it. omp
// recurses into a value inside itself (a recursive YAML alias) until its stack overflows; here such a value throws. A
// value that two keys share is no cycle, so it stays. The result holds no cycle.
function camelKeys(value, ancestors = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) throw new Error('the agent frontmatter holds a recursive alias, which omp 19.4.1 cannot read');
  ancestors.add(value);
  const result = Array.isArray(value)
    ? value.map((item) => camelKeys(item, ancestors))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [ompKey(key), camelKeys(item, ancestors)]));
  ancestors.delete(value);
  return result;
}

// A plain scalar value that holds `: `, which omp quotes when the first parse fails.
const PLAIN_SCALAR_KEY_VALUE = /^(\s*[A-Za-z_][\w-]*:\s+)(\S.*?)(\s*)$/;
const FLOW_OR_EXPLICIT_VALUE_START = new Set(['"', "'", '[', '{', '|', '>', '!', '&', '*', '#']);

// `metadata` with each ambiguous plain scalar in double quotes, or undefined when it has none.
function quoteAmbiguousPlainScalars(metadata) {
  let changed = false;
  const lines = metadata.split('\n').map((line) => {
    const match = PLAIN_SCALAR_KEY_VALUE.exec(line);
    const value = match?.[2].trimEnd();
    if (!match || !value.includes(': ') || FLOW_OR_EXPLICIT_VALUE_START.has(value[0])) return line;
    changed = true;
    return `${match[1]}${JSON.stringify(value)}${match[3]}`;
  });
  return changed ? lines.join('\n') : undefined;
}

// The YAML document `metadata` as one mapping, each tab read as two spaces; another value gives an empty record.
function yamlRecord(metadata) {
  const loaded = parseYaml(metadata.replaceAll('\t', '  '));
  return loaded !== null && typeof loaded === 'object' && !Array.isArray(loaded) ? loaded : {};
}

// The line fallback of omp: each `key: value` line with a bare key, its value parsed alone when it is a scalar or a
// list, else kept as its raw text. The record has no prototype, so a `__proto__` line stays a key that the caller sees.
function lineRecord(metadata) {
  const record = Object.create(null);
  for (const line of metadata.split('\n')) {
    const match = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const raw = match[2].trim();
    let value = raw;
    if (raw.length > 0) {
      try {
        const parsed = parseYaml(raw);
        if ((parsed !== null && typeof parsed !== 'object') || Array.isArray(parsed)) value = parsed;
      } catch {
        // omp keeps the raw text of a value that is not YAML.
      }
    }
    record[match[1]] = value;
  }
  return record;
}

// The record that omp 19.4.1 reads from the raw frontmatter `metadata` of an agent (ompFrontmatterParts), each key in
// camelCase (camelKeys): without its HTML comments, which omp drops once, parsed as one YAML document with each tab as
// two spaces; when that parse or the normalization of its keys fails, parsed again with each ambiguous plain scalar
// quoted; when that fails too, read line by line, as the lenient load of an agent does. omp normalizes the keys of
// each YAML parse inside its try, and the keys of the line fallback outside it, so a recursive alias that the line
// fallback keeps stops the load: it throws here too.
export function ompFrontmatter(metadata) {
  const text = metadata.replace(HTML_COMMENTS, '');
  try {
    return camelKeys(yamlRecord(text));
  } catch {
    const quoted = quoteAmbiguousPlainScalars(text);
    if (quoted !== undefined) {
      try {
        return camelKeys(yamlRecord(quoted));
      } catch {
        // omp falls through to the line fallback.
      }
    }
  }
  return camelKeys(lineRecord(text));
}

// The key that changes the prototype of an object when omp assigns it. omp 19.4.1 copies each key of a normalized
// record by assignment (frontmatter.ts:45 in normalizeFrontmatterKeys, and :216 in the line fallback), so a `__proto__`
// key sets the prototype of the record, and the agent loader then reads a field such as `autoloadSkills` by ordinary
// property lookup (packages/coding-agent/src/discovery/helpers.ts:233-308), which finds an inherited value. An
// assignment of `constructor` or `prototype` makes an ordinary own key. A copied agent may hold no such key at any
// depth.
const PROTOTYPE_KEYS = new Set(['__proto__']);

// The path of each key of `value`, at any depth, that PROTOTYPE_KEYS holds. `value` is a record of ompFrontmatter,
// which holds no cycle.
export function prototypeKeyPaths(value, keyPath = []) {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => {
    const at = Array.isArray(value) ? [...keyPath, `[${key}]`] : [...keyPath, key];
    return [...(PROTOTYPE_KEYS.has(key) ? [at.join('.')] : []), ...prototypeKeyPaths(item, at)];
  });
}

// The service tiers per provider family (`tier.<family>`). omp applies an agent tier override only when the family of
// the resolved model supports the value. A model selector names its provider before the first `/`, and the provider
// gives the family. A model of a provider outside these families takes no tier.
export const TIER_FAMILIES = {
  openai: { provider: /^openai/, tiers: ['none', 'auto', 'default', 'flex', 'scale', 'priority', 'ultrafast'] },
  anthropic: { provider: /^anthropic/, tiers: ['none', 'priority'] },
  google: { provider: /^google/, tiers: ['none', 'flex', 'priority'] },
};
// Every tier of a family, in the order of the families.
export const SERVICE_TIERS = [...new Set(Object.values(TIER_FAMILIES).flatMap((family) => family.tiers))];

// The tier family of a model selector, or null when its provider is in no family.
export function tierFamily(model) {
  const provider = model.split('/')[0];
  return Object.keys(TIER_FAMILIES).find((family) => TIER_FAMILIES[family].provider.test(provider)) ?? null;
}

// The tools of the generated agents, as lower-case omp tool names.
export const HELPER_TOOLS = ['read', 'glob', 'grep', 'write', 'bash'];
export const SELF_REVIEW_TOOLS = ['read', 'glob', 'grep'];
// The tools whose calls the read scope checks.
export const READ_TOOL = 'read';
export const WEB_SEARCH_TOOL = 'web_search';
// These tools search the working directory when a call names no path (omp://tools/<tool>.md).
export const SEARCH_TOOLS = new Set(['grep', 'glob', 'find', 'ast_grep']);
// The `path` of these tools takes a `;`-separated list of paths.
export const PATH_LIST_TOOLS = new Set(['grep', 'glob', 'ast_grep']);
// The search tool whose path can list web URLs. omp 19.4.1 and later fetch each page that it searches and cache it in
// the folder URL_SEARCH_DIR beside the transcript of the session, as `<Bun.hash of rendered:<url> or raw:<url>, in
// base 36><ext>`, where `<url>` is the final URL of the fetch (materializeReadUrlToFile in
// packages/coding-agent/src/tools/fetch.ts); the grep result names that file.
export const GREP_TOOL = 'grep';
export const URL_SEARCH_DIR = 'url-search';
// A `path` list part of these tools that starts with EXCLUSION_PREFIX, and that names no existing path, is an exclusion
// glob: it drops matches below the other parts and reads nothing; a list of exclusions only searches the working
// directory (omp://tools/grep.md, Modes, multiple explicit paths).
export const EXCLUSION_TOOLS = new Set(['grep']);
export const EXCLUSION_PREFIX = '!';

// The reply rule: a task agent replies with the text of its last assistant message. An agent that has the tool
// REPLY_TOOL (an agent with an output schema, or `task.structured: true`) replies with the arguments of its last call
// of that tool instead.
export const REPLY_TOOL = 'yield';
// An agent with an output schema can give its result in several calls of REPLY_TOOL. omp records what it accepted
// from each call in the `details` of the tool result and folds these details into one result (see score.mjs
// structuredReply).
// The `stopReason` of an assistant message that the user or omp aborted.
export const ABORTED_STOP_REASON = 'aborted';

// The internal URI schemes of the own output of an agent: `artifact://<id>` and the spill files `local://<N>.log`.
// A read of them shows no repository file.
export const SPILL_SCHEMES = new Set(['artifact', 'local']);
export const OMP_DOCS_SCHEME = 'omp';
export const BUILTIN_DOCS_SCHEMES = new Set([OMP_DOCS_SCHEME, 'help']);
// `skill://<skill>[/<path>]` resolves to the installed copy of a skill.
export const SKILL_SCHEME = 'skill';
// The folders of the installed copy of a plugin skill, as regular expression sources that end at `skills/`: the old
// plugin cache `<omp home>/plugins/cache/plugins/<plugin dir>/skills/` and the package folder
// `<omp home>/plugins/node_modules/<package>/skills/` of omp 19 (for example `docks-kit-omp`).
export const INSTALLED_SKILL_ROOTS = [
  String.raw`/plugins/cache/plugins/[^/]+/skills/`,
  String.raw`/plugins/node_modules/(?:@[^/]+/)?[^/]+/skills/`,
];

// The most reviewer agents to dispatch at a time. From 9 concurrent agents on, omp moves runs to worker threads, so a
// cap of 8 runs every arm the same way.
export const DISPATCH_CAP = 8;

// A transcript file of a task agent is `<name>.jsonl`, `<parent>.<name>.jsonl` for a nested dispatch, or
// `<name>-<n>.jsonl` for a repeated name. Each line is one record with a `type`.

// The token fields of the `usage` of an assistant message and of a `model_usage` side call.
export const TOKEN_FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output'];
// Every record but the session header carries the omp version that wrote it at this path.
export const RUNTIME_VERSION_PATH = ['runtime', 'version'];
const RUNTIME_VERSION = RUNTIME_VERSION_PATH.join('.');
// The records and fields that score.mjs reads, each with its JSON type ('string', 'number', 'boolean', 'object', or
// 'array'). `record` names the record in a message, `type` (and `role` for a message, `part` for a content part of a
// message) selects the values, and each key of `fields` is a path below the value. A `required` record must occur at
// least once in a transcript. `score.mjs transcripts` refuses a transcript in which a field of a selected value is
// missing or has another type, and names it as `<record>.<field>`. Each record that score.mjs reads, but the session
// header, must name the omp version that wrote it (RUNTIME_VERSION_PATH): `report` compares only runs of one version.
export const TRANSCRIPT_RECORDS = [
  { record: 'session', type: 'session', required: true, fields: { version: 'number' } },
  {
    record: 'model_change',
    type: 'model_change',
    required: true,
    fields: { model: 'string', [RUNTIME_VERSION]: 'string' },
  },
  {
    record: 'thinking_level_change',
    type: 'thinking_level_change',
    required: true,
    fields: { thinkingLevel: 'string', [RUNTIME_VERSION]: 'string' },
  },
  {
    record: 'assistant',
    type: 'message',
    role: 'assistant',
    required: true,
    fields: {
      timestamp: 'string',
      [RUNTIME_VERSION]: 'string',
      'message.provider': 'string',
      'message.model': 'string',
      ...Object.fromEntries(TOKEN_FIELDS.map((field) => [`message.usage.${field}`, 'number'])),
    },
  },
  {
    record: 'toolCall',
    type: 'message',
    role: 'assistant',
    part: 'toolCall',
    required: false,
    fields: { name: 'string', arguments: 'object' },
  },
  {
    record: 'toolResult',
    type: 'message',
    role: 'toolResult',
    required: false,
    fields: { 'message.toolCallId': 'string', 'message.isError': 'boolean', [RUNTIME_VERSION]: 'string' },
  },
];
