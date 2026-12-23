import { isAbsolute, posix, resolve } from "node:path";
import { NON_PRODUCTION_TARGETS } from "./hygiene-core.ts";
import {
  ATTACHED_REDIRECT,
  changeDirectory,
  commandBaseName,
  COMPOSE_VALUE_OPTIONS,
  REDIRECT_OPERATOR,
  resolvePath,
  ROOT_SCOPE,
  type ScopedSegment,
  scopedSegments,
  WORKTREE_VALUE_OPTIONS,
} from "./hygiene-shell-core.ts";

export interface GuardBlock {
  readonly block: true;
  readonly reason: string;
}

interface GuardScopeState {
  directory: string | undefined;
  env: Record<string, string | undefined>;
}

interface UnwrappedCommand {
  readonly name: string;
  readonly words: ReadonlyArray<string>;
  readonly assignments: ReadonlyArray<string>;
  readonly unsetKeys: ReadonlySet<string>;
  readonly usedSudo: boolean;
  readonly blocked?: GuardBlock;
}

const MAX_SHELL_DEPTH = 4;

const GUARD_RESERVED_WORDS: ReadonlySet<string> = new Set([
  "{",
  "}",
  "!",
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "coproc",
]);

const ASSIGNMENT_ANY = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const SHELL_INTERPRETERS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const FILE_DELETE_COMMANDS: ReadonlySet<string> = new Set(["rm", "unlink", "shred"]);
const SAFE_DEVICES: ReadonlySet<string> = new Set([
  "/dev/null",
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
]);
const RM_LONG_FORBIDDEN =
  /^--(?:r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?|d(?:i(?:r)?)?|n(?:o(?:-(?:p(?:r(?:e(?:s(?:e(?:r(?:v(?:e(?:-(?:r(?:o(?:o(?:t)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)$/;
const SHRED_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-n",
  "--iterations",
  "-s",
  "--size",
  "--random-source",
]);
const SUDO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-u",
  "-g",
  "-C",
  "-D",
  "-h",
  "-p",
  "-r",
  "-t",
  "-T",
  "-U",
  "-R",
]);
const DOAS_VALUE_FLAGS: ReadonlySet<string> = new Set(["-u", "-C"]);
const ENV_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-a",
  "--argv0",
  "--block-signal",
  "--default-signal",
  "--ignore-signal",
  "--list-signal-handling",
]);
const XARGS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-a",
  "-d",
  "-E",
  "-I",
  "-J",
  "-L",
  "-n",
  "-P",
  "-s",
  "--arg-file",
  "--delimiter",
  "--eof",
  "--replace",
  "--max-lines",
  "--max-args",
  "--max-procs",
  "--max-chars",
  "--process-slot-var",
]);
const TIMEOUT_VALUE_FLAGS: ReadonlySet<string> = new Set(["-k", "-s", "--kill-after", "--signal"]);
const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);
const GIT_PUSH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-o",
  "--push-option",
  "--repo",
  "--receive-pack",
  "--exec",
]);
const GIT_BRANCH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-u",
  "--set-upstream-to",
  "--format",
  "--sort",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--column",
]);
const GIT_CHECKOUT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-b",
  "-B",
  "--orphan",
  "--conflict",
  "--pathspec-from-file",
]);
const GIT_RESTORE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-s",
  "--source",
  "--conflict",
  "--pathspec-from-file",
]);
const BULK_GIT_PATHSPECS: ReadonlySet<string> = new Set([".", "./", ":/", ":(top)", "*", "./*"]);
const LOCAL_DOCKER_CONTEXTS: ReadonlySet<string> = new Set([
  "default",
  "desktop-linux",
  "colima",
  "rancher-desktop",
  "orbstack",
  "rootless",
  "podman-machine-default",
]);
const DOCKER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-H",
  "--host",
  "-c",
  "--context",
  "--config",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
  "-l",
  "--log-level",
]);
const PODMAN_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-c",
  "--connection",
  "--url",
  "--identity",
  "--log-level",
  "--root",
  "--runroot",
  "--runtime",
  "--storage-driver",
  "--storage-opt",
  "--tmpdir",
  "--cgroup-manager",
  "--events-backend",
  "--network-backend",
  "--volumepath",
]);
const REMOTE_PROVIDER_CLIS: ReadonlySet<string> = new Set([
  "kubectl",
  "oc",
  "helm",
  "wrangler",
  "vercel",
  "netlify",
  "fly",
  "flyctl",
  "supabase",
  "neonctl",
  "neon",
  "pscale",
  "aws",
  "gcloud",
  "gsutil",
  "az",
  "terraform",
  "pulumi",
  "rclone",
  "heroku",
  "railway",
  "doctl",
  "turso",
  "firebase",
  "s3cmd",
  "hcloud",
  "linode-cli",
  "scw",
  "oci",
  "ibmcloud",
  "nomad",
  "eksctl",
  "render",
  "mc",
]);
const REMOTE_DESTRUCTIVE_VERBS: ReadonlySet<string> = new Set([
  "delete",
  "destroy",
  "rm",
  "rb",
  "rmdir",
  "del",
  "drop",
  "truncate",
  "purge",
  "remove",
  "undeploy",
  "uninstall",
  "terminate",
  "wipe",
  "deprovision",
  "teardown",
  "cleanup",
  "deletefile",
]);
const REMOTE_TARGET_FLAGS: ReadonlySet<string> = new Set([
  "-n",
  "--namespace",
  "--context",
  "--kube-context",
  "--env",
  "-e",
  "--environment",
  "--project",
  "--project-id",
  "--project-ref",
  "--app",
  "-a",
  "--stage",
  "--target",
  "--profile",
  "--workspace",
  "--stack",
  "--cluster",
  "--branch",
  "--resource-group",
  "-g",
  "--subscription",
  "--db",
  "--database",
]);
const SSH_VALUE_OPTIONS = "BbcDEeFIiJLlmOoPpQRSWw";
const REMOTE_SSH_DESTRUCTIVE =
  /(?:^|[\s;&|(`'"])(?:sudo\s+)?(?:(?:[\w.~/-]*\/)?(?:rm|shred|unlink|truncate)|find\b[^;&|]*\s-delete\b|(?:docker|podman)(?:-compose)?\b[^;&|]*\s(?:rm|rmi|stop|kill|down|prune)\b|systemctl\b[^;&|]*\s(?:stop|disable|mask)\b|kill(?:all)?\b|pkill\b)(?=[\s;&|)`'"]|$)/;
const SQL_DESTRUCTIVE = /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i;
const MONGO_DESTRUCTIVE = /(?:\.drop(?:database)?\s*\(|\bdrop\s+(?:database|collection)\b)/i;
const REDIS_DESTRUCTIVE = /\bflush(?:all|db)\b/i;
const LOCAL_HOST_URL =
  /^(?:unix|npipe):\/\/|^(?:tcp|http|https|ssh|postgres|postgresql|mysql|mongodb(?:\+srv)?|rediss?):\/\/(?:[^/@]*@)?(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?:[:/?]|$)/i;
const URL_WITH_HOST =
  /^(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|rediss?):\/\/(?:[^/@]*@)?([^/:?]+)/i;

function block(reason: string): GuardBlock {
  return { block: true, reason };
}

function isNonProductionValue(value: string): boolean {
  const parts = value.toLowerCase().split(/[^a-z0-9]+/);
  return parts.some((part) => part !== "" && NON_PRODUCTION_TARGETS.has(part));
}

function isLocalHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  if (trimmed === "") return true;
  if (trimmed.startsWith("/")) return true;
  if (
    trimmed === "localhost" ||
    trimmed === "127.0.0.1" ||
    trimmed === "::1" ||
    trimmed === "[::1]"
  ) {
    return true;
  }
  return LOCAL_HOST_URL.test(trimmed);
}

function checkAssignment(assignment: string): GuardBlock | undefined {
  const eq = assignment.indexOf("=");
  if (eq <= 0) return undefined;
  const rawName = assignment.slice(0, eq);
  const name = rawName.endsWith("+") ? rawName.slice(0, -1) : rawName;
  const value = assignment.slice(eq + 1);
  if (name === "HOME") {
    return block("Do not reassign HOME.");
  }
  if (name === "GIT_CONFIG_PARAMETERS" && /core\.hookspath/i.test(value)) {
    return block("Do not set core.hooksPath via GIT_CONFIG_PARAMETERS to skip repository hooks.");
  }
  if (/^GIT_CONFIG_KEY_\d+$/.test(name) && value.trim().toLowerCase() === "core.hookspath") {
    return block("Do not set core.hooksPath via GIT_CONFIG_KEY_* to skip repository hooks.");
  }
  return undefined;
}

function applyAssignment(env: Record<string, string | undefined>, assignment: string): void {
  const eq = assignment.indexOf("=");
  if (eq <= 0) return;
  const rawName = assignment.slice(0, eq);
  const name = rawName.endsWith("+") ? rawName.slice(0, -1) : rawName;
  env[name] = assignment.slice(eq + 1);
}

function stripRedirections(segmentWords: ReadonlyArray<string>): Array<string> {
  const result: Array<string> = [];
  for (let index = 0; index < segmentWords.length; index++) {
    const word = segmentWords[index] ?? "";
    if (REDIRECT_OPERATOR.test(word)) {
      index++;
      continue;
    }
    if (ATTACHED_REDIRECT.test(word)) continue;
    result.push(word);
  }
  return result;
}

function unwrapSegment(
  segmentWords: ReadonlyArray<string>,
  depth: number,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  isSubagent: boolean,
): UnwrappedCommand | undefined {
  const tokens = stripRedirections(segmentWords);
  let index = 0;
  while (index < tokens.length && GUARD_RESERVED_WORDS.has(tokens[index] ?? "")) index++;

  const assignments: Array<string> = [];
  const unsetKeys = new Set<string>();
  while (index < tokens.length && ASSIGNMENT_ANY.test(tokens[index] ?? "")) {
    const entry = tokens[index++] ?? "";
    const blocked = checkAssignment(entry);
    if (blocked !== undefined) {
      return { name: "", words: [], assignments, unsetKeys, usedSudo: false, blocked };
    }
    assignments.push(entry);
  }

  if (index >= tokens.length) {
    return { name: "", words: [], assignments, unsetKeys, usedSudo: false };
  }

  let usedSudo = false;
  while (index < tokens.length) {
    const raw = tokens[index] ?? "";
    const base = commandBaseName(raw).toLowerCase();

    if (base === "sudo" || base === "doas") {
      usedSudo = true;
      index++;
      const valueFlags = base === "sudo" ? SUDO_VALUE_FLAGS : DOAS_VALUE_FLAGS;
      while (index < tokens.length) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        if (arg.startsWith("-")) {
          index += valueFlags.has(arg) ? 2 : 1;
          continue;
        }
        if (ASSIGNMENT_ANY.test(arg)) {
          const blocked = checkAssignment(arg);
          if (blocked !== undefined) {
            return { name: "", words: [], assignments, unsetKeys, usedSudo, blocked };
          }
          assignments.push(arg);
          index++;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === "env") {
      index++;
      while (index < tokens.length) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        if (arg === "-S" || arg === "--split-string") {
          const splitArg = tokens[index + 1];
          if (splitArg !== undefined && depth < MAX_SHELL_DEPTH) {
            const innerBlocked = guardBashCommandInternal(
              splitArg,
              cwd,
              home,
              env,
              isSubagent,
              depth + 1,
            );
            if (innerBlocked !== undefined) {
              return {
                name: "",
                words: [],
                assignments,
                unsetKeys,
                usedSudo,
                blocked: innerBlocked,
              };
            }
          }
          index += 2;
          continue;
        }
        if (arg.startsWith("-")) {
          const eq = arg.indexOf("=");
          const flag = eq > 0 ? arg.slice(0, eq) : arg;
          if (flag === "-u" || flag === "--unset") {
            const name = eq > 0 ? arg.slice(eq + 1) : tokens[index + 1];
            if (name !== undefined) unsetKeys.add(name);
            index += eq > 0 ? 1 : 2;
          } else {
            index += eq < 0 && ENV_VALUE_FLAGS.has(flag) ? 2 : 1;
          }
          continue;
        }
        if (ASSIGNMENT_ANY.test(arg)) {
          const blocked = checkAssignment(arg);
          if (blocked !== undefined) {
            return { name: "", words: [], assignments, unsetKeys, usedSudo, blocked };
          }
          assignments.push(arg);
          index++;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === "command") {
      index++;
      let lookupOnly = false;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index++] ?? "";
        if (arg === "--") break;
        if (arg === "-v" || arg === "-V") lookupOnly = true;
      }
      if (lookupOnly) return undefined;
      continue;
    }

    if (base === "exec") {
      index++;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        index += arg === "-a" ? 2 : 1;
      }
      continue;
    }

    if (base === "nohup" || base === "setsid" || base === "time") {
      index++;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        index += base === "time" && (arg === "-f" || arg === "-o") ? 2 : 1;
      }
      continue;
    }

    if (base === "nice") {
      index++;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        index += arg === "-n" || arg === "--adjustment" ? 2 : 1;
      }
      continue;
    }

    if (base === "timeout") {
      index++;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        const eq = arg.indexOf("=");
        const flag = eq > 0 ? arg.slice(0, eq) : arg;
        index += eq < 0 && TIMEOUT_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      if (index < tokens.length) index++;
      continue;
    }

    if (base === "xargs") {
      index++;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        const eq = arg.indexOf("=");
        const flag = eq > 0 ? arg.slice(0, eq) : arg;
        index += eq < 0 && XARGS_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      const nextWord = tokens[index];
      if (
        nextWord !== undefined &&
        FILE_DELETE_COMMANDS.has(commandBaseName(nextWord).toLowerCase())
      ) {
        return {
          name: "",
          words: [],
          assignments,
          unsetKeys,
          usedSudo,
          blocked: block("Do not run bulk file deletion through xargs."),
        };
      }
      continue;
    }

    if (ASSIGNMENT_ANY.test(raw)) {
      const blocked = checkAssignment(raw);
      if (blocked !== undefined) {
        return { name: "", words: [], assignments, unsetKeys, usedSudo, blocked };
      }
      assignments.push(raw);
      index++;
      continue;
    }

    return {
      name: base,
      words: tokens.slice(index),
      assignments,
      unsetKeys,
      usedSudo,
    };
  }

  return { name: "", words: [], assignments, unsetKeys, usedSudo };
}

