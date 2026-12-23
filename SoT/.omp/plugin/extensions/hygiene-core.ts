/**
 * docks-kit-omp extension core: resource detection, reminder text, and live
 * resource checks for workspace hygiene. `hygiene.ts` turns the omp events
 * into calls of these functions and keeps the state that the handlers share.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { run } from "./docks-kit-cli-core.ts";
import {
  ASSIGNMENT,
  ATTACHED_REDIRECT,
  changeDirectory,
  commandBaseName,
  commandWords,
  COMPOSE_VALUE_OPTIONS,
  CONTAINER_ID,
  containsInOrder,
  DECLARATION_COMMANDS,
  declarationIsTracked,
  dockerCommand,
  dockerEnvironment,
  dockerPrefix,
  type DockerTarget,
  exportIsTracked,
  gitArguments,
  lastAbsoluteLine,
  matchesCommand,
  MKTEMP_LONG_OPTIONS,
  namesDaemonVariable,
  quote,
  REDIRECT_OPERATOR,
  resolvePath,
  ROOT_SCOPE,
  type ScopedSegment,
  scopedSegments,
  settledEnvironment,
  SHELL_CODE_COMMANDS,
  SHORT_CLUSTER_WITH_D,
  sshFlags,
  STASH_WITHOUT_ENTRY,
  STDERR_REDIRECT,
  UNRESOLVED,
  unsetVariables,
  WORKTREE_VALUE_OPTIONS,
} from "./hygiene-shell-core.ts";

// ------------------------------------------------------------- constants ----

const DOCKER_CHECK_TIMEOUT_MS = 5000;
const GIT_CHECK_TIMEOUT_MS = 5000;
/** The pre-call stash read delays the command, so it gets a short timeout. */
export const STASH_SNAPSHOT_TIMEOUT_MS = 1000;
/** One line for each stash entry: full ID, short ID, and reflog message, split by NUL. */
const STASH_LIST_FORMAT = "--format=%H%x00%h%x00%gs";
export const SCRATCH_TIMEOUT_MS = 60_000;
export const REPORT_TIMEOUT_MS = 120_000;
const COMMAND_TEXT_LIMIT = 120;
const HEX_CONTAINER_ID = /^[0-9a-f]{12,64}$/i;

export const NON_PRODUCTION_TARGETS: ReadonlySet<string> = new Set([
  "local",
  "development",
  "dev",
  "test",
  "homolog",
  "homologation",
  "staging",
  "preview",
]);

const RM_NOTE = "Add `--rm` to `docker run` so that Docker removes the container when it stops.";
const SCRATCH_NOTE =
  "Prefer a directory from the `scratch_new` tool or `docks-kit scratch new <label>` for temporary files and directories, over `/tmp`.";
const KEEP_SENTENCE =
  "Remove each resource that the task no longer needs. Keep a resource only when the user asked for it or a later step needs it, and name it with the reason in your final answer. Never stop or delete a production resource without an ask in the main session.";

interface OtherRule {
  readonly category: string;
  readonly hint: string;
}

const BACKGROUND: OtherRule = {
  category: "background process",
  hint: "Stop it before your final answer, or start it as a named bash service.",
};
const TERMINAL: OtherRule = {
  category: "detached terminal session",
  hint: "Kill the session when the task no longer needs it.",
};
const TUNNEL: OtherRule = {
  category: "tunnel",
  hint: "Stop the tunnel when the task no longer needs it.",
};
const CLUSTER: OtherRule = {
  category: "cluster or virtual machine",
  hint: "Stop or delete it with the same tool when the task no longer needs it.",
};
const DOCKER_RESOURCE: OtherRule = {
  category: "Docker resource",
  hint: "Remove it with docker volume rm, docker network rm, or docker buildx rm when the task no longer needs it.",
};
const SCHEDULED: OtherRule = {
  category: "scheduled job or service",
  hint: "Remove the entry or unit that you added, or name it in your final answer.",
};
const GLOBAL_INSTALL: OtherRule = {
  category: "global install",
  hint: "Uninstall it unless the user asked for it.",
};
const REMOTE: OtherRule = {
  category: "remote resource",
  hint: "Delete it with the provider's command only when its target is local, development, dev, test, homolog, homologation, staging, or preview, and the task no longer needs it. For a production target, ask the user first. If you do not delete it, name it in your final answer.",
};

