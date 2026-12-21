#!/usr/bin/env bun
// Freeze source data once; draw only from that snapshot. Restricted files never belong in a checkout.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { codeFindingFields, codeFindingLine, codeSpans, fieldSeparators, readLocator } from './locator.mjs';
import { cites, fetchRepository, landedPulls, planOutcomes } from './outcomes.mjs';

const KINDS = ['code', 'code-delta', 'plan', 'plan-delta'];
// The case folders of this skill.
const SKILL_CASES = fileURLToPath(new URL('../cases/', import.meta.url));
const MAX_OUTPUT = 256 * 1024 * 1024;
const REVIEW = /^#{1,6}\s+(code|plan) review\b(.*)$/i;
// An unrated plan finding of the old formats, `- [goal_fit] ...` or `- goal_fit - ...`; code findings go through
// `codeFindingLine` of locator.mjs, the recognizer of scoring.
const FINDING =
  /^-\s+(?:\[(goal_fit|research_gap|security_risk)\]\s*|(goal_fit|research_gap|security_risk)\s*[-:]\s*)(.+)$/i;
// A copy of `PLAN_KIND`, `RATED_PLAN_FINDING`, `BEFORE_RATING`, `KIND_SPAN`, `AFTER_KIND`, `PLAN_KINDS`, and
// `ratedPlanFinding` of cli/src/plan/reviews.ts, the source: the provenance check of the draw covers only the files of
// `DRAW_CODE`, so the draw code imports nothing else. A rated plan finding, `- [SEVERITY] <kind> - <rest>`, where a V2
// plan finding has the severity `blocking`: the severity and the kind read through `*`, `_`, backticks, and quote and
// list markers in any nesting order; a kind is a whole token; `rest` is the raw text after the prefix.
const PLAN_KIND = String.raw`(goalfit|researchgap|securityrisk)(?=[\s:]|$)`;
const RATED_PLAN_FINDING = new RegExp(
  String.raw`^\s*(?:>\s*|(?:[-+]|\d+[.)])\s+)*\[(blocking|critical|high|medium|low)\]\s*${PLAN_KIND}`,
  'i',
);
// Before the `[` of the rating, a rated line holds only white space, marks, and quote and list markers.
const BEFORE_RATING = /^[\s>*_`+\-\d.)]*$/;
// The prefix ends within the longest kind and the character after it, counted without white space after the `]`.
const KIND_SPAN = 'securityrisk'.length + 1;
// After the kind: its closing marks, the separator (`-`, an en or em dash, or `:`) with the marks around it, and the
// closing marks right after the separator that end a marked prefix, as in `- **[LOW] goal_fit -** Goal` or
// `` - [LOW] goal_fit `-` Goal ``. A mark after white space opens the locator and stays, as in
// `` - [LOW] goal_fit - `_config.ts:9` ``.
const AFTER_KIND = /^[*_`]*\s*(?:[*_`]*[-–—:](?:[*_`]+(?=\s))?\s*)?/;
const PLAN_KINDS = { goalfit: 'goal_fit', researchgap: 'research_gap', securityrisk: 'security_risk' };
function ratedPlanFinding(rawLine) {
  const open = rawLine.indexOf('[');
  if (open < 0 || !BEFORE_RATING.test(rawLine.slice(0, open))) return undefined;
  const close = rawLine.indexOf(']', open);
  if (close < 0) return undefined;
  const at = [];
  let plain = '';
  let kindChars = 0;
  for (let index = 0; index < rawLine.length && kindChars < KIND_SPAN; index += 1) {
    const char = rawLine[index];
    if ('*_`'.includes(char)) continue;
    at.push(index);
    plain += char;
    if (index > close && !/\s/.test(char)) kindChars += 1;
  }
  const match = RATED_PLAN_FINDING.exec(plain);
  if (!match) return undefined;
  const kindEnd = at[match[0].length - 1] + 1;
  const after = AFTER_KIND.exec(rawLine.slice(kindEnd))?.[0] ?? '';
  return {
    severity: match[1].toUpperCase(),
    kind: PLAN_KINDS[match[2].toLowerCase()],
    rest: rawLine.slice(kindEnd + after.length),
  };
}
const PREVIOUS = /^-\s+Round-(\d+)\s+.*?finding on\s+/i;
// A state field: the state word, then a spaced dash or the end of the line (an optional period before it).
const STATE = /^\s*:\s*(open|fixed|resolved|rejected)(?=\s+[-–—]\s|\.?\s*$)/i;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const time = (value) => Date.parse(value);
const before = (value, cutoff) => Number.isFinite(time(value)) && time(value) < time(cutoff);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Matching reads finding text through `*` emphasis, so a bold report and its plain repeat match. The reviewer output
// uses `**` for emphasis; an underscore stays, because it belongs to identifiers such as `research_gap`. A code span
// keeps its text exactly and is written with its length, so `src/*/a.ts` and `src/**/a.ts`, `a - b` and `a – b`,
// `BUILD` and `build`, `a  b` and `a b`, `A ` and `A`, or one span that holds backticks and two spans stay distinct.
// Only prose is lowercased, loses its `*` and stray backticks, collapses its white space, and reads a spaced hyphen, en
// dash, or em dash as one separator, so a repeat that changes only the separator glyph or the case of prose matches;
// only the outer prose is trimmed. The locator is compared through `locatorKey`. The frozen record keeps the raw text.