function hasHomeExpansion(operand: string): boolean {
  return (
    operand === "~" ||
    operand.startsWith("~/") ||
    /(?:^|[^\\])\$HOME(?![A-Za-z0-9_])/.test(operand) ||
    /(?:^|[^\\])\$\{HOME(?:[}:-]|$)/.test(operand)
  );
}

function guardFileDeletion(
  name: string,
  args: ReadonlyArray<string>,
  usedSudo: boolean,
  directory: string | undefined,
  home: string,
): GuardBlock | undefined {
  if (usedSudo) {
    return block(`Do not run sudo before ${name}.`);
  }
  const normalizedHome = resolve(home);
  let optionsEnded = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      if (name === "rm") {
        if (word.startsWith("--")) {
          if (RM_LONG_FORBIDDEN.test(word)) {
            return block(
              "Do not remove directories recursively or pass --no-preserve-root with rm. Use scratch_remove for temp paths or gio trash -- <path>.",
            );
          }
        } else if (/[rRd]/.test(word.slice(1))) {
          return block(
            "Do not remove directories recursively or with -d on rm. Use scratch_remove for temp paths or gio trash -- <path>.",
          );
        }
      } else if (name === "shred") {
        const eq = word.indexOf("=");
        const flag = eq > 0 ? word.slice(0, eq) : word;
        if (eq < 0 && SHRED_VALUE_FLAGS.has(flag)) {
          index++;
        }
      }
      continue;
    }

    if (hasHomeExpansion(word)) {
      return block(`Do not use ~ or $HOME with ${name}. Write a literal absolute file path.`);
    }
    if (
      word === "/" ||
      word === "/*" ||
      word === "." ||
      word === "./" ||
      word === "./*" ||
      word === ".." ||
      word === "../" ||
      word === "../*" ||
      word === "*"
    ) {
      return block(`Do not target ${word} with ${name}.`);
    }
    if (/^\/+\*?$/.test(word)) {
      return block(`Do not target the filesystem root with ${name}.`);
    }
    if (word.startsWith("/dev/")) {
      const normalizedDev = posix.normalize(word);
      if (!SAFE_DEVICES.has(normalizedDev)) {
        return block(`Do not target device path ${word} with ${name}.`);
      }
    }
    const resolved = resolvePath(word, directory, home);
    if (resolved !== undefined && (resolved === "/" || resolved === normalizedHome)) {
      return block(`Do not target ${word} with ${name}.`);
    }
  }
  return undefined;
}