const CLUSTER_COMMANDS: ReadonlyArray<ReadonlyArray<string>> = [
  ["kind", "create", "cluster"],
  ["k3d", "cluster", "create"],
  ["minikube", "start"],
  ["multipass", "launch"],
  ["limactl", "start"],
  ["podman", "machine", "start"],
  ["colima", "start"],
];
const REMOTE_COMMANDS: ReadonlyArray<ReadonlyArray<string>> = [
  ["supabase", "branches", "create"],
  ["neonctl", "branches", "create"],
  ["pscale", "branch", "create"],
  ["netlify", "deploy"],
  ["wrangler", "deploy"],
  ["fly", "deploy"],
  ["fly", "launch"],
  ["gh", "repo", "fork"],
  ["gh", "codespace", "create"],
];

// ----------------------------------------------------------------- types ----

export type HygieneResource =
  | { kind: "worktree"; path: string }
  | { kind: "compose"; workingDir: string; down: string; docker: DockerTarget }
  | { kind: "container"; id: string; down: string; docker: DockerTarget }
  | { kind: "scratch"; path: string }
  | { kind: "tempDir"; path: string }
  | { kind: "tempFile"; path: string }
  | {
      kind: "stash";
      /** The directory where the command ran; the reminder names it. */
      directory: string;
      /** The common git directory. A linked worktree shares its stash list with it. */
      gitDir: string;
      id: string;
      shortId: string;
      message: string;
    }
  | { kind: "other"; category: string; command: string; hint: string };

type PathResource = Exclude<HygieneResource, { kind: "other" }>;

/** One line of `git stash list`. */
interface StashEntry {
  readonly id: string;
  readonly shortId: string;
  readonly message: string;
}

function unresolvedNote(noun: string, command: string): string {
  return `You created a ${noun}. When the task no longer needs it, run \`${command}\`.`;
}

// ---------------------------------------------------------------- detect ----

interface Findings {
  readonly resource: (resource: HygieneResource) => void;
  readonly note: (note: string) => void;
}

/** The state that a `cd` or an `export` changes, one for each subshell scope. */
interface ScopeState {
  directory: string | undefined;
  /**
   * The `DOCKER_*` variables that the scope exported, or undefined when a
   * command changed them in a way that detection does not know. An unknown
   * environment stays unknown for the rest of the scope.
   */
  dockerEnvironment: Record<string, string> | undefined;
}

/** One simple command, with the state of its scope applied. */
interface CommandContext {
  readonly name: string;
  readonly words: ReadonlyArray<string>;
  readonly directory: string | undefined;
  /** The Docker environment of the command, or undefined when it is unknown. */
  readonly dockerEnvironment: Readonly<Record<string, string>> | undefined;
}

/**
 * Finds the resources that a successful bash command created. A resource
 * whose path or id is not literal in the command or the output gives a
 * generic note in place of a ledger entry.
 *
 * `stashes` lists the directories where a `git stash` command that can add a
 * stash entry ran. The command text cannot tell which entry it added, or if
 * it added one, so the handlers compare the stash list before and after the
 * command (see stashesBefore and createdStashes).
 */