// The locator and the rest of a finding, split at its first field separator outside code spans.
function splitLocator(text) {
  const [first] = fieldSeparators(text);
  return first ? [text.slice(0, first.index).trim(), text.slice(first.index + first.length)] : [text.trim(), ''];
}

// A Previous findings line, `- Round-<k> finding on <locator>: <state> - <explanation>`, as its round and the raw text
// after `finding on`, or undefined. `statusOf` reads its locator and state against the named round.
function previousStatus(line) {
  const head = PREVIOUS.exec(line);
  return head ? { round: Number(head[1]), rest: line.slice(head[0].length) } : undefined;
}

// The findings of `named` that a status line names, and its state: the findings whose recorded locator, its exact text,
// starts the status text and is followed by a complete state field (`STATE`). The longest such locator wins, so
// `Research: open questions` beats `Research`, and `Research: fixed wording: open - ...` names no finding at `Research`;
// findings that recorded the same locator all match, as one group that `locatorGroups` builds once per round. The
// explanation is never read for a state, so `Research: resolved - Prior status: open.` is `resolved`. A status that
// matches no recorded locator names nothing.
function statusOf(status, named) {
  if (!named) return undefined;
  let found;
  for (const [locator, findings] of locatorGroups(named)) {
    if (!status.rest.startsWith(locator) || (found && found.locator.length >= locator.length)) continue;
    const state = STATE.exec(status.rest.slice(locator.length));
    if (state) found = { locator, findings, state: state[1].toLowerCase() };
  }
  return found;
}

// The findings of a round for each exact recorded locator, in order, built once per round; a finding without a locator
// is in no group.
const roundLocators = new WeakMap();
function locatorGroups(round) {
  if (!roundLocators.has(round)) {
    const groups = new Map();
    for (const finding of round.findings) {
      if (!finding.locator) continue;
      const group = groups.get(finding.locator);
      if (group) group.push(finding);
      else groups.set(finding.locator, [finding]);
    }
    roundLocators.set(round, groups);
  }
  return roundLocators.get(round);
}

// The draw key of a locator (D16). A locator that names files has the key that scoring reads from it (`readLocator` of
// locator.mjs, the reader of `score.mjs`): its sorted, distinct files with their line ranges in one spelling (`spelled`:
// no leading `./`, a range as `:N` or `:N-M`), then its other words, folded. So two spellings that scoring reads as the
// same files and words, such as `` `./src/p.ts#L9.` `` and `` `src/p.ts:9` `` or `(./src/p.ts#L9.)` and
// `(src/p.ts:9)`, share a key. A locator without a file has its folded text (`foldedText`). Two different locators can
// share a key, which can drop a candidate from the draw (the rejected part `#355/locator-merges`), but a spelling that
// scoring reads like the original never gets a second key, which would count a repeat as a fix and a new finding.
function locatorKey(text) {
  const { files, words } = readLocator(text);
  if (files.length === 0) return foldedText(text);
  return `${[...new Set(files.map(spelled))].sort().join(' ')} | ${words.join(' ')}`;
}

// A path and its line range in one spelling.
const spelled = ({ file, start, end }) =>
  `${file}${start === null ? '' : end === start ? `:${start}` : `:${start}-${end}`}`;

// Text without backticks, `*`, and `_`, without each run of periods that white space, a comma, a semicolon, or the end
// follows, and with white space collapsed and one space after each comma or semicolon, so `Research . D4` and
// `Research D4` match. Each run of white space or periods is read once.
const foldedText = (text) =>
  text
    .replace(/[`*_]+/g, '')
    .replace(/\.+/g, (run, at, all) => {
      const next = all[at + run.length];
      return next === undefined || /[\s,;]/.test(next) ? '' : run;
    })
    .replace(/\s+/g, ' ')
    .replace(/ ?([,;]) ?/g, '$1 ')
    .trim();

const prose = (text) =>
  text
    .toLowerCase()
    .replace(/[`*]+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ [-–—] /g, ' - ');
const normalized = (text) => {
  const spans = codeSpans(text);
  let out = '';
  let last = 0;
  spans.forEach((span, index) => {
    const lead = prose(text.slice(last, span.start));
    out += `${index === 0 ? lead.trimStart() : lead}\`${span.text.length}:${span.text}`;
    last = span.end;
  });
  const tail = prose(text.slice(last));
  return out + (spans.length === 0 ? tail.trim() : tail.trimEnd());
};

// Canonical JSON, including its final newline, is the byte format of the frozen record and its hash.
export function frozenJson(value) {
  const ordered = (item) => {
    if (Array.isArray(item)) return item.map(ordered);
    if (item && typeof item === 'object')
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, ordered(item[key])]),
      );
    return item;
  };
  return `${JSON.stringify(ordered(value), null, 2)}\n`;
}