function guardFind(args: ReadonlyArray<string>): GuardBlock | undefined {
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (word === "-delete") {
      return block("Do not run bulk deletion with find -delete.");
    }
    if (word === "-exec" || word === "-execdir" || word === "-ok" || word === "-okdir") {
      let targetIndex = index + 1;
      while (targetIndex < args.length) {
        const candidate = args[targetIndex] ?? "";
        const base = commandBaseName(candidate).toLowerCase();
        if (base === "sudo" || base === "doas" || base === "env") {
          targetIndex++;
          continue;
        }
        if (ASSIGNMENT_ANY.test(candidate)) {
          targetIndex++;
          continue;
        }
        if (FILE_DELETE_COMMANDS.has(base)) {
          return block(`Do not run bulk deletion with find ${word} ${base}.`);
        }
        break;
      }
    }
  }
  return undefined;
}

function isDefaultBranchRef(ref: string): boolean {
  const cleaned = ref.trim();
  return (
    cleaned === "main" ||
    cleaned === "master" ||
    cleaned === "refs/heads/main" ||
    cleaned === "refs/heads/master"
  );
}

function refspecDestination(refspec: string): string {
  const body = refspec.startsWith("+") ? refspec.slice(1) : refspec;
  const colon = body.indexOf(":");
  return colon >= 0 ? body.slice(colon + 1) : body;
}

function isValidWorktreePath(rawPath: string): boolean {
  if (rawPath === "" || rawPath.startsWith("~") || rawPath.includes("$") || rawPath.includes("`")) {
    return false;
  }
  if (!rawPath.startsWith("/") && !isAbsolute(rawPath)) {
    return false;
  }
  const normalized = rawPath.startsWith("/") ? posix.normalize(rawPath) : resolve(rawPath);
  const segments = normalized.split(/[\\/]+/).filter((part) => part !== "");
  const markerIndex = segments.indexOf("agent-worktrees");
  return markerIndex >= 1 && segments.length - markerIndex - 1 >= 2;
}

function guardGitWorktreeAdd(args: ReadonlyArray<string>): GuardBlock | undefined {
  let optionsEnded = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq < 0 && Object.hasOwn(WORKTREE_VALUE_OPTIONS, flag)) {
        index++;
      }
      continue;
    }
    if (!isValidWorktreePath(word)) {
      return block(
        "Create git worktrees only at a literal absolute path <data>/agent-worktrees/<repo>/<name> without ~ or shell variables.",
      );
    }
    return undefined;
  }
  return undefined;
}

function guardGitConfig(args: ReadonlyArray<string>): GuardBlock | undefined {
  const hasHooksPath = args.some((arg) => arg.toLowerCase() === "core.hookspath");
  if (!hasHooksPath) return undefined;

  const firstNonFlag = args.find((arg) => !arg.startsWith("-"));
  if (firstNonFlag === "get" || firstNonFlag === "list") return undefined;

  let hasMutatingFlag = false;
  let hasReadFlag = false;
  const positionals: Array<string> = [];
  let optionsEnded = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      if (
        word === "--unset" ||
        word === "--unset-all" ||
        word === "--replace-all" ||
        word === "--add" ||
        word === "--remove-section" ||
        word === "--rename-section" ||
        word === "--edit" ||
        word === "-e"
      ) {
        hasMutatingFlag = true;
      } else if (
        word === "--get" ||
        word === "--get-all" ||
        word === "--get-regexp" ||
        word === "--get-urlmatch" ||
        word === "--list" ||
        word === "-l"
      ) {
        hasReadFlag = true;
      } else if (word === "-f" || word === "--file" || word === "--blob") {
        index++;
      }
      continue;
    }
    positionals.push(word);
  }

  if (firstNonFlag === "set" || firstNonFlag === "unset") {
    return block("Do not modify core.hooksPath to skip repository hooks.");
  }
  if (hasMutatingFlag) {
    return block("Do not modify or unset core.hooksPath to skip repository hooks.");
  }
  if (hasReadFlag && positionals.length <= 1) return undefined;
  if (positionals.length <= 1) return undefined;
  return block("Do not set core.hooksPath to skip repository hooks.");
}