export function detectResources(
  command: string,
  cwd: string,
  output: string | (() => string),
  home: string,
  platform: NodeJS.Platform = process.platform,
  preparsedSegments?: ReadonlyArray<ScopedSegment>,
): { resources: Array<HygieneResource>; notes: Array<string>; stashes: Array<string> } {
  const found = new Map<string, HygieneResource>();
  const notes: Array<string> = [];
  const stashes = new Set<string>();
  const findings: Findings = {
    resource: (resource) => {
      found.set(resourceKey(resource), resource);
    },
    note: (note) => {
      if (!notes.includes(note)) notes.push(note);
    },
  };

  // A subshell scope starts with a copy of its parent state at its first
  // command, so a `cd` or an unknown Docker environment in a subshell does
  // not change the commands after it.
  const states = new Map<string, ScopeState>([
    [ROOT_SCOPE, { directory: cwd, dockerEnvironment: {} }],
  ]);
  const stateOf = (scope: string): ScopeState => {
    const known = states.get(scope);
    if (known !== undefined) return known;
    const parent = stateOf(scope.slice(0, scope.lastIndexOf("/")));
    const environment = parent.dockerEnvironment;
    const state = {
      directory: parent.directory,
      dockerEnvironment: environment === undefined ? undefined : { ...environment },
    };
    states.set(scope, state);
    return state;
  };

  const segments = preparsedSegments ?? scopedSegments(command, ROOT_SCOPE);
  const owned = ownedOutput(segments, output);
  for (const segment of segments) {
    const { assignments, words, assignsShell } = commandWords(segment.words);
    const first = words[0];
    if (first === undefined) {
      // `DOCKER_HOST=value` without a command changes the daemon when the
      // shell already exports DOCKER_HOST, which detection does not know.
      if (assignsShell && assignments.some(namesDaemonVariable)) {
        stateOf(segment.scope).dockerEnvironment = undefined;
      }
      continue;
    }
    const name = commandBaseName(first);
    const state = stateOf(segment.scope);
    const args = words.slice(1);
    if (name === "cd" || name === "pushd") {
      const directory = changeDirectory(args, state.directory, home);
      state.directory = segment.setupKnown || directory === state.directory ? directory : undefined;
      continue;
    }
    if (name === "export") {
      const environment =
        state.dockerEnvironment !== undefined && exportIsTracked(args)
          ? dockerEnvironment(state.dockerEnvironment, args)
          : undefined;
      state.dockerEnvironment = settledEnvironment(segment, state.dockerEnvironment, environment);
      continue;
    }
    if (name === "unset") {
      const variables = unsetVariables(args);
      let environment: Record<string, string> | undefined;
      if (variables !== undefined && state.dockerEnvironment !== undefined) {
        environment = { ...state.dockerEnvironment };
        for (const variable of variables) delete environment[variable];
      }
      // The shell can inherit a daemon variable that the tracked environment
      // does not hold, so an unset that may not run leaves the daemon unknown.
      const inheritedChange =
        !segment.setupKnown && (variables === undefined || variables.some(namesDaemonVariable));
      state.dockerEnvironment = inheritedChange
        ? undefined
        : settledEnvironment(segment, state.dockerEnvironment, environment);
      continue;
    }
    if (
      Object.hasOwn(SHELL_CODE_COMMANDS, name) ||
      (Object.hasOwn(DECLARATION_COMMANDS, name) && !declarationIsTracked(args))
    ) {
      state.dockerEnvironment = undefined;
    }
    const context: CommandContext = {
      name,
      words,
      directory: state.directory,
      dockerEnvironment:
        state.dockerEnvironment === undefined
          ? undefined
          : dockerEnvironment(state.dockerEnvironment, assignments),
    };
    detectCreation(context, home, owned, platform, findings);
    const matchedOther = otherRules(context, segment.background);
    if (matchedOther.length > 0) {
      const text = segment.words.map(quote).join(" ").slice(0, COMMAND_TEXT_LIMIT);
      for (const rule of matchedOther) {
        findings.resource({
          kind: "other",
          category: rule.category,
          command: text,
          hint: rule.hint,
        });
      }
    }
    const stash = stashDirectory(context, home);
    if (stash !== undefined) stashes.add(stash);
  }
  return { resources: [...found.values()], notes, stashes: [...stashes] };
}

/**
 * The tool output when one command owns it, else undefined. A command owns
 * the output only when it runs alone, without a wrapper, and prints to the
 * output. These cases fail:
 *
 * - A substitution such as `f=$(mktemp)` captures what mktemp prints.
 * - Another command can print an unrelated path or container ID, or `||`
 *   can skip the command.
 * - A wrapper such as `env` or `time` stands between the command and the
 *   output.
 * - A redirection or a process substitution sends the output elsewhere.
 *
 * The callers then give the generic note.
 */
function ownedOutput(
  segments: ReadonlyArray<ScopedSegment>,
  output: string | (() => string),
): (() => string) | undefined {
  const sole = segments.length === 1 ? segments[0] : undefined;
  if (sole === undefined || !printsToOutput(sole.words) || !runsWithoutWrapper(sole.words)) {
    return undefined;
  }
  if (typeof output === "string") return () => output;
  let cached: string | undefined;
  return () => {
    cached ??= output();
    return cached;
  };
}

function detectCreation(
  context: CommandContext,
  home: string,
  owned: (() => string) | undefined,
  platform: NodeJS.Platform,
  findings: Findings,
): void {
  const { name, words, directory } = context;
  if (name === "git") {
    const git = gitArguments(words, directory, home);
    if (git.args[0] === "worktree" && git.args[1] === "add") {
      detectWorktree(git.args.slice(2), git.directory, home, findings);
    }
    return;
  }

  const docker = dockerCommand(name, words, context.dockerEnvironment);
  if (docker !== undefined) {
    const { target, args } = docker;
    if (args[0] === "compose") detectCompose(args.slice(1), target, directory, home, findings);
    else if (args[0] === "run") detectContainer(args.slice(1), target, owned, findings);
    else if (args[0] === "container" && args[1] === "run") {
      detectContainer(args.slice(2), target, owned, findings);
    }
    return;
  }

  if (name === "docks-kit" && words[1] === "scratch" && words[2] === "new") {
    const ownPath = owned === undefined ? undefined : lastAbsoluteLine(owned());
    if (ownPath === undefined) {
      findings.note(unresolvedNote("scratch directory", "docks-kit scratch remove <path>"));
    } else {
      findings.resource({ kind: "scratch", path: ownPath });
    }
    return;
  }

  if (name === "mktemp") detectMktemp(words.slice(1), owned, platform, findings);
}