function runGh(args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: MAX_OUTPUT });
  if (result.error || result.status !== 0)
    throw new Error(`gh failed: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

function caseInventory() {
  const root = SKILL_CASES;
  return ['dev', 'heldout'].flatMap((split) =>
    fs
      .readdirSync(path.join(root, split))
      .sort()
      .filter((name) => name.endsWith('.json') && !name.endsWith('.key.json'))
      .map((name) => JSON.parse(fs.readFileSync(path.join(root, split, name), 'utf8')))
      .map(({ id, kind, issue, round }) => ({ id, kind, split, issue, round })),
  );
}

export function captureSnapshot({ repo, closedBefore, commit, cases = caseInventory() }, run = runGh) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('snapshot needs --repo <owner/repo>');
  if (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(closedBefore ?? '') || !Number.isFinite(time(closedBefore)))
    throw new Error('snapshot needs --closed-before <ISO time with time zone>');
  if (!/^[0-9a-f]{40}$/i.test(commit ?? '')) throw new Error('snapshot needs a full script commit SHA');
  const repository = fetchRepository(repo, run);
  const comments = {};
  for (const plan of [...repository.plans].sort((a, b) => a.number - b.number)) {
    if (!before(plan.closedAt, closedBefore)) continue;
    comments[plan.number] = run([
      'api',
      '--paginate',
      `repos/${repo}/issues/${plan.number}/comments?per_page=100`,
      '--jq',
      '.[] | {id, body, createdAt: .created_at, url: .html_url}',
    ])
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  return {
    version: 1,
    repo,
    cutoff: new Date(closedBefore).toISOString(),
    script_commit: commit,
    repository,
    comments,
    cases,
  };
}

// GitHub can return comments in a different order. Sequence, rather than round number alone, distinguishes cycles.
function reviewRounds(comments, cutoff) {
  const rounds = { code: [], plan: [] };
  const firstRound = (comment) =>
    Number(comment.body.match(/^#{1,6}\s+(?:code|plan) review[^\n]*?\bround\s+(\d+)/im)?.[1] ?? 0);
  const ordered = comments
    .filter((comment) => before(comment.createdAt, cutoff))
    .sort(
      (a, b) =>
        time(a.createdAt) - time(b.createdAt) || firstRound(a) - firstRound(b) || compare(String(a.id), String(b.id)),
    );
  for (const comment of ordered) {
    let block = null;
    let fence = null;
    for (const line of comment.body.split(/\r?\n/)) {
      const marker = line.match(/^\s*(`{3,}|~{3,})/);
      if (marker) {
        if (!fence) fence = marker[1][0];
        else if (fence === marker[1][0]) fence = null;
        continue;
      }
      if (fence) continue;
      const heading = line.match(REVIEW);
      if (heading) {
        const reviewer = heading[1].toLowerCase();
        const sequence = rounds[reviewer];
        const previous = sequence.at(-1);
        const explicit = heading[2].match(/\bround\s+(\d+)/i);
        const round = explicit ? Number(explicit[1]) : (previous?.round ?? 0) + 1;
        const namedCycle = heading[2].match(/\bcycle\s+(\d+)/i);
        const cycle = namedCycle
          ? Number(namedCycle[1])
          : (previous?.cycle ?? 1) + (previous && round < previous.round ? 1 : 0);
        if (explicit && previous?.round === round && previous.cycle === cycle) block = previous;
        else {
          block = {
            round,
            cycle,
            sequence: sequence.length + 1,
            createdAt: comment.createdAt,
            kind: `${reviewer}${/\bdelta\b/i.test(heading[2]) ? '-delta' : ''}`,
            findings: [],
            previous: [],
            modern: false,
          };
          sequence.push(block);
        }
        continue;
      }
      if (!block) continue;
      if (/^(?:#{1,6}\s+)?Previous findings\s*:?\s*$/i.test(line.trim())) block.modern = true;
      const previous = previousStatus(line);
      if (previous) {
        block.previous.push(previous);
        continue;
      }
      // A rated plan finding is a finding of a plan review only. There it gives its kind and its locator through the
      // marks of its prefix; a code review reads no finding from it, also not through `FINDING`. A code finding is
      // recognized and read as scoring reads it (`codeFindingLine`, `codeFindingFields`): any bullet, indentation, or
      // bold severity, any dash glyph, and its category in any marks.
      const rated = ratedPlanFinding(line);
      if (rated && !block.kind.startsWith('plan')) continue;
      const code = rated ? undefined : codeFindingLine(line);
      const finding = rated || code ? undefined : line.match(FINDING);
      if (!rated && !code && !finding) continue;
      const fields = code && codeFindingFields(code.rest);
      const [locator, defect] = fields ? [fields.locator, fields.text] : splitLocator(rated ? rated.rest : finding[3]);
      const item = {
        text: line,
        locator,
        category: rated ? rated.kind : code ? code.severity.toLowerCase() : (finding[1] ?? finding[2]).toLowerCase(),
        class: normalized(line.match(/\bclass:\s*(.+)$/i)?.[1] ?? ''),
        source: { comment: comment.id, url: comment.url ?? null, createdAt: comment.createdAt },
      };
      const key = locatorKey(locator);
      cores.set(item, { key, core: JSON.stringify([key, normalized(defect)]) });
      block.findings.push(item);
    }
  }
  return rounds;
}