function guardGitPush(args: ReadonlyArray<string>): GuardBlock | undefined {
  let hasBareForce = false;
  let hasForceWithLease = false;
  let hasForceIfIncludes = false;
  let hasMirror = false;
  let hasPrune = false;
  let hasDeleteFlag = false;
  let leaseTargetsDefault = false;
  const positionals: Array<string> = [];
  let optionsEnded = false;

  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq < 0 && GIT_PUSH_VALUE_FLAGS.has(flag)) {
        index++;
        continue;
      }
      if (word.startsWith("--")) {
        if (flag === "--force-with-lease" || flag.startsWith("--force-w")) {
          hasForceWithLease = true;
          if (eq > 0) {
            const leaseSpec = word.slice(eq + 1);
            const colon = leaseSpec.indexOf(":");
            const leaseRef = colon >= 0 ? leaseSpec.slice(0, colon) : leaseSpec;
            if (isDefaultBranchRef(leaseRef)) leaseTargetsDefault = true;
          }
        } else if (flag === "--force-if-includes" || flag.startsWith("--force-i")) {
          hasForceIfIncludes = true;
        } else if (/^--fo(?:r(?:c(?:e)?)?)?$/.test(flag)) {
          hasBareForce = true;
        } else if (/^--m(?:i(?:r(?:r(?:o(?:r)?)?)?)?)?$/.test(flag)) {
          hasMirror = true;
        } else if (/^--pru(?:n(?:e)?)?$/.test(flag)) {
          hasPrune = true;
        } else if (flag === "--delete") {
          hasDeleteFlag = true;
        }
      } else {
        const letters = word.slice(1);
        if (letters.includes("f")) hasBareForce = true;
        if (letters.includes("d")) hasDeleteFlag = true;
      }
      continue;
    }
    positionals.push(word);
  }

  let hasPlusRefspec = false;
  let targetsDefault = leaseTargetsDefault;
  let deletesDefault = false;
  for (const pos of positionals) {
    if (pos.startsWith("+")) hasPlusRefspec = true;
    const dest = refspecDestination(pos);
    if (isDefaultBranchRef(dest)) {
      targetsDefault = true;
      if (hasDeleteFlag || pos.startsWith(":")) deletesDefault = true;
    }
  }

  if (hasMirror) {
    return block("Do not use git push --mirror.");
  }
  if (deletesDefault) {
    return block("Do not delete main or master on the remote.");
  }
  if (
    targetsDefault &&
    (hasBareForce || hasForceWithLease || hasForceIfIncludes || hasPrune || hasPlusRefspec)
  ) {
    return block("Do not force-push, prune, or rewrite main or master.");
  }
  if (hasPrune && positionals.length <= 1) {
    return block("Do not run git push --prune without an explicit non-default refspec.");
  }
  if (hasBareForce && !hasForceWithLease) {
    return block(
      "Do not use bare --force or -f with git push. Use --force-with-lease on a non-default branch.",
    );
  }
  if (hasPlusRefspec && !hasForceWithLease) {
    return block(
      "Do not use a + refspec force push without --force-with-lease on a non-default branch.",
    );
  }
  return undefined;
}

function guardGitCommitOrAm(
  subcommand: string,
  args: ReadonlyArray<string>,
): GuardBlock | undefined {
  const valueShort = subcommand === "commit" ? "mFCct" : "pC";
  let optionsEnded = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (optionsEnded || !word.startsWith("-") || word === "-") continue;
    if (word.startsWith("--")) {
      if (
        subcommand === "commit" &&
        (word === "--message" ||
          word === "--file" ||
          word === "--reuse-message" ||
          word === "--reedit-message" ||
          word === "--template")
      ) {
        index++;
      }
      continue;
    }
    for (let pos = 1; pos < word.length; pos++) {
      const letter = word[pos] ?? "";
      if (letter === "n") {
        return block(`Do not pass -n to git ${subcommand} to skip repository hooks.`);
      }
      if (valueShort.includes(letter)) {
        if (pos === word.length - 1) index++;
        break;
      }
    }
  }
  return undefined;
}

function guardGitBranch(args: ReadonlyArray<string>): GuardBlock | undefined {
  let hasUpperD = false;
  let hasDelete = false;
  let hasForce = false;
  const targets: Array<string> = [];
  let optionsEnded = false;

  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq < 0 && GIT_BRANCH_VALUE_FLAGS.has(flag)) {
        index++;
        continue;
      }
      if (word.startsWith("--")) {
        if (flag === "--delete") hasDelete = true;
        else if (flag === "--force") hasForce = true;
      } else {
        const letters = word.slice(1);
        if (letters.includes("D")) hasUpperD = true;
        if (letters.includes("d")) hasDelete = true;
        if (letters.includes("f")) hasForce = true;
      }
      continue;
    }
    targets.push(word);
  }

  if ((hasUpperD || (hasDelete && hasForce)) && targets.some(isDefaultBranchRef)) {
    return block("Do not force-delete main or master.");
  }
  return undefined;
}

function guardGitClean(args: ReadonlyArray<string>): GuardBlock | undefined {
  for (const word of args) {
    if (word === "--") break;
    if (!word.startsWith("-") || word === "-") continue;
    if (word.startsWith("--")) {
      if (/^--d(?:r(?:y(?:-r(?:u(?:n)?)?)?)?)?$/.test(word)) return undefined;
    } else if (word.slice(1).includes("n")) {
      return undefined;
    }
  }
  return block("Do not run git clean without -n or --dry-run.");
}

function guardGitReset(args: ReadonlyArray<string>): GuardBlock | undefined {
  for (const word of args) {
    if (word === "--") break;
    if (/^--ha(?:r(?:d)?)?$/.test(word)) {
      return block("Do not run git reset --hard.");
    }
  }
  return undefined;
}

function guardGitCheckout(args: ReadonlyArray<string>): GuardBlock | undefined {
  let optionsEnded = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq < 0 && GIT_CHECKOUT_VALUE_FLAGS.has(flag)) index++;
      continue;
    }
    if (BULK_GIT_PATHSPECS.has(word)) {
      return block("Do not discard worktree changes in bulk with git checkout.");
    }
  }
  return undefined;
}