/** mktemp creates a file, or a directory with `-d`; a dry run (`-u`) creates nothing. */
function detectMktemp(
  args: ReadonlyArray<string>,
  owned: (() => string) | undefined,
  platform: NodeJS.Platform,
  findings: Findings,
): void {
  const effect = mktempEffect(args, platform);
  if (effect === "nothing") return;
  const path = owned === undefined ? undefined : lastAbsoluteLine(owned());
  const directory = effect === "directory";
  if (path === undefined) {
    const noun = directory ? "temporary directory" : "temporary file";
    findings.note(unresolvedNote(noun, "docks-kit scratch remove <path>"));
  } else {
    findings.resource({ kind: directory ? "tempDir" : "tempFile", path });
  }
  findings.note(SCRATCH_NOTE);
}

/**
 * Reads the options of an mktemp call. GNU mktemp accepts options before and
 * after the template and a unique prefix of each long option; macOS mktemp
 * takes a prefix after `-t`. An option value, the template, and every word
 * after `--` are not options, so `--suffix -upload` is no dry run.
 */
function mktempEffect(
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): "file" | "directory" | "nothing" {
  let directory = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (word === "--") break;
    if (!word.startsWith("-") || word === "-") continue;
    if (word.startsWith("--")) {
      const typed = word.split("=", 1)[0] ?? word;
      const matches = MKTEMP_LONG_OPTIONS.filter((option) => option.startsWith(typed));
      const option = matches.includes(typed)
        ? typed
        : matches.length === 1
          ? matches[0]
          : undefined;
      // mktemp stops on an unknown or ambiguous option, so it creates nothing.
      if (option === undefined || option === "--dry-run" || option === "--help") return "nothing";
      if (option === "--version") return "nothing";
      if (option === "--directory") directory = true;
      if (option === "--suffix" && !word.includes("=")) index++;
      continue;
    }
    for (let at = 1; at < word.length; at++) {
      const flag = word[at];
      if (flag === "u") return "nothing";
      if (flag === "d") directory = true;
      if (flag === "p" || (flag === "t" && platform === "darwin")) {
        // `-p DIR` takes the next word; in `-pDIR` the rest of the word is the value.
        if (at === word.length - 1) index++;
        break;
      }
    }
  }
  return directory ? "directory" : "file";
}

/**
 * True when the command of the segment is its first word after the
 * `NAME=value` words and the redirections. A redirection before the command,
 * as in `2>/dev/null mktemp`, applies to the command itself, so it is no
 * wrapper.
 */
function runsWithoutWrapper(words: ReadonlyArray<string>): boolean {
  let first: string | undefined;
  for (let index = 0; index < words.length && first === undefined; index++) {
    const word = words[index] ?? "";
    if (REDIRECT_OPERATOR.test(word)) index++;
    else if (!ATTACHED_REDIRECT.test(word) && !ASSIGNMENT.test(word)) first = word;
  }
  return first !== undefined && first === commandWords(words).words[0];
}

/**
 * True when the standard output of the segment reaches the tool output: no
 * word redirects the standard output or the input, and no word runs a
 * process substitution. A redirection of the standard error alone, such as
 * `2>&1` or `2>/dev/null`, keeps the standard output in place.
 */
function printsToOutput(words: ReadonlyArray<string>): boolean {
  return !words.some(
    (word) =>
      ((REDIRECT_OPERATOR.test(word) || ATTACHED_REDIRECT.test(word)) &&
        !STDERR_REDIRECT.test(word)) ||
      word.includes("<(") ||
      word.includes(">("),
  );
}

function detectWorktree(
  args: ReadonlyArray<string>,
  directory: string | undefined,
  home: string,
  findings: Findings,
): void {
  let optionsEnded = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
    } else if (!optionsEnded && Object.hasOwn(WORKTREE_VALUE_OPTIONS, word)) {
      index++;
    } else if (optionsEnded || !word.startsWith("-") || word === "-") {
      const path = resolvePath(word, directory, home);
      if (path === undefined) {
        findings.note(unresolvedNote("git worktree", "git worktree remove -- <path>"));
      } else {
        findings.resource({ kind: "worktree", path });
      }
      return;
    }
  }
}