// The repeat and fix evidence of the status lines of one review sequence. Each status is read once, against the
// latest earlier round of its cycle with the round number that it names (`statusOf`). A status counts only when the
// round that holds it or the round that it names has the Previous findings format: between two old-format rounds, C2's
// rule that a fixed finding is no longer reported decides. `opens` holds, for each round, every finding that its `open`
// statuses name, ties included, each group of tied findings once. `fixed` holds each finding that a `fixed` or
// `resolved` status names alone and whose key no other finding of its round shares, so a merged or tied key never
// proves a fix. A `rejected` status is neither.
function statusEvidence(sequence) {
  const latest = new Map();
  const opens = new Map();
  const fixed = new Set();
  for (const round of sequence) {
    const repeats = [];
    const groups = new Set();
    for (const status of round.previous) {
      const named = latest.get(`${round.cycle}:${status.round}`);
      if (!named || (!round.modern && !named.modern)) continue;
      const found = statusOf(status, named);
      if (found?.state === 'open') {
        const group = `${named.sequence}\n${found.locator}`;
        if (!groups.has(group)) repeats.push(...found.findings);
        groups.add(group);
      } else if ((found?.state === 'fixed' || found?.state === 'resolved') && found.findings.length === 1) {
        const [finding] = found.findings;
        if (keyCounts(named).get(cores.get(finding).key) === 1) fixed.add(finding);
      }
    }
    opens.set(round, repeats);
    latest.set(`${round.cycle}:${round.round}`, round);
  }
  return { opens, fixed };
}