function guardGitRestore(args: ReadonlyArray<string>): GuardBlock | undefined {
  let hasStaged = false;
  let hasWorktree = false;
  const pathspecs: Array<string> = [];
  let optionsEnded = false;

  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq < 0 && GIT_RESTORE_VALUE_FLAGS.has(flag)) {
        index++;
        continue;
      }
      if (word.startsWith("--")) {
        if (flag.startsWith("--st")) hasStaged = true;
        else if (flag.startsWith("--w")) hasWorktree = true;
      } else {
        const letters = word.slice(1);
        if (letters.includes("S")) hasStaged = true;
        if (letters.includes("W")) hasWorktree = true;
      }
      continue;
    }
    pathspecs.push(word);
  }

  const touchesWorktree = hasWorktree || !hasStaged;
  if (touchesWorktree && pathspecs.some((spec) => BULK_GIT_PATHSPECS.has(spec))) {
    return block("Do not discard worktree changes in bulk with git restore.");
  }
  return undefined;
}

function guardGitStash(args: ReadonlyArray<string>): GuardBlock | undefined {
  const action = args.find((word) => !word.startsWith("-"));
  if (action === "drop" || action === "clear") {
    return block(`Do not run git stash ${action}.`);
  }
  return undefined;
}

function guardGitRm(args: ReadonlyArray<string>): GuardBlock | undefined {
  for (const word of args) {
    if (word === "--") break;
    if (!word.startsWith("-") || word === "-") continue;
    if (word.startsWith("--")) {
      if (word === "--recursive") {
        return block("Do not run git rm --recursive. Use git rm -- '<dir>/*' instead.");
      }
    } else if (/[rR]/.test(word.slice(1))) {
      return block("Do not run git rm -r. Use git rm -- '<dir>/*' instead.");
    }
  }
  return undefined;
}

function guardGit(words: ReadonlyArray<string>): GuardBlock | undefined {
  let index = 1;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (!word.startsWith("-") || word === "-") break;
    if (word === "-c") {
      const value = words[index + 1] ?? "";
      if (/^core\.hookspath(?:=|$)/i.test(value)) {
        return block("Do not set core.hooksPath to skip repository hooks.");
      }
      index += 2;
      continue;
    }
    if (word.startsWith("-c") && word.length > 2) {
      if (/^core\.hookspath(?:=|$)/i.test(word.slice(2))) {
        return block("Do not set core.hooksPath to skip repository hooks.");
      }
      index++;
      continue;
    }
    if (word === "--config-env") {
      const value = words[index + 1] ?? "";
      if (/^core\.hookspath(?:=|$)/i.test(value)) {
        return block("Do not set core.hooksPath to skip repository hooks.");
      }
      index += 2;
      continue;
    }
    if (word.startsWith("--config-env=")) {
      if (/^core\.hookspath(?:=|$)/i.test(word.slice("--config-env=".length))) {
        return block("Do not set core.hooksPath to skip repository hooks.");
      }
      index++;
      continue;
    }
    const eq = word.indexOf("=");
    const flag = eq > 0 ? word.slice(0, eq) : word;
    index += eq < 0 && GIT_GLOBAL_VALUE_FLAGS.has(flag) ? 2 : 1;
  }

  const subcommand = words[index];
  if (subcommand === undefined) return undefined;
  const args = words.slice(index + 1);

  for (const word of args) {
    if (word === "--") break;
    if (
      subcommand === "am"
        ? /^--no-v(?:e(?:r(?:i(?:f(?:y)?)?)?)?)?$/.test(word)
        : /^--no-veri(?:f(?:y)?)?$/.test(word)
    ) {
      return block("Do not pass --no-verify to skip repository hooks.");
    }
  }

  if (subcommand === "worktree" && args[0] === "add") {
    return guardGitWorktreeAdd(args.slice(1));
  }
  if (subcommand === "config") return guardGitConfig(args);
  if (subcommand === "push") return guardGitPush(args);
  if (subcommand === "commit" || subcommand === "am") return guardGitCommitOrAm(subcommand, args);
  if (subcommand === "branch") return guardGitBranch(args);
  if (subcommand === "clean") return guardGitClean(args);
  if (subcommand === "reset") return guardGitReset(args);
  if (subcommand === "checkout") return guardGitCheckout(args);
  if (subcommand === "restore") return guardGitRestore(args);
  if (subcommand === "stash") return guardGitStash(args);
  if (subcommand === "rm") return guardGitRm(args);
  return undefined;
}

function composeSubcommand(args: ReadonlyArray<string>): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!word.startsWith("-")) return word;
    const eq = word.indexOf("=");
    const option = eq > 0 ? word.slice(0, eq) : word;
    if (eq < 0 && Object.hasOwn(COMPOSE_VALUE_OPTIONS, option)) index++;
  }
  return undefined;
}

function guardContainerRuntime(
  name: string,
  words: ReadonlyArray<string>,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
  isSubagent: boolean,
): GuardBlock | undefined {
  const isPodman = name === "podman" || name === "podman-compose";
  const isComposeAlias = name === "docker-compose" || name === "podman-compose";
  const valueFlags = isPodman ? PODMAN_GLOBAL_VALUE_FLAGS : DOCKER_GLOBAL_VALUE_FLAGS;

  let host = isPodman
    ? (effectiveEnv["CONTAINER_HOST"] ?? effectiveEnv["DOCKER_HOST"])
    : effectiveEnv["DOCKER_HOST"];
  let context = isPodman
    ? (effectiveEnv["CONTAINER_CONNECTION"] ?? effectiveEnv["DOCKER_CONTEXT"])
    : effectiveEnv["DOCKER_CONTEXT"];
  let podmanRemoteFlag = false;

  let index = 1;
  if (!isComposeAlias) {
    while (index < words.length && (words[index] ?? "").startsWith("-")) {
      const word = words[index] ?? "";
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (isPodman && (flag === "--remote" || flag === "-r")) {
        podmanRemoteFlag = true;
        index++;
        continue;
      }
      if (valueFlags.has(flag)) {
        const value = eq > 0 ? word.slice(eq + 1) : words[index + 1];
        index += eq > 0 ? 1 : 2;
        if (value === undefined) break;
        if (flag === "-H" || flag === "--host" || flag === "--url") host = value;
        else if (flag === "-c" || flag === "--context" || flag === "--connection") context = value;
        continue;
      }
      index++;
    }
  }

  const args = isComposeAlias ? ["compose", ...words.slice(1)] : words.slice(index);
  const sub0 = args[0];
  const sub1 = args[1];
  if (sub0 === undefined) return undefined;

  const isGlobalPrune =
    ((sub0 === "system" ||
      sub0 === "volume" ||
      sub0 === "network" ||
      sub0 === "builder" ||
      sub0 === "buildx") &&
      sub1 === "prune") ||
    (sub0 === "image" &&
      sub1 === "prune" &&
      args.slice(2).some((arg) => arg === "--all" || /^-[A-Za-z]*a[A-Za-z]*$/.test(arg)));

  if (isGlobalPrune) {
    return block(`Do not run global ${name} prune commands.`);
  }

  const isRemoteHost = host !== undefined && host !== "" && !isLocalHost(host);
  const isRemoteContext =
    context !== undefined &&
    context !== "" &&
    !LOCAL_DOCKER_CONTEXTS.has(context.toLowerCase()) &&
    !isNonProductionValue(context);
  const isPodmanRemoteProduction =
    isPodman && podmanRemoteFlag && (context === undefined || !isNonProductionValue(context));

  if (!isRemoteHost && !isRemoteContext && !isPodmanRemoteProduction) {
    return undefined;
  }

  const isDestructive =
    sub0 === "rm" ||
    sub0 === "rmi" ||
    sub0 === "stop" ||
    sub0 === "kill" ||
    ((sub0 === "image" ||
      sub0 === "volume" ||
      sub0 === "network" ||
      sub0 === "container" ||
      sub0 === "buildx" ||
      sub0 === "system" ||
      sub0 === "builder") &&
      (sub1 === "rm" ||
        sub1 === "remove" ||
        sub1 === "prune" ||
        sub1 === "stop" ||
        sub1 === "kill")) ||
    (sub0 === "compose" &&
      ["down", "rm", "stop", "kill"].includes(composeSubcommand(args.slice(1)) ?? ""));

  if (isDestructive) {
    return block(
      isSubagent
        ? `In a subagent, do not run destructive ${name} commands on a remote production target. Report them in your final answer.`
        : `Do not run destructive ${name} commands on a remote production target without asking first.`,
    );
  }
  return undefined;
}