function detectCompose(
  args: ReadonlyArray<string>,
  target: DockerTarget | undefined,
  directory: string | undefined,
  home: string,
  findings: Findings,
): void {
  const files: Array<string> = [];
  let project: string | undefined;
  let projectDirectory: string | undefined;
  let subcommand: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    const equals = word.startsWith("-") ? word.indexOf("=") : -1;
    const option = equals > 0 ? word.slice(0, equals) : word;
    if (Object.hasOwn(COMPOSE_VALUE_OPTIONS, option)) {
      const value = equals > 0 ? word.slice(equals + 1) : args[++index];
      if (value === undefined) break;
      if (option === "-f" || option === "--file") files.push(value);
      else if (option === "-p" || option === "--project-name") project = value;
      else if (option === "--project-directory") projectDirectory = value;
    } else if (!word.startsWith("-")) {
      subcommand = word;
      break;
    }
  }
  if (subcommand !== "up" && subcommand !== "start") return;

  const unresolved = unresolvedNote(
    "detached container",
    "docker compose --project-directory <path> down",
  );
  const resolvedFiles: Array<string> = [];
  for (const file of files) {
    const path = file === "-" ? undefined : resolvePath(file, directory, home);
    if (path === undefined) {
      findings.note(unresolved);
      return;
    }
    resolvedFiles.push(path);
  }
  const firstFile = resolvedFiles[0];
  const workingDir =
    projectDirectory !== undefined
      ? resolvePath(projectDirectory, directory, home)
      : firstFile !== undefined
        ? dirname(firstFile)
        : directory;
  if (
    target === undefined ||
    workingDir === undefined ||
    (project !== undefined && UNRESOLVED.test(project))
  ) {
    findings.note(unresolved);
    return;
  }

  const down = [dockerPrefix(target), "compose"];
  if (project !== undefined) down.push("-p", quote(project));
  if (projectDirectory !== undefined || resolvedFiles.length === 0) {
    down.push("--project-directory", quote(workingDir));
  }
  for (const file of resolvedFiles) down.push("-f", quote(file));
  down.push("down");
  findings.resource({ kind: "compose", workingDir, down: down.join(" "), docker: target });
}

function detectContainer(
  args: ReadonlyArray<string>,
  target: DockerTarget | undefined,
  owned: (() => string) | undefined,
  findings: Findings,
): void {
  const detached = args.some(
    (word) => word === "--detach" || word === "--detach=true" || SHORT_CLUSTER_WITH_D.test(word),
  );
  const removesItself = args.some((word) => word === "--rm" || word === "--rm=true");
  if (detached) {
    const fullId =
      target !== undefined && owned !== undefined ? lastContainerIdLine(owned()) : undefined;
    if (target !== undefined && fullId !== undefined) {
      const id = fullId.slice(0, 12);
      const prefix = dockerPrefix(target);
      const down = removesItself
        ? `${prefix} stop ${id}`
        : `${prefix} stop ${id} && ${prefix} rm ${id}`;
      findings.resource({ kind: "container", id, down, docker: target });
    } else {
      findings.note(unresolvedNote("detached container", "docker stop <id>"));
    }
  }
  if (!removesItself) findings.note(RM_NOTE);
}

/**
 * The last line that is a full container ID. omp appends notices such as
 * `Wall time: N seconds` after the command output, so the ID need not be the
 * last line.
 */
function lastContainerIdLine(output: string): string | undefined {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => CONTAINER_ID.test(line))
    .pop();
}