// How many findings of a round have each key, and the cores of its findings, each computed once per round.
const roundKeys = new WeakMap();
const roundCores = new WeakMap();
function keyCounts(round) {
  if (!roundKeys.has(round)) {
    const counts = new Map();
    for (const finding of round.findings) {
      const { key } = cores.get(finding);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    roundKeys.set(round, counts);
  }
  return roundKeys.get(round);
}
function coreSet(round) {
  if (!roundCores.has(round)) roundCores.set(round, new Set(round.findings.map(findingCore)));
  return roundCores.get(round);
}

// The findings of `round` that the round before it (`prior`) did not report. The format with Previous findings marks a
// repeat `open`: a finding of `round` with the key of a named finding, or, because a repair can move the locator, with
// its defect class. In the old format, a repeat has the text of a finding of the round before it in the same cycle.
function newFindings(round, prior, evidence) {
  const repeats = evidence.opens.get(round) ?? [];
  const keys = new Set(repeats.map((finding) => cores.get(finding).key));
  const classes = new Set(repeats.map((finding) => finding.class).filter(Boolean));
  const oldRepeat = (finding) =>
    !round.modern && !prior.modern && prior.cycle === round.cycle && coreSet(prior).has(findingCore(finding));
  return round.findings.filter(
    (finding) =>
      !oldRepeat(finding) && !keys.has(cores.get(finding).key) && !(finding.class && classes.has(finding.class)),
  );
}

// The comparison key of each finding across rounds: its locator through `locatorKey` (`key`) and, as `core`, that key
// with its text after the locator through `normalized`, kept as two fields, without its list marker and its severity or
// kind tag. A rated plan finding and the same finding in the old format share one core. `reviewRounds` computes each
// key and core once and keeps them out of the frozen record.
const cores = new WeakMap();
const findingCore = (finding) => cores.get(finding).core;

// A round after `sequence[index]` in its cycle confirms the fix of `finding` of that round: a status proves it
// (`evidence.fixed`), or, in the old format, a later old-format review no longer reports it: no finding of that review
// has its complete core, so a longer or changed report is no repeat.
function confirmed(finding, sequence, index, evidence) {
  if (evidence.fixed.has(finding)) return true;
  const round = sequence[index];
  if (round.modern) return false;
  const core = findingCore(finding);
  for (let next = index + 1; next < sequence.length; next++) {
    const later = sequence[next];
    if (later.cycle === round.cycle && !later.modern && !coreSet(later).has(core)) return true;
  }
  return false;
}

function cutoffData(snapshot) {
  const { cutoff, repository } = snapshot;
  return {
    repo: snapshot.repo,
    plans: repository.plans.filter((plan) => before(plan.closedAt, cutoff)),
    issues: repository.issues.filter((item) => before(item.createdAt, cutoff)),
    pulls: repository.pulls
      .filter((item) => before(item.createdAt, cutoff))
      .map((item) => ({
        ...item,
        mergedAt: before(item.mergedAt, cutoff) ? item.mergedAt : null,
        mergeCommit: before(item.mergedAt, cutoff) ? item.mergeCommit : null,
      })),
    commits: repository.commits.filter((item) => before(item.date, cutoff)),
  };
}

// The one plan of each follow-up defect (C9). The follow-up rule of outcomes.mjs already leaves out plan work. An item
// goes to the plan whose landing pull request it cites, then to the highest-numbered cited plan that closed before the
// item was created, then to the highest-numbered plan whose follow-up rule took it. The order of the plans and of the
// items does not change an owner.
function followUpOwners(data, outcomes) {
  const pullByNumber = new Map(data.pulls.map((pull) => [pull.number, pull]));
  const items = new Map([...data.pulls, ...data.issues].map((item) => [item.number, item]));
  const plans = new Map(data.plans.map((plan) => [plan.number, plan]));
  const takers = new Map();
  for (const row of outcomes.values()) {
    for (const id of row.followUps) {
      const number = Number(id.slice(1));
      takers.set(number, [...(takers.get(number) ?? []), row.plan]);
    }
  }
  const owners = new Map();
  for (const [number, candidates] of takers) {
    const item = items.get(number);
    const text = `${item.title ?? ''}\n${item.body ?? ''}`;
    const highest = (list) => (list.length ? Math.max(...list) : null);
    // Every landing pull request of a plan counts, the same set that the follow-up rule of outcomes.mjs takes.
    const byLanding = candidates.filter((plan) =>
      landedPulls(plans.get(plan), data.repo, pullByNumber).some((pull) => cites(text, data.repo, pull.number)),
    );
    const byPlan = candidates.filter(
      (plan) => cites(text, data.repo, plan) && time(plans.get(plan).closedAt) < time(item.createdAt),
    );
    owners.set(number, highest(byLanding) ?? highest(byPlan) ?? highest(candidates));
  }
  return owners;
}

// `drawCommit` is the commit of the escapes.mjs that runs the draw, with `-dirty` when its draw code differs from that
// commit. The frozen part keeps it next to the commit of the snapshot, so a redraw of one snapshot with other code shows.
export function buildDraw(snapshot, seed, { drawCommit, sourceBytes = frozenJson(snapshot) } = {}) {
  if (
    snapshot.version !== 1 ||
    !snapshot.repo ||
    !Number.isFinite(time(snapshot.cutoff)) ||
    !snapshot.script_commit ||
    !snapshot.repository ||
    !snapshot.comments ||
    !Array.isArray(snapshot.cases)
  )
    throw new Error('invalid escape snapshot');
  if (typeof seed !== 'string' || !seed.length) throw new Error('draw needs --seed <seed>');
  if (!/^[0-9a-f]{40}(?:-dirty)?$/.test(drawCommit ?? '')) throw new Error('draw needs the commit of its script');
  const data = cutoffData(snapshot);
  const units = [];
  const devPlans = new Set(snapshot.cases.filter((item) => item.split === 'dev').map((item) => item.issue));
  const outcomes = new Map(planOutcomes(data).map((row) => [row.plan, row]));
  const owners = followUpOwners(data, outcomes);
  for (const plan of [...data.plans].sort((a, b) => a.number - b.number)) {
    const rounds = reviewRounds(snapshot.comments[plan.number] ?? [], snapshot.cutoff);
    const byRound = new Map();
    const add = (reviewer, missed, findings) => {
      const key = `${reviewer}:${missed.sequence}`;
      if (!byRound.has(key))
        byRound.set(key, {
          id: `${plan.number}-${reviewer}-${missed.sequence}`,
          issue: plan.number,
          reviewer,
          missed_round: missed.round,
          cycle: missed.cycle,
          sequence: missed.sequence,
          createdAt: missed.createdAt,
          kind: missed.kind,
          split: devPlans.has(plan.number) ? 'dev' : 'heldout',
          findings: [],
        });
      byRound.get(key).findings.push(...findings);
    };
    for (const reviewer of ['code', 'plan']) {
      const sequence = rounds[reviewer];
      const evidence = statusEvidence(sequence);
      for (let index = 1; index < sequence.length; index++) {
        const found = sequence[index];
        const missed = sequence[index - 1];
        // The first round of a new cycle reviews another sequence: it is no escape of the previous cycle.
        if (found.cycle !== missed.cycle) continue;
        const findings = newFindings(found, missed, evidence).filter((finding) =>
          confirmed(finding, sequence, index, evidence),
        );
        if (findings.length)
          add(
            reviewer,
            missed,
            findings.map((finding) => ({ ...finding, found_round: found.round, origin: 'review' })),
          );
      }
    }
    // A follow-up can cite only the landing pull request. The outcomes rule finds the defects; owners gives each one
    // plan.
    const row = outcomes.get(plan.number);
    const landingTime = row.merged ?? plan.closedAt;
    const missed = rounds.code.filter((round) => time(round.createdAt) <= time(landingTime)).at(-1) ?? {
      round: 1,
      cycle: 1,
      sequence: 1,
      createdAt: landingTime,
      kind: 'code',
    };
    for (const id of row.followUps) {
      const number = Number(id.slice(1));
      if (owners.get(number) !== plan.number) continue;
      const item =
        data.issues.find((issue) => issue.number === number) ?? data.pulls.find((pull) => pull.number === number);
      add('code', missed, [
        { origin: 'follow-up', item: number, text: `${item.title}\n${item.body ?? ''}`, createdAt: item.createdAt },
      ]);
    }
    units.push(...[...byRound.values()].sort((a, b) => compare(a.reviewer, b.reviewer) || a.sequence - b.sequence));
  }
  const seededPlans = data.plans
    .filter((plan) => !devPlans.has(plan.number))
    .map((plan) => ({
      issue: plan.number,
      hash: sha256(`${seed}:${plan.number}`),
    }))
    .sort((a, b) => compare(a.hash, b.hash) || a.issue - b.issue);
  const frozen = {
    version: 1,
    cutoff: snapshot.cutoff,
    script_commit: snapshot.script_commit,
    draw_commit: drawCommit,
    seed,
    snapshot_sha256: sha256(sourceBytes),
    units,
    seeded_plans: seededPlans,
  };
  const record = { frozen, outcomes: [] };
  const manifest = [
    '# Escape draw',
    '',
    '## Frozen',
    '',
    `- Cutoff (exclusive): ${frozen.cutoff}`,
    `- Script commit: ${frozen.script_commit}`,
    `- Draw script commit: ${frozen.draw_commit}`,
    `- Seed (JSON): ${JSON.stringify(seed)}`,
    `- Source snapshot SHA-256: ${frozen.snapshot_sha256}`,
    `- Restricted frozen record SHA-256: ${sha256(frozenJson(frozen))}`,
    '',
    '| Split | Kind | Units |',
    '|---|---|---:|',
    ...['dev', 'heldout'].flatMap((split) =>
      KINDS.map(
        (kind) =>
          `| ${split} | ${kind} | ${units.filter((unit) => unit.split === split && unit.kind === kind).length} |`,
      ),
    ),
    '',
    '### Dev units',
    '',
    'A commitment is the SHA-256 of the canonical JSON of the unit in the restricted record.',
    '',
    '| Issue | Reviewer | Missed round | Kind | Commitment |',
    '|---:|---|---:|---|---|',
    ...units
      .filter((unit) => unit.split === 'dev')
      .map(
        (unit) =>
          `| #${unit.issue} | ${unit.reviewer} | ${unit.missed_round} | ${unit.kind} | ${sha256(frozenJson(unit))} |`,
      ),
    '',
  ].join('\n');
  return { record, manifest };
}

// The rejection reasons of C3, by letter.
const REASONS = {
  a: 'the finding is on lines that the missed round did not see',
  b: 'no later round confirms the fix',
  c: 'the base, head, or plan body of the round cannot be rebuilt',
  d: 'a case for the round existed before the cutoff',
  e: 'a follow-up item that is no defect of this plan',
};
const OUTCOME_FIELDS = new Set([
  'unit',
  'issue',
  'reviewer',
  'kind',
  'missed_round',
  'split',
  'outcome',
  'case',
  'reason',
  'findings',
  'inputs',
  'decided',
  'note',
]);
const OUTCOMES_HEADING = '## Outcomes';
const FROZEN_HASH_LINE = /^- Restricted frozen record SHA-256: ([0-9a-f]{64})$/m;

// The frozen part of a manifest: the text before its `## Outcomes` section, or all of it.
function manifestFrozenPart(text) {
  const at = text.indexOf(`\n\n${OUTCOMES_HEADING}\n`);
  return at === -1 ? text : text.slice(0, at + 1);
}

// Checks one outcome file against its frozen unit: the same identity fields, `taken` with an existing case of the
// unit's issue, split, kind, round, and cycle, or `rejected` with a reason letter of C3.
function checkOutcome(name, outcome, unit, casesDir) {
  const where = `outcome ${name}`;
  if (outcome === null || typeof outcome !== 'object' || Array.isArray(outcome)) fail(`${where} holds no object`);
  const extra = Object.keys(outcome).filter((key) => !OUTCOME_FIELDS.has(key));
  if (extra.length) fail(`${where} has unknown fields: ${extra.join(', ')}`);
  for (const field of ['issue', 'reviewer', 'kind', 'missed_round', 'split']) {
    if (outcome[field] !== unit[field]) {
      fail(
        `${where}: ${field} is ${JSON.stringify(outcome[field])}, the frozen unit has ${JSON.stringify(unit[field])}`,
      );
    }
  }
  if (typeof outcome.decided !== 'string' || !Number.isFinite(time(outcome.decided)))
    fail(`${where}: decided must be an ISO time`);
  if (outcome.findings !== undefined && !Array.isArray(outcome.findings)) fail(`${where}: findings must be a list`);
  // A note explains a judgment call. It stays in the restricted record only: a held-out note can name a defect.
  if (outcome.note !== undefined && typeof outcome.note !== 'string') fail(`${where}: note must be a string`);
  if (outcome.outcome === 'taken') {
    if (outcome.reason !== undefined && outcome.reason !== null) fail(`${where}: a taken unit has no reason`);
    if (typeof outcome.case !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(outcome.case))
      fail(`${where}: a taken unit names its case id`);
    const file = path.join(casesDir, unit.split, `${outcome.case}.json`);
    if (!fs.existsSync(file)) fail(`${where}: case ${outcome.case} has no case file in ${unit.split}`);
    const caseData = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (caseData.id !== outcome.case || caseData.issue !== unit.issue || caseData.split !== unit.split)
      fail(`${where}: case ${outcome.case} is not a ${unit.split} case of issue #${unit.issue}`);
    // The case reviews the missed round of the unit: its kind and its round.
    if (caseData.kind !== unit.kind || caseData.round !== unit.missed_round) {
      fail(
        `${where}: case ${outcome.case} is a ${caseData.kind} case of round ${caseData.round}, not the ${unit.kind} round ${unit.missed_round} of the unit`,
      );
    }
    // And its cycle. A round number can repeat in another review cycle of the plan, also one that gives no unit, so
    // every case of a draw unit records its cycle.
    if (caseData.cycle !== unit.cycle) {
      fail(
        Object.hasOwn(caseData, 'cycle')
          ? `${where}: case ${outcome.case} is a case of cycle ${caseData.cycle}, not cycle ${unit.cycle} of the unit`
          : `${where}: case ${outcome.case} records no cycle; give the case "cycle": ${unit.cycle}`,
      );
    }
  } else if (outcome.outcome === 'rejected') {
    if (outcome.case !== undefined && outcome.case !== null) fail(`${where}: a rejected unit has no case`);
    if (!Object.hasOwn(REASONS, outcome.reason)) fail(`${where}: a rejected unit needs a reason letter a to e`);
  } else {
    fail(`${where}: outcome must be taken or rejected`);
  }
}

// The outcome parts (C7). `files` are the outcome files as { name, text }, one per decided unit, named
// `<unit id>.json`. The record keeps its frozen part byte for byte and gets the outcomes in draw order. The manifest
// keeps its frozen part byte for byte and gets a new `## Outcomes` section: counts by split and reason, and the dev
// outcomes in full, with no held-out unit and no finding text. The same input gives the same output.
export function applyOutcomes({ recordText, manifestText, files, casesDir = SKILL_CASES }) {
  const record = JSON.parse(recordText);
  if (frozenJson(record) !== recordText) fail('the record is not in canonical form; it changed after draw');
  const frozenHash = sha256(frozenJson(record.frozen));
  const frozenManifest = manifestFrozenPart(manifestText);
  if (frozenManifest.match(FROZEN_HASH_LINE)?.[1] !== frozenHash)
    fail('the manifest names another frozen record than this record');
  const order = new Map(record.frozen.units.map((unit, index) => [unit.id, index]));
  const decided = new Map();
  // Each case stands for one unit, so no two units name one case.
  const cases = new Map();
  for (const { name, text } of files) {
    const outcome = JSON.parse(text);
    const id = outcome?.unit;
    if (!order.has(id)) fail(`outcome ${name} names no unit of the draw: ${JSON.stringify(id)}`);
    if (name !== `${id}.json`) fail(`outcome ${name} must be named ${id}.json`);
    if (decided.has(id)) fail(`unit ${id} has two outcome files`);
    checkOutcome(name, outcome, record.frozen.units[order.get(id)], casesDir);
    if (outcome.outcome === 'taken') {
      const key = `${outcome.split}/${outcome.case}`;
      if (cases.has(key)) fail(`case ${outcome.case} is named by units ${cases.get(key)} and ${id}`);
      cases.set(key, id);
    }
    decided.set(id, outcome);
  }
  const outcomes = [...decided.values()].sort((a, b) => order.get(a.unit) - order.get(b.unit));
  const recordOut = frozenJson({ ...record, outcomes });
  const count = (split, test) =>
    record.frozen.units.filter((unit) => unit.split === split && test(decided.get(unit.id))).length;
  const letters = Object.keys(REASONS);
  const section = [
    OUTCOMES_HEADING,
    '',
    `Reasons: ${letters.map((letter) => `(${letter}) ${REASONS[letter]}`).join('; ')}.`,
    '',
    `| Split | Units | Taken | ${letters.map((letter) => `Rejected (${letter})`).join(' | ')} | Pending |`,
    `|---|---:|---:|${letters.map(() => '---:|').join('')}---:|`,
    ...['dev', 'heldout']
      .map((split) =>
        [
          split,
          count(split, () => true),
          count(split, (item) => item?.outcome === 'taken'),
          ...letters.map((letter) => count(split, (item) => item?.outcome === 'rejected' && item.reason === letter)),
          count(split, (item) => item === undefined),
        ].join(' | '),
      )
      .map((line) => `| ${line} |`),
    '',
    '### Dev outcomes',
    '',
    '| Issue | Reviewer | Missed round | Kind | Commitment | Outcome | Case or reason |',
    '|---:|---|---:|---|---|---|---|',
    ...record.frozen.units
      .filter((unit) => unit.split === 'dev' && decided.has(unit.id))
      .map((unit) => {
        const item = decided.get(unit.id);
        const detail = item.outcome === 'taken' ? item.case : `(${item.reason})`;
        return `| #${unit.issue} | ${unit.reviewer} | ${unit.missed_round} | ${unit.kind} | ${sha256(frozenJson(unit))} | ${item.outcome} | ${detail} |`;
      }),
    '',
  ].join('\n');
  return { record: recordOut, manifest: `${frozenManifest}\n${section}`, outcomes };
}

function fail(message) {
  throw new Error(message);
}

// Refuses a restricted file inside a repository: existing parents resolve, so a symlink cannot put restricted data
// back inside a checkout. A new file is write-once; `replace` swaps an existing file through a temporary file.
function writeRestricted(file, content, { replace = false } = {}) {
  const parent = fs.realpathSync(path.dirname(path.resolve(file)));
  for (let dir = parent; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) throw new Error('restricted files must stay outside a repository');
    if (dir === path.dirname(dir)) break;
  }
  if (!replace) {
    fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
    return;
  }
  const temporary = path.join(parent, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}

export function main(argv) {
  const [command, ...args] = argv;
  const options =
    command === 'snapshot'
      ? {
          repo: { type: 'string' },
          'closed-before': { type: 'string' },
          out: { type: 'string' },
          commit: { type: 'string' },
        }
      : command === 'draw'
        ? {
            snapshot: { type: 'string' },
            seed: { type: 'string' },
            record: { type: 'string' },
            manifest: { type: 'string' },
            commit: { type: 'string' },
          }
        : command === 'outcomes'
          ? {
              record: { type: 'string' },
              outcomes: { type: 'string' },
              manifest: { type: 'string' },
              cases: { type: 'string' },
            }
          : null;
  if (!options) throw new Error('usage: escapes.mjs <snapshot|draw|outcomes> [options]');
  const { values } = parseArgs({ args, options, strict: true });
  if (command === 'snapshot') {
    if (!values.out) throw new Error('snapshot needs --out <file>');
    const commit = values.commit ?? headCommit(SCRIPT_DIR);
    const snapshot = captureSnapshot({ repo: values.repo, closedBefore: values['closed-before'], commit });
    writeRestricted(values.out, frozenJson(snapshot));
    return null;
  }
  if (command === 'outcomes') {
    if (!values.record || !values.outcomes || !values.manifest)
      throw new Error('outcomes needs --record <file> --outcomes <dir> --manifest <file> [--cases <dir>]');
    const files = fs
      .readdirSync(values.outcomes)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => ({ name, text: fs.readFileSync(path.join(values.outcomes, name), 'utf8') }));
    const result = applyOutcomes({
      recordText: fs.readFileSync(values.record, 'utf8'),
      manifestText: fs.readFileSync(values.manifest, 'utf8'),
      files,
      ...(values.cases ? { casesDir: path.resolve(values.cases) } : {}),
    });
    writeRestricted(values.record, result.record, { replace: true });
    fs.writeFileSync(values.manifest, result.manifest);
    return `outcomes: ${result.outcomes.length} decided units written to ${String(values.record)} and ${String(values.manifest)}\n`;
  }
  if (!values.snapshot) throw new Error('draw needs --snapshot <file>');
  if (values.record && values.manifest && path.resolve(values.record) === path.resolve(values.manifest))
    throw new Error('record and manifest must be different files');
  const bytes = fs.readFileSync(values.snapshot, 'utf8');
  const drawCommit = drawCommitOf(values.commit);
  const { record, manifest } = buildDraw(JSON.parse(bytes), values.seed, { drawCommit, sourceBytes: bytes });
  if (values.record) writeRestricted(values.record, frozenJson(record));
  if (values.manifest) fs.writeFileSync(values.manifest, manifest);
  return manifest;
}

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
// The repository path of this folder, and the files of the draw code.
const REPOSITORY_SCRIPTS = '.agents/skills/review-benchmark/scripts';
const DRAW_CODE = ['escapes.mjs', 'locator.mjs', 'outcomes.mjs'];