function hasExplicitNonProdTarget(
  name: string,
  args: ReadonlyArray<string>,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
): boolean {
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (word === "--") break;
    if (word.startsWith("-")) {
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (REMOTE_TARGET_FLAGS.has(flag)) {
        const value = eq > 0 ? word.slice(eq + 1) : args[index + 1];
        if (value !== undefined && isNonProductionValue(value)) return true;
        if (eq < 0) index++;
      } else if (flag === "-var" || flag === "--var") {
        const value = eq > 0 ? word.slice(eq + 1) : args[index + 1];
        if (value !== undefined && isNonProductionValue(value)) return true;
        if (eq < 0) index++;
      }
      continue;
    }
    if (name === "rclone" && /^[A-Za-z0-9_.-]{2,}:/.test(word)) {
      const remoteName = word.slice(0, word.indexOf(":"));
      if (
        isNonProductionValue(remoteName) ||
        isNonProductionValue(word.slice(word.indexOf(":") + 1))
      ) {
        return true;
      }
    }
    if (
      (name === "aws" || name === "gsutil" || name === "s3cmd") &&
      /^(?:s3|gs):\/\//i.test(word)
    ) {
      if (isNonProductionValue(word)) return true;
    }
  }

  if (
    (name === "supabase" || name === "neonctl" || name === "neon" || name === "pscale") &&
    args.some((arg) => !arg.startsWith("-") && isNonProductionValue(arg))
  ) {
    return true;
  }

  if (name === "terraform") {
    const tfWorkspace = effectiveEnv["TF_WORKSPACE"];
    if (tfWorkspace !== undefined && isNonProductionValue(tfWorkspace)) return true;
  }
  return false;
}

function guardDatabaseClient(
  name: string,
  args: ReadonlyArray<string>,
  isSubagent: boolean,
): GuardBlock | undefined {
  let destructive = name === "dropdb";
  let remoteHost: string | undefined;
  let hasExplicitNonProd = false;

  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (word === "-h" || word === "--host") {
      const host = args[index + 1];
      if (host !== undefined) {
        if (!isLocalHost(host)) remoteHost = host;
        if (isNonProductionValue(host)) hasExplicitNonProd = true;
      }
      index++;
      continue;
    }
    if (word.startsWith("--host=")) {
      const host = word.slice("--host=".length);
      if (!isLocalHost(host)) remoteHost = host;
      if (isNonProductionValue(host)) hasExplicitNonProd = true;
      continue;
    }
    const urlMatch = URL_WITH_HOST.exec(word);
    if (urlMatch !== null) {
      const host = urlMatch[1] ?? "";
      if (!isLocalHost(host)) remoteHost = host;
      if (isNonProductionValue(word)) hasExplicitNonProd = true;
    }
    if ((name === "psql" || name === "mysql") && SQL_DESTRUCTIVE.test(word)) {
      destructive = true;
    } else if (name === "mongosh" && MONGO_DESTRUCTIVE.test(word)) {
      destructive = true;
    } else if (name === "redis-cli" && REDIS_DESTRUCTIVE.test(word)) {
      destructive = true;
    }
  }

  if (!destructive || remoteHost === undefined || hasExplicitNonProd) return undefined;
  return block(
    isSubagent
      ? `In a subagent, do not run destructive ${name} operations against remote production host ${remoteHost}. Report them in your final answer.`
      : `Do not run destructive ${name} operations against remote production host ${remoteHost} without asking first.`,
  );
}

function guardGh(args: ReadonlyArray<string>, isSubagent: boolean): GuardBlock | undefined {
  const sub0 = args[0];
  const sub1 = args[1];
  if (sub0 === undefined) return undefined;
  if ((sub0 === "run" || sub0 === "cache") && sub1 === "delete") return undefined;

  if (sub0 === "api") {
    let optionsEnded = false;
    for (let index = 1; index < args.length; index++) {
      const word = args[index] ?? "";
      if (!optionsEnded && word === "--") {
        optionsEnded = true;
        continue;
      }
      if (optionsEnded) break;
      if (word === "-X" || word === "--method") {
        if ((args[index + 1] ?? "").toUpperCase() === "DELETE") {
          return block(
            isSubagent
              ? "In a subagent, do not run gh api -X DELETE. Report it in your final answer."
              : "Do not run gh api -X DELETE without asking first.",
          );
        }
        index++;
      } else if (word.startsWith("-X") && word.slice(2).toUpperCase() === "DELETE") {
        return block(
          isSubagent
            ? "In a subagent, do not run gh api -X DELETE. Report it in your final answer."
            : "Do not run gh api -X DELETE without asking first.",
        );
      } else if (
        word.startsWith("--method=") &&
        word.slice("--method=".length).toUpperCase() === "DELETE"
      ) {
        return block(
          isSubagent
            ? "In a subagent, do not run gh api --method=DELETE. Report it in your final answer."
            : "Do not run gh api --method=DELETE without asking first.",
        );
      }
    }
    return undefined;
  }

  if ((sub0 === "repo" || sub0 === "release") && (sub1 === "delete" || args[2] === "delete")) {
    return block(
      isSubagent
        ? `In a subagent, do not run gh ${sub0} delete. Report it in your final answer.`
        : `Do not run gh ${sub0} delete without asking first.`,
    );
  }

  const hasDelete = args.slice(1, 4).some((word) => word === "delete" || word.endsWith("-delete"));
  if (hasDelete && !hasExplicitNonProdTarget("gh", args, {})) {
    return block(
      isSubagent
        ? `In a subagent, do not run destructive gh ${sub0} delete. Report it in your final answer.`
        : `Do not run destructive gh ${sub0} delete without asking first.`,
    );
  }
  return undefined;
}