function otherRules(context: CommandContext, background: boolean): Array<OtherRule> {
  const { name, words } = context;
  const rules: Array<OtherRule> = [];
  const args = words.slice(1);
  const has = (word: string): boolean => args.includes(word);
  const hasAny = (...candidates: Array<string>): boolean => candidates.some(has);
  const global = hasAny("-g", "--global");

  if (background || name === "nohup" || name === "setsid" || name === "disown" || has("disown")) {
    rules.push(BACKGROUND);
  }

  const detachFlag = args.some((word) => SHORT_CLUSTER_WITH_D.test(word));
  if (((name === "tmux" && hasAny("new", "new-session")) || name === "screen") && detachFlag) {
    rules.push(TERMINAL);
  }

  const ssh = name === "ssh" ? sshFlags(args) : undefined;
  if (
    name === "ngrok" ||
    (name === "cloudflared" && has("tunnel")) ||
    (name === "kubectl" && has("port-forward")) ||
    (ssh !== undefined &&
      (ssh.has("L") || ssh.has("R") || ssh.has("D")) &&
      (ssh.has("N") || ssh.has("f")))
  ) {
    rules.push(TUNNEL);
  }

  if (CLUSTER_COMMANDS.some((pattern) => matchesCommand(name, words, pattern))) {
    rules.push(CLUSTER);
  }

  const docker = dockerCommand(name, words, context.dockerEnvironment)?.args;
  if (
    docker !== undefined &&
    (docker[0] === "volume" || docker[0] === "network" || docker[0] === "buildx") &&
    docker[1] === "create"
  ) {
    rules.push(DOCKER_RESOURCE);
  }

  if (
    (name === "crontab" && !has("-l")) ||
    name === "at" ||
    (name === "systemctl" && has("--user") && hasAny("enable", "start")) ||
    (name === "systemd-run" && has("--user")) ||
    (name === "launchctl" && hasAny("load", "bootstrap"))
  ) {
    rules.push(SCHEDULED);
  }

  if (
    (name === "npm" && hasAny("i", "install") && global) ||
    (name === "bun" && hasAny("add", "install", "i") && global) ||
    (name === "pnpm" && has("add") && global) ||
    (name === "yarn" && containsInOrder(args, ["global", "add"])) ||
    (/^pip[0-9.]*$/.test(name) && has("install") && has("--user")) ||
    ((name === "pipx" || name === "cargo" || name === "go") && has("install"))
  ) {
    rules.push(GLOBAL_INSTALL);
  }

  if (
    (name === "vercel" && !has("env")) ||
    REMOTE_COMMANDS.some((pattern) => matchesCommand(name, words, pattern))
  ) {
    rules.push(REMOTE);
  }
  return rules;
}

/**
 * The directory of a `git stash` command that can add a stash entry, else
 * undefined. An unknown directory also gives undefined: the handlers can then
 * read no stash list, so they record nothing and give no note.
 */
function stashDirectory(context: CommandContext, home: string): string | undefined {
  if (context.name !== "git") return undefined;
  const git = gitArguments(context.words, context.directory, home);
  if (git.args[0] !== "stash" || Object.hasOwn(STASH_WITHOUT_ENTRY, git.args[1] ?? ""))
    return undefined;
  return git.directory;
}

// ----------------------------------------------------------- reminders ----

export function resourceKey(resource: HygieneResource): string {
  let key: string;
  switch (resource.kind) {
    case "worktree":
    case "scratch":
    case "tempDir":
    case "tempFile":
      key = `${resource.kind}:${resource.path}`;
      break;
    case "compose":
      key = `compose:${dockerPrefix(resource.docker)}:${resource.workingDir}`;
      break;
    case "container":
      key = `container:${dockerPrefix(resource.docker)}:${resource.id}`;
      break;
    case "stash":
      key = `stash:${resource.gitDir}:${resource.id}`;
      break;
    case "other":
      key = `other:${resource.category}:${resource.command}`;
      break;
  }
  return key;
}

function describeResource(resource: PathResource): string {
  let description: string;
  switch (resource.kind) {
    case "worktree":
      description = `the worktree ${resource.path}`;
      break;
    case "compose":
      description = `the compose project in ${resource.workingDir}`;
      break;
    case "container":
      description = `the container ${resource.id}`;
      break;
    case "scratch":
      description = `the scratch directory ${resource.path}`;
      break;
    case "tempDir":
      description = `the temporary directory ${resource.path}`;
      break;
    case "tempFile":
      description = `the temporary file ${resource.path}`;
      break;
    case "stash":
      description = `the git stash entry ${resource.shortId} (${resource.message}) in ${resource.directory}`;
      break;
  }
  return description;
}

/**
 * The command that removes the resource. For a stash entry, the command that
 * shows its current `stash@{n}` name: the name of an entry changes when
 * another entry is added or removed, so no fixed pop or drop command is safe.
 * When the worktree of the entry is gone, a read-only list of the common git
 * directory; it needs no worktree.
 */
export function cleanupCommand(resource: HygieneResource): string {
  let command: string;
  switch (resource.kind) {
    case "worktree":
      command = `git worktree remove -- ${quote(resource.path)}`;
      break;
    case "compose":
    case "container":
      command = resource.down;
      break;
    case "scratch":
    case "tempDir":
    case "tempFile":
      command = `docks-kit scratch remove ${quote(resource.path)}`;
      break;
    case "stash":
      command = existsSync(resource.directory)
        ? `git -C ${quote(resource.directory)} stash list --format='%h %gd %gs'`
        : `git --git-dir=${quote(resource.gitDir)} stash list --format='%h %gd %gs'`;
      break;
    case "other":
      command = resource.hint;
      break;
  }
  return command;
}