// The output of a git command in `cwd`, or null when it fails. The output is trimmed, unless `raw`: then only Git's
// final newline goes, so a path that ends in a space keeps it. Object replacement is off, so a replacement ref cannot
// make a commit read as another tree.
function git(args, cwd = process.cwd(), raw = false) {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    cwd,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
  });
  if (result.error || result.status !== 0) return null;
  return raw ? result.stdout.replace(/\n$/, '') : result.stdout.trim();
}

// The commit of the checkout of `cwd`.
function headCommit(cwd = process.cwd()) {
  const commit = git(['rev-parse', 'HEAD'], cwd);
  if (!commit) throw new Error('cannot read the script commit; use --commit');
  return commit;
}

// How the running draw code compares with the draw code of `commit` in the repository of the current folder, from any
// folder of it: the tree lookup and the blob hashing run at the repository root, with `ls-tree --full-tree`.
// `unavailable` when the root, the commit, a tree of the commit on the path of a file, or a running file cannot be read
// there; otherwise `differing`, the first file whose path a successful tree read shows missing at `commit` or whose
// running blob (with the filters of its repository path) is not the blob of that path, or neither when every file
// matches. The files can run from a checkout or from a `git archive` of the commit.
function drawCodeCheck(commit) {
  const root = git(['rev-parse', '--show-toplevel'], process.cwd(), true);
  if (root === null || git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], root) === null) {
    return { unavailable: true };
  }
  const running = DRAW_CODE.map((name) => {
    const repositoryPath = `${REPOSITORY_SCRIPTS}/${name}`;
    // `ls-tree` prints `<mode> <type> <oid>\t<path>`, nothing for a missing path, and fails when a tree cannot be read.
    const entry = git(['ls-tree', '--full-tree', commit, '--', repositoryPath], root);
    return {
      name,
      committed: entry === null ? null : (entry.split(/\s/)[2] ?? ''),
      blob: git(['hash-object', `--path=${repositoryPath}`, path.join(SCRIPT_DIR, name)], root),
    };
  });
  if (running.some((file) => file.committed === null || file.blob === null)) return { unavailable: true };
  return { differing: running.find((file) => file.committed !== file.blob)?.name };
}