function guardRemoteProvider(
  name: string,
  args: ReadonlyArray<string>,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
  isSubagent: boolean,
): GuardBlock | undefined {
  if (name === "rclone" && args[0] === "sync") {
    const positionals = args.slice(1).filter((word) => !word.startsWith("-"));
    const destination = positionals[1];
    if (destination !== undefined && /^[A-Za-z0-9_.-]{2,}:/.test(destination)) {
      if (hasExplicitNonProdTarget(name, args, effectiveEnv)) return undefined;
      return block(
        isSubagent
          ? "In a subagent, do not run rclone sync to a production remote. Report it in your final answer."
          : "Do not run rclone sync to a production remote without asking first.",
      );
    }
    return undefined;
  }

  let hasDestructive = false;
  for (const word of args) {
    if (word === "--") break;
    if (name === "kubectl" && word === "--prune") {
      hasDestructive = true;
      break;
    }
    if (word.startsWith("-")) continue;
    const lowered = word.toLowerCase();
    if (REMOTE_DESTRUCTIVE_VERBS.has(lowered)) {
      hasDestructive = true;
      break;
    }
    const subParts = lowered.split(/[-:]/);
    if (
      subParts.length > 1 &&
      subParts.some((part) => part === "delete" || part === "destroy" || part === "terminate")
    ) {
      hasDestructive = true;
      break;
    }
  }

  if (!hasDestructive) return undefined;
  if (hasExplicitNonProdTarget(name, args, effectiveEnv)) return undefined;
  return block(
    isSubagent
      ? `In a subagent, do not run destructive ${name} commands against a production target. Report them in your final answer.`
      : `Do not run destructive ${name} commands against a production target without asking first. Pass an explicit non-production target or ask the user.`,
  );
}

function guardSsh(args: ReadonlyArray<string>, isSubagent: boolean): GuardBlock | undefined {
  let index = 0;
  while (index < args.length) {
    const word = args[index] ?? "";
    if (word === "--") {
      index++;
      break;
    }
    if (!word.startsWith("-") || word === "-") break;
    let tookNext = false;
    for (let pos = 1; pos < word.length; pos++) {
      const letter = word[pos] ?? "";
      if (SSH_VALUE_OPTIONS.includes(letter)) {
        if (pos === word.length - 1) tookNext = true;
        break;
      }
    }
    index += tookNext ? 2 : 1;
  }

  const host = args[index];
  const remoteCommand = args.slice(index + 1).join(" ");
  if (host === undefined || remoteCommand === "") return undefined;
  const hostName = host.includes("@") ? host.slice(host.indexOf("@") + 1) : host;
  if (isLocalHost(hostName) || isNonProductionValue(hostName)) return undefined;
  if (REMOTE_SSH_DESTRUCTIVE.test(remoteCommand)) {
    return block(
      isSubagent
        ? "In a subagent, do not run destructive commands over ssh against a production host. Report them in your final answer."
        : "Do not run destructive commands over ssh against a production host without asking first.",
    );
  }
  return undefined;
}

function guardRsync(args: ReadonlyArray<string>, isSubagent: boolean): GuardBlock | undefined {
  let hasDelete = false;
  const positionals: Array<string> = [];
  let optionsEnded = false;
  for (const word of args) {
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-")) {
      if (word === "--del" || word === "--delete" || word.startsWith("--delete-")) {
        hasDelete = true;
      }
      continue;
    }
    positionals.push(word);
  }
  if (!hasDelete || positionals.length < 2) return undefined;
  const destination = positionals.at(-1) ?? "";
  const match = /^(?:[^/@]+@)?([A-Za-z0-9._-]+)::?/.exec(destination);
  if (match === null) return undefined;
  const host = match[1] ?? "";
  if (isLocalHost(host) || isNonProductionValue(host)) return undefined;
  return block(
    isSubagent
      ? "In a subagent, do not run rsync --delete to a production host. Report it in your final answer."
      : "Do not run rsync --delete to a production host without asking first.",
  );
}