export function creationReminder(resource: HygieneResource): string {
  if (resource.kind === "other") {
    return `This command created a ${resource.category} (\`${resource.command}\`). ${resource.hint}`;
  }
  if (resource.kind === "stash") {
    return `The stash list got ${describeResource(resource)} while this command ran. When the task no longer needs it, ${cleanupAction(resource)}.`;
  }
  return `You created ${describeResource(resource)}. When the task no longer needs it, ${cleanupAction(resource)}.`;
}

/**
 * Names the entry, so the agent does not pop a stash entry of another owner.
 * The user or another session can add an entry while the command runs (see
 * createdStashes). A default message such as `WIP on main: abc1234 subject`
 * does not prove the owner, because two sessions on one branch make the same
 * message. So the agent pops the entry only when it holds a unique message
 * that the agent gave with `-m`, and it never drops the entry. When the
 * worktree of the entry is gone, a pop in another worktree would put the
 * changes into a checkout of the user or of another task, so the reminder
 * then asks only to name the entry.
 */
function cleanupAction(resource: PathResource): string {
  if (resource.kind === "stash" && !existsSync(resource.directory)) {
    return `its worktree was removed. Run \`${cleanupCommand(resource)}\` to see ${resource.shortId}. Do not pop or drop it, and name it in your final answer`;
  }
  if (resource.kind === "stash") {
    return `run \`${cleanupCommand(resource)}\` and find ${resource.shortId}. Pop that entry by its \`stash@{n}\` name only when its message is a unique message that you gave with \`-m\`. Otherwise do not pop or drop it, and name it in your final answer`;
  }
  return `run \`${cleanupCommand(resource)}\``;
}

function stopLine(resource: HygieneResource): string {
  if (resource.kind === "other") {
    return `- ${resource.category}: \`${resource.command}\` (${resource.hint})`;
  }
  return `- ${describeResource(resource)}: ${cleanupAction(resource)}`;
}

export function stopReminder(
  verified: ReadonlyArray<HygieneResource>,
  unverified: ReadonlyArray<HygieneResource>,
): string {
  const lines: Array<string> = [];
  if (verified.length > 0) {
    lines.push("These resources from this session still exist:", ...verified.map(stopLine));
  }
  if (unverified.length > 0) {
    lines.push(
      "These commands from this session may have left something running, installed, or created:",
      ...unverified.map(stopLine),
    );
  }
  lines.push(KEEP_SENTENCE);
  return lines.join("\n");
}

// ------------------------------------------------------- resource checks ----

async function dockerListsAny(target: DockerTarget, args: ReadonlyArray<string>): Promise<boolean> {
  try {
    const result = await run("docker", [...target.options, ...args], {
      env: { ...process.env, ...target.environment },
      timeoutMs: DOCKER_CHECK_TIMEOUT_MS,
    });
    return result.code === 0 && result.stdout.trim() !== "";
  } catch {
    return false;
  }
}

/**
 * The entries of `git <location> stash list`, or undefined when git fails or
 * the timeout stops it.
 */