// The draw commit of the frozen part. A given `--commit` must hold the running draw code, else the draw refuses: it names
// the file that differs only when the comparison establishes one, and otherwise says that the commit or the running
// code cannot be read. Without `--commit`, the draw takes the commit of the current checkout, marked `-dirty` when the
// running code differs from it or cannot be compared.
function drawCommitOf(given) {
  if (given === undefined) {
    const head = headCommit();
    const check = drawCodeCheck(head);
    return check.unavailable || check.differing !== undefined ? `${head}-dirty` : head;
  }
  if (!/^[0-9a-f]{40}$/.test(given)) throw new Error('draw needs the commit of its script');
  const check = drawCodeCheck(given);
  if (check.unavailable) {
    throw new Error(
      `cannot compare the running draw code with ${REPOSITORY_SCRIPTS} at ${given}: the commit, a tree of it, or a ` +
        'running file cannot be read here; fetch the commit or run the scripts of a commit this repository holds',
    );
  }
  if (check.differing !== undefined) {
    throw new Error(
      `the running ${check.differing} differs from ${REPOSITORY_SCRIPTS} at ${given}; run the scripts of that commit`,
    );
  }
  return given;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const output = main(process.argv.slice(2));
    if (output !== null) process.stdout.write(output);
  } catch (error) {
    console.error(`escapes.mjs: ${error.message}`);
    process.exitCode = 1;
  }
}