function guardBashSegmentsInternal(
  segments: ReadonlyArray<ScopedSegment>,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  isSubagent: boolean,
  depth: number,
): GuardBlock | undefined {
  const states = new Map<string, GuardScopeState>([
    [ROOT_SCOPE, { directory: cwd, env: { ...env } }],
  ]);

  const stateOf = (scope: string): GuardScopeState => {
    const existing = states.get(scope);
    if (existing !== undefined) return existing;
    const parent = stateOf(scope.slice(0, scope.lastIndexOf("/")));
    const copy: GuardScopeState = { directory: parent.directory, env: { ...parent.env } };
    states.set(scope, copy);
    return copy;
  };

  for (const segment of segments) {
    const state = stateOf(segment.scope);
    const unwrapped = unwrapSegment(
      segment.words,
      depth,
      state.directory ?? cwd,
      home,
      state.env,
      isSubagent,
    );
    if (unwrapped === undefined) continue;
    if (unwrapped.blocked !== undefined) return unwrapped.blocked;

    const { name, words, assignments, unsetKeys, usedSudo } = unwrapped;
    if (name === "") {
      for (const assignment of assignments) applyAssignment(state.env, assignment);
      continue;
    }

    const args = words.slice(1);
    if (name === "cd" || name === "pushd") {
      state.directory = changeDirectory(args, state.directory, home);
      continue;
    }
    if (name === "export" || name === "declare" || name === "typeset" || name === "readonly") {
      for (const arg of args) {
        if (arg.startsWith("-") || arg.startsWith("+")) continue;
        if (ASSIGNMENT_ANY.test(arg)) {
          const blocked = checkAssignment(arg);
          if (blocked !== undefined) return blocked;
          applyAssignment(state.env, arg);
        }
      }
      continue;
    }
    if (name === "unset") {
      for (const arg of args) {
        if (!arg.startsWith("-")) delete state.env[arg];
      }
      continue;
    }

    const effectiveEnv: Record<string, string | undefined> = { ...state.env };
    for (const key of unsetKeys) delete effectiveEnv[key];
    for (const assignment of assignments) applyAssignment(effectiveEnv, assignment);

    if (SHELL_INTERPRETERS.has(name) && depth < MAX_SHELL_DEPTH) {
      for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? "";
        if (arg === "--") break;
        if (!arg.startsWith("-")) break;
        if (
          arg === "-c" ||
          (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("c"))
        ) {
          const script = args[index + 1];
          if (script !== undefined) {
            const innerBlocked = guardBashCommandInternal(
              script,
              state.directory ?? cwd,
              home,
              effectiveEnv,
              isSubagent,
              depth + 1,
            );
            if (innerBlocked !== undefined) return innerBlocked;
          }
          break;
        }
      }
    }

    if (FILE_DELETE_COMMANDS.has(name)) {
      const blocked = guardFileDeletion(name, args, usedSudo, state.directory, home);
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "find") {
      const blocked = guardFind(args);
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "git") {
      const blocked = guardGit(words);
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (
      name === "docker" ||
      name === "docker-compose" ||
      name === "podman" ||
      name === "podman-compose"
    ) {
      const blocked = guardContainerRuntime(name, words, effectiveEnv, isSubagent);
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "sqlite3") continue;

    if (
      name === "psql" ||
      name === "mysql" ||
      name === "mongosh" ||
      name === "redis-cli" ||
      name === "dropdb"
    ) {
      const blocked = guardDatabaseClient(name, args, isSubagent);
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "gh") {
      const blocked = guardGh(args, isSubagent);
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (REMOTE_PROVIDER_CLIS.has(name)) {
      const blocked = guardRemoteProvider(name, args, effectiveEnv, isSubagent);
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "ssh") {
      const blocked = guardSsh(args, isSubagent);
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "rsync") {
      const blocked = guardRsync(args, isSubagent);
      if (blocked !== undefined) return blocked;
    }
  }
  return undefined;
}

function guardBashCommandInternal(
  command: string,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  isSubagent: boolean,
  depth: number,
): GuardBlock | undefined {
  return guardBashSegmentsInternal(
    scopedSegments(command, ROOT_SCOPE),
    cwd,
    home,
    env,
    isSubagent,
    depth,
  );
}

export function guardBashSegments(
  segments: ReadonlyArray<ScopedSegment>,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  isSubagent = false,
): GuardBlock | undefined {
  return guardBashSegmentsInternal(segments, cwd, home, env, isSubagent, 0);
}

export function guardBashCommand(
  command: string,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  isSubagent = false,
): GuardBlock | undefined {
  return guardBashCommandInternal(command, cwd, home, env, isSubagent, 0);
}

function unescapeStringLiteral(raw: string): string {
  let out = "";
  for (let index = 0; index < raw.length; index++) {
    const ch = raw[index] ?? "";
    if (ch !== "\\" || index + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++index] ?? "";
    if (next === "n") out += "\n";
    else if (next === "t") out += "\t";
    else if (next === "r") out += "\r";
    else out += next;
  }
  return out;
}

function extractBalancedCallArgs(code: string, openParenIndex: number): string {
  let depth = 0;
  let quoteChar: string | undefined;
  for (let index = openParenIndex; index < code.length; index++) {
    const ch = code[index] ?? "";
    if (quoteChar !== undefined) {
      if (ch === "\\") index++;
      else if (ch === quoteChar) quoteChar = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quoteChar = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return code.slice(openParenIndex + 1, index);
    }
  }
  return code.slice(openParenIndex + 1);
}

function extractEvalShellCommands(code: string): Array<string> {
  const commands: Array<string> = [];
  const callRegex = /(?<![A-Za-z0-9_.$])sh(?:\s*\(\s*(?:[rRfF]{0,2})("""|'''|"|'|`)|\s*`)/g;
  let match: RegExpExecArray | null;
  while ((match = callRegex.exec(code)) !== null) {
    const opener = match[1] ?? "`";
    const start = match.index + match[0].length;
    if (opener === '"""' || opener === "'''") {
      const end = code.indexOf(opener, start);
      const raw = end >= 0 ? code.slice(start, end) : code.slice(start);
      commands.push(unescapeStringLiteral(raw));
      callRegex.lastIndex = end >= 0 ? end + 3 : code.length;
    } else {
      let index = start;
      while (index < code.length) {
        const ch = code[index] ?? "";
        if (ch === "\\") {
          index += 2;
          continue;
        }
        if (ch === opener) break;
        index++;
      }
      const raw = code.slice(start, index);
      commands.push(unescapeStringLiteral(raw));
      callRegex.lastIndex = Math.min(index + 1, code.length);
    }
  }
  return commands;
}

const EVAL_HOME_OR_ROOT_ARG =
  /(?:["'`]\s*(?:~(?:\/[^"'`]*)?|\/)\s*["'`]|\$HOME(?![A-Za-z0-9_])|\$\{HOME[}:-])/;

export function guardEvalCode(
  code: string,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  isSubagent = false,
): GuardBlock | undefined {
  for (const shellCmd of extractEvalShellCommands(code)) {
    const blocked = guardBashCommand(shellCmd, cwd, home, env, isSubagent);
    if (blocked !== undefined) return blocked;
  }

  if (/(?<![A-Za-z0-9_.$])shutil\.rmtree(?![A-Za-z0-9_$])/.test(code)) {
    return block("Do not delete directories recursively with shutil.rmtree.");
  }
  if (/(?<![A-Za-z0-9_.$])os\.removedirs\s*\(/.test(code)) {
    return block("Do not delete directories recursively with os.removedirs.");
  }
  if (/(?<![A-Za-z0-9_.$])rimraf(?:Sync)?\s*\(/.test(code)) {
    return block("Do not delete directories recursively with rimraf.");
  }

  const fsRmRegex = /(?<![A-Za-z0-9_$])(?:fs(?:\.promises)?\.)?(?:rm|rmdir)(?:Sync)?\s*\(/g;
  let fsMatch: RegExpExecArray | null;
  while ((fsMatch = fsRmRegex.exec(code)) !== null) {
    const openParen = fsMatch.index + fsMatch[0].length - 1;
    const argsText = extractBalancedCallArgs(code, openParen);
    if (/\brecursive\s*:\s*true\b/.test(argsText)) {
      return block("Do not delete directories recursively with recursive: true.");
    }
    if (EVAL_HOME_OR_ROOT_ARG.test(argsText)) {
      return block("Do not target ~, $HOME, or / in file deletion calls.");
    }
  }

  const singleDeleteRegex =
    /(?:(?<![A-Za-z0-9_.$])(?:os\.(?:remove|unlink|rmdir)|fs(?:\.promises)?\.unlink(?:Sync)?|unlinkSync)|\.unlink|Bun\.file\([^)]*\)\.delete)\s*\(/g;
  let delMatch: RegExpExecArray | null;
  while ((delMatch = singleDeleteRegex.exec(code)) !== null) {
    const fullCall = delMatch[0];
    const openParen = delMatch.index + fullCall.length - 1;
    const argsText = extractBalancedCallArgs(code, openParen);
    if (EVAL_HOME_OR_ROOT_ARG.test(fullCall) || EVAL_HOME_OR_ROOT_ARG.test(argsText)) {
      return block("Do not target ~, $HOME, or / in file deletion calls.");
    }
  }

  return undefined;
}