export async function stashList(
  location: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<Array<StashEntry> | undefined> {
  try {
    const result = await run("git", [...location, "stash", "list", STASH_LIST_FORMAT], {
      timeoutMs,
    });
    if (result.code !== 0) return undefined;
    return result.stdout
      .split(/\r?\n/)
      .filter((line) => line !== "")
      .map((line) => {
        const [id = "", shortId = "", message = ""] = line.split("\0");
        return { id, shortId, message };
      });
  } catch {
    return undefined;
  }
}

/** The absolute common git directory of `directory`, or undefined when git fails. */
async function commonGitDir(directory: string): Promise<string | undefined> {
  try {
    const result = await run("git", ["-C", directory, "rev-parse", "--git-common-dir"], {
      timeoutMs: GIT_CHECK_TIMEOUT_MS,
    });
    const path = result.stdout.trim();
    return result.code === 0 && path !== "" ? resolve(directory, path) : undefined;
  } catch {
    return undefined;
  }
}

async function dockerContainerIds(target: DockerTarget): Promise<ReadonlySet<string> | undefined> {
  try {
    const result = await run("docker", [...target.options, "ps", "-aq"], {
      env: { ...process.env, ...target.environment },
      timeoutMs: DOCKER_CHECK_TIMEOUT_MS,
    });
    if (result.code !== 0) return undefined;
    const ids = new Set<string>();
    for (const raw of result.stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (line !== "") ids.add(line);
    }
    return ids;
  } catch {
    return undefined;
  }
}

export interface DockerCheckCache {
  readonly batchedTargets: ReadonlySet<string>;
  readonly containerIds: Map<string, Promise<ReadonlySet<string> | undefined>>;
}

export function createDockerCheckCache(
  resources: ReadonlyArray<HygieneResource>,
): DockerCheckCache {
  const counts = new Map<string, number>();
  for (const resource of resources) {
    if (resource.kind !== "container") continue;
    const prefix = dockerPrefix(resource.docker);
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  const batchedTargets = new Set<string>();
  for (const [prefix, count] of counts) {
    if (count > 1) batchedTargets.add(prefix);
  }
  return { batchedTargets, containerIds: new Map() };
}

export type StashListCache = Map<string, Promise<Array<StashEntry> | undefined>>;

export async function stillExists(
  resource: HygieneResource,
  stashCache?: StashListCache,
  dockerCache?: DockerCheckCache,
): Promise<boolean> {
  let exists: boolean | Promise<boolean>;
  switch (resource.kind) {
    case "worktree":
    case "scratch":
    case "tempDir":
    case "tempFile":
      exists = existsSync(resource.path);
      break;
    case "compose":
      exists = dockerListsAny(resource.docker, [
        "ps",
        "-q",
        "--filter",
        `label=com.docker.compose.project.working_dir=${resource.workingDir}`,
      ]);
      break;
    case "container": {
      const prefix = dockerPrefix(resource.docker);
      if (dockerCache?.batchedTargets.has(prefix) === true) {
        let pending = dockerCache.containerIds.get(prefix);
        if (pending === undefined) {
          pending = dockerContainerIds(resource.docker);
          dockerCache.containerIds.set(prefix, pending);
        }
        const ids = await pending;
        if (ids === undefined || ids.size === 0) {
          exists = false;
        } else {
          let matched = false;
          for (const line of ids) {
            if (
              !HEX_CONTAINER_ID.test(line) ||
              line.startsWith(resource.id) ||
              resource.id.startsWith(line)
            ) {
              matched = true;
              break;
            }
          }
          exists = matched;
        }
      } else {
        exists = dockerListsAny(resource.docker, ["ps", "-aq", "--filter", `id=${resource.id}`]);
      }
      break;
    }
    case "stash": {
      // The read uses the common git directory, so it also works after the
      // agent removes the worktree where the command ran. A failed read gives
      // no reminder, the same as dockerListsAny. The read fails mainly when
      // the repository is gone, and its stash list is then gone too. A
      // reminder that the extension cannot check is a possible false reminder.
      let pending = stashCache?.get(resource.gitDir);
      if (pending === undefined) {
        pending = stashList([`--git-dir=${resource.gitDir}`], GIT_CHECK_TIMEOUT_MS);
        stashCache?.set(resource.gitDir, pending);
      }
      const entries = await pending;
      exists = entries?.some((entry) => entry.id === resource.id) === true;
      break;
    }
    case "other":
      exists = true;
      break;
  }
  return exists;
}

/**
 * The stash entries that are in the list after the call and not in its
 * snapshot. The user or another session can add an entry between the two
 * reads, for example while omp waits for the approval of the call, and that
 * entry also counts. So the reminder names the entry and its message, and it
 * tells the agent to check the message and never to drop the entry.
 */
export async function createdStashes(
  directories: ReadonlyArray<string>,
  snapshot: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): Promise<Array<HygieneResource>> {
  if (snapshot === undefined) return [];
  const created = await Promise.all(
    directories.map(async (directory): Promise<Array<HygieneResource>> => {
      const before = snapshot.get(directory);
      if (before === undefined) return [];
      const entries = await stashList(["-C", directory], GIT_CHECK_TIMEOUT_MS);
      if (entries === undefined) return [];
      const added = entries.filter((entry) => !before.has(entry.id));
      if (added.length === 0) return [];
      const gitDir = await commonGitDir(directory);
      if (gitDir === undefined) return [];
      return added.map((entry) => ({
        kind: "stash",
        directory,
        gitDir,
        id: entry.id,
        shortId: entry.shortId,
        message: entry.message.slice(0, COMMAND_TEXT_LIMIT),
      }));
    }),
  );
  return created.flat();
}
