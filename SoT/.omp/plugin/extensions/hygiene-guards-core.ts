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
  ShellNestingLimitError,
  WORKTREE_VALUE_OPTIONS,
} from "./hygiene-shell-core.ts";

export interface GuardBlock {
  readonly block: true;
  readonly reason: string;
  readonly tier: "hard" | "ask";
}

interface GuardScopeState {
  directory: string | undefined;
  env: Record<string, string | undefined>;
  scriptVars: Record<string, string | undefined>;
}

interface UnwrappedCommand {
  readonly name: string;
  readonly words: ReadonlyArray<string>;
  readonly assignments: ReadonlyArray<string>;
  readonly unsetKeys: ReadonlySet<string>;
  readonly clearEnv: boolean;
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
const HAS_UNRESOLVED_SHELL = /[$`]/;
const SHELL_INTERPRETERS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const FILE_DELETE_COMMANDS: ReadonlySet<string> = new Set(["rm", "unlink", "shred"]);
const SAFE_DEVICES: ReadonlySet<string> = new Set([
  "/dev/null",
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
]);
const PROTECTED_SYSTEM_GLOB_DIRS: ReadonlySet<string> = new Set([
  "/",
  "/home",
  "/Users",
  "/root",
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/var",
  "/opt",
  "/boot",
  "/sys",
  "/proc",
  "/dev",
]);
const PROTECTED_SYSTEM_TREE_ROOTS: ReadonlyArray<string> = [
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/boot",
  "/sys",
  "/proc",
  "/dev",
  "/root",
  "/var",
];
const RM_LONG_FORBIDDEN =
  /^--(?:r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?|d(?:i(?:r)?)?|n(?:o(?:-(?:p(?:r(?:e(?:s(?:e(?:r(?:v(?:e(?:-(?:r(?:o(?:o(?:t)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)$/;
const SHRED_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-n",
  "--iterations",
  "-s",
  "--size",
  "--random-source",
]);
const SUDO_SHORT_VALUE_LETTERS = "ugCDhprtTUR";
const SUDO_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--user",
  "--group",
  "--host",
  "--prompt",
  "--chroot",
  "--chdir",
  "--role",
  "--type",
  "--other-user",
  "--close-from",
  "--command-timeout",
]);
const DOAS_SHORT_VALUE_LETTERS = "uC";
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
const STDBUF_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set(["--input", "--output", "--error"]);
const STDBUF_SHORT_VALUE_LETTERS = "ioe";
const IONICE_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--class",
  "--classdata",
  "--pid",
  "--pgid",
  "--uid",
]);
const IONICE_SHORT_VALUE_LETTERS = "cnpPu";
const FLOCK_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--wait",
  "--timeout",
  "--conflict-exit-code",
]);
const FLOCK_SHORT_VALUE_LETTERS = "wE";
const CHRT_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--sched-runtime",
  "--sched-period",
  "--sched-deadline",
]);
const CHRT_SHORT_VALUE_LETTERS = "TPD";
const SHELL_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set(["--rcfile", "--init-file"]);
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
const GIT_COMMIT_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--message",
  "--file",
  "--reuse-message",
  "--reedit-message",
  "--template",
  "--author",
  "--date",
  "--cleanup",
  "--fixup",
  "--squash",
  "--trailer",
  "--pathspec-from-file",
]);
const GIT_AM_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--directory",
  "--exclude",
  "--include",
  "--whitespace",
  "--patch-format",
  "--quoted-cr",
]);
const GIT_GENERIC_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--message",
  "--file",
  "--author",
  "--date",
  "--strategy",
  "--strategy-option",
  "--exec",
  "--push-option",
  "--repo",
  "--receive-pack",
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
const LOCAL_KUBE_CONTEXTS: ReadonlySet<string> = new Set([
  "minikube",
  "docker-desktop",
  "rancher-desktop",
  "colima",
  "orbstack",
  "kind",
  "k3d",
  "microk8s",
  "k3s",
  "localhost",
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
const KUBECTL_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-n",
  "--namespace",
  "--context",
  "--kube-context",
  "--kubeconfig",
  "--cluster",
  "--user",
  "--server",
  "-s",
  "--token",
  "--as",
  "--as-group",
  "--as-uid",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--request-timeout",
  "-v",
  "--v",
]);
const KUBECTL_READONLY_VERBS: ReadonlySet<string> = new Set([
  "get",
  "describe",
  "logs",
  "top",
  "explain",
  "api-resources",
  "api-versions",
  "config",
  "version",
  "cluster-info",
  "port-forward",
  "diff",
  "wait",
  "auth",
  "events",
  "proxy",
  "cp",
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
const PRODUCTION_TOKENS: ReadonlySet<string> = new Set(["prod", "production", "prd", "live"]);
const SSH_VALUE_OPTIONS = "BbcDEeFIiJLlmOoPpQRSWw";
const SQL_DESTRUCTIVE = /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i;
const MONGO_DESTRUCTIVE = /(?:\.drop(?:database)?\s*\(|\bdrop\s+(?:database|collection)\b)/i;
const REDIS_DESTRUCTIVE = /\bflush(?:all|db)\b/i;
const LOCAL_HOST_URL =
  /^(?:unix|npipe):\/\/|^(?:tcp|http|https|ssh|postgres|postgresql|mysql|mongodb(?:\+srv)?|rediss?):\/\/(?:[^/@]*@)?(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?:[:/?]|$)/i;
const URL_WITH_HOST =
  /^(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|rediss?|ssh|tcp|http|https):\/\/(?:[^/@]*@)?(\[[^\]]+\]|[^/:?]+)/i;
const LIBPQ_HOST_RE = /(?:^|\s)host(?:addr)?=([^\s]+)/i;
const LIBPQ_SERVICE_RE = /(?:^|\s)service=([^\s]+)/i;
const RCLONE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-f",
  "--config",
  "--cache-dir",
  "--temp-dir",
  "--log-file",
  "--log-level",
  "--log-format",
  "--syslog-facility",
  "--transfers",
  "--checkers",
  "--retries",
  "--retries-sleep",
  "--low-level-retries",
  "--tpslimit",
  "--tpslimit-burst",
  "--bwlimit",
  "--bwlimit-file",
  "--filter",
  "--filter-from",
  "--include",
  "--include-from",
  "--exclude",
  "--exclude-from",
  "--files-from",
  "--files-from-raw",
  "--min-age",
  "--max-age",
  "--min-size",
  "--max-size",
  "--max-depth",
  "--max-delete",
  "--max-delete-size",
  "--max-transfer",
  "--max-duration",
  "--max-backlog",
  "--cutoff-mode",
  "--backup-dir",
  "--suffix",
  "--compare-dest",
  "--copy-dest",
  "--header",
  "--header-download",
  "--header-upload",
  "--user-agent",
  "--bind",
  "--contimeout",
  "--timeout",
  "--expect-continue-timeout",
  "--multi-thread-cutoff",
  "--multi-thread-streams",
  "--buffer-size",
  "--order-by",
  "--stats",
  "--stats-unit",
  "--stats-file-name-length",
  "--password-command",
  "--rc-addr",
  "--rc-user",
  "--rc-pass",
  "--ca-cert",
  "--client-cert",
  "--client-key",
  "--metadata-set",
  "--metadata-filter",
  "--metadata-filter-from",
  "--metadata-include",
  "--metadata-include-from",
  "--metadata-exclude",
  "--metadata-exclude-from",
  "--modify-window",
]);
const AWS_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--profile",
  "--region",
  "--output",
  "--endpoint-url",
  "--ca-bundle",
  "--cli-read-timeout",
  "--cli-connect-timeout",
  "--cli-binary-format",
  "--color",
  "--query",
  "--cli-input-json",
  "--cli-input-yaml",
]);
const FLY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-a",
  "--app",
  "-c",
  "--config",
  "-o",
  "--org",
  "-r",
  "--region",
  "-t",
  "--access-token",
  "-i",
  "--instance",
]);
const REMOTE_GENERIC_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--name",
  "--function-name",
  "--id",
  "--config",
  "-c",
  "--region",
  "-r",
  "--org",
  "-o",
  "-f",
  "--file",
  "-var",
  "--var",
]);
const GH_READONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "search",
  "status",
  "browse",
  "completion",
  "help",
  "version",
]);
const GH_DESTRUCTIVE_GROUPS: ReadonlySet<string> = new Set([
  "repo",
  "release",
  "secret",
  "variable",
  "codespace",
  "cs",
  "gist",
  "issue",
  "label",
  "project",
  "ssh-key",
  "gpg-key",
  "ruleset",
  "org",
  "pr",
  "auth",
  "extension",
  "alias",
  "attestation",
]);
const GH_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "-y",
  "--yes",
  "-f",
  "--force",
  "--confirm",
  "-w",
  "--web",
  "-d",
  "--draft",
  "-p",
  "--prerelease",
  "--cleanup-tag",
  "-h",
  "--help",
  "--version",
]);
const GH_NESTED_DELETE_RESOURCES: ReadonlySet<string> = new Set([
  "deploy-key",
  "autolink",
  "item",
  "field",
]);
const PSQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-c",
  "--command",
  "-f",
  "--file",
  "-U",
  "--username",
  "-p",
  "--port",
  "-v",
  "--set",
  "--variable",
  "-o",
  "--output",
  "-L",
  "--log-file",
  "-F",
  "--field-separator",
  "-R",
  "--record-separator",
  "-P",
  "--pset",
  "-T",
  "--table-attr",
]);
const MYSQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "--execute",
  "-u",
  "--user",
  "-p",
  "--password",
  "-P",
  "--port",
  "-S",
  "--socket",
  "-D",
  "--database",
  "--defaults-file",
  "--defaults-extra-file",
]);
const MONGOSH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--eval",
  "-u",
  "--username",
  "-p",
  "--password",
  "--port",
  "--authenticationDatabase",
  "--authenticationMechanism",
  "-f",
  "--file",
]);
const REDIS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-p",
  "-a",
  "--user",
  "--pass",
  "-n",
  "-s",
  "-r",
  "-i",
  "-d",
  "--cacert",
  "--cert",
  "--key",
]);

function block(reason: string, tier: "hard" | "ask" = "hard"): GuardBlock {
  return { block: true, reason, tier };
}

function isNonProductionValue(value: string): boolean {
  const parts = value.toLowerCase().split(/[^a-z0-9]+/);
  return parts.some((part) => part !== "" && NON_PRODUCTION_TARGETS.has(part));
}

function isExplicitProductionValue(value: string): boolean {
  const parts = value.toLowerCase().split(/[^a-z0-9]+/);
  return parts.some((part) => part !== "" && PRODUCTION_TOKENS.has(part));
}

function isLocalKubeContext(context: string): boolean {
  const lowered = context.trim().toLowerCase();
  return (
    LOCAL_KUBE_CONTEXTS.has(lowered) || lowered.startsWith("kind-") || lowered.startsWith("k3d-")
  );
}

function extractUrlHost(value: string): string | undefined {
  const match = URL_WITH_HOST.exec(value.trim());
  return match?.[1];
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

function isNonProductionHost(host: string): boolean {
  const extracted = extractUrlHost(host);
  const effective = extracted ?? host.trim();
  return isNonProductionValue(effective);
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

function applyScriptVar(scriptVars: Record<string, string | undefined>, assignment: string): void {
  const eq = assignment.indexOf("=");
  if (eq <= 0) return;
  const rawName = assignment.slice(0, eq);
  const append = rawName.endsWith("+");
  const name = append ? rawName.slice(0, -1) : rawName;
  const rawVal = assignment.slice(eq + 1);
  if (HAS_UNRESOLVED_SHELL.test(rawVal)) {
    scriptVars[name] = undefined;
    return;
  }
  if (append) {
    const prev = scriptVars[name];
    scriptVars[name] = prev === undefined ? undefined : prev + rawVal;
  } else {
    scriptVars[name] = rawVal;
  }
}

function expandScriptVarsInWords(
  words: ReadonlyArray<string>,
  scriptVars: Readonly<Record<string, string | undefined>>,
): Array<string> {
  if (Object.keys(scriptVars).length === 0) return [...words];
  const expanded: Array<string> = [];
  for (const word of words) {
    if (!word.includes("$")) {
      expanded.push(word);
      continue;
    }
    const soleMatch = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(word);
    if (soleMatch !== null) {
      const varName = soleMatch[1] ?? soleMatch[2] ?? "";
      if (Object.hasOwn(scriptVars, varName)) {
        const val = scriptVars[varName];
        if (val !== undefined) {
          const parts = val
            .trim()
            .split(/\s+/)
            .filter((p) => p !== "");
          if (parts.length > 0) expanded.push(...parts);
          else expanded.push("");
          continue;
        }
      }
      expanded.push(word);
      continue;
    }
    const replaced = word.replace(
      /\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/g,
      (full, plain: string | undefined, braced: string | undefined) => {
        const varName = plain ?? braced ?? "";
        if (Object.hasOwn(scriptVars, varName)) {
          const val = scriptVars[varName];
          if (val !== undefined) return val;
        }
        return full;
      },
    );
    expanded.push(replaced);
  }
  return expanded;
}

function extractHereStrings(segmentWords: ReadonlyArray<string>): Array<string> {
  const result: Array<string> = [];
  for (let index = 0; index < segmentWords.length; index++) {
    const word = segmentWords[index] ?? "";
    if (/^\d*<<<$/.test(word)) {
      const next = segmentWords[index + 1];
      if (next !== undefined) result.push(next);
      index++;
      continue;
    }
    const attached = /^\d*<<<([\s\S]+)$/.exec(word);
    if (attached !== null && attached[1] !== undefined) {
      result.push(attached[1]);
    }
  }
  return result;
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

function consumeShortCluster(arg: string, valueLetters: string, index: number): number {
  for (let pos = 1; pos < arg.length; pos++) {
    const letter = arg[pos] ?? "";
    if (valueLetters.includes(letter)) {
      return pos === arg.length - 1 ? index + 2 : index + 1;
    }
  }
  return index + 1;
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
  if (tokens[index] === "function") {
    index++;
    if (index < tokens.length && !GUARD_RESERVED_WORDS.has(tokens[index] ?? "")) index++;
    while (index < tokens.length && GUARD_RESERVED_WORDS.has(tokens[index] ?? "")) index++;
  }

  const assignments: Array<string> = [];
  const unsetKeys = new Set<string>();
  let clearEnv = false;
  while (index < tokens.length && ASSIGNMENT_ANY.test(tokens[index] ?? "")) {
    const entry = tokens[index++] ?? "";
    const blocked = checkAssignment(entry);
    if (blocked !== undefined) {
      return { name: "", words: [], assignments, unsetKeys, clearEnv, usedSudo: false, blocked };
    }
    assignments.push(entry);
  }

  if (index >= tokens.length) {
    return { name: "", words: [], assignments, unsetKeys, clearEnv, usedSudo: false };
  }

  let usedSudo = false;
  while (index < tokens.length) {
    const raw = tokens[index] ?? "";
    const base = commandBaseName(raw).toLowerCase();

    if (base === "sudo" || base === "doas") {
      usedSudo = true;
      index++;
      const shortLetters = base === "sudo" ? SUDO_SHORT_VALUE_LETTERS : DOAS_SHORT_VALUE_LETTERS;
      while (index < tokens.length) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        if (arg.startsWith("--")) {
          const eq = arg.indexOf("=");
          const flag = eq > 0 ? arg.slice(0, eq) : arg;
          index += base === "sudo" && eq < 0 && SUDO_LONG_VALUE_FLAGS.has(flag) ? 2 : 1;
          continue;
        }
        if (arg.startsWith("-") && arg !== "-") {
          index = consumeShortCluster(arg, shortLetters, index);
          continue;
        }
        if (ASSIGNMENT_ANY.test(arg)) {
          const blocked = checkAssignment(arg);
          if (blocked !== undefined) {
            return { name: "", words: [], assignments, unsetKeys, clearEnv, usedSudo, blocked };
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
        if (arg === "-" || arg === "-i" || arg === "--ignore-environment") {
          clearEnv = true;
          index++;
          continue;
        }
        let splitArg: string | undefined;
        let splitAdvance = 0;
        if (arg === "-S" || arg === "--split-string") {
          splitArg = tokens[index + 1];
          splitAdvance = 2;
        } else if (arg.startsWith("--split-string=")) {
          splitArg = arg.slice("--split-string=".length);
          splitAdvance = 1;
        } else if (arg.startsWith("-S") && arg.length > 2) {
          splitArg = arg.slice(2);
          splitAdvance = 1;
        }
        if (splitAdvance > 0) {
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
                clearEnv,
                usedSudo,
                blocked: innerBlocked,
              };
            }
            const splitSegs = scopedSegments(splitArg, ROOT_SCOPE);
            if (splitSegs.length === 1 && splitSegs[0] !== undefined) {
              tokens.splice(index, splitAdvance, ...splitSegs[0].words);
              continue;
            }
          }
          index += splitAdvance;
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
            return { name: "", words: [], assignments, unsetKeys, clearEnv, usedSudo, blocked };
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

    if (base === "builtin") {
      index++;
      if (tokens[index] === "--") index++;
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
        const eq = arg.indexOf("=");
        const flag = eq > 0 ? arg.slice(0, eq) : arg;
        index +=
          base === "time" &&
          eq < 0 &&
          (flag === "-f" || flag === "-o" || flag === "--format" || flag === "--output")
            ? 2
            : 1;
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
        const eq = arg.indexOf("=");
        const flag = eq > 0 ? arg.slice(0, eq) : arg;
        index += eq < 0 && (flag === "-n" || flag === "--adjustment") ? 2 : 1;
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

    if (base === "stdbuf") {
      index++;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        if (arg.startsWith("--")) {
          const eq = arg.indexOf("=");
          const flag = eq > 0 ? arg.slice(0, eq) : arg;
          index += eq < 0 && STDBUF_LONG_VALUE_FLAGS.has(flag) ? 2 : 1;
        } else {
          index = consumeShortCluster(arg, STDBUF_SHORT_VALUE_LETTERS, index);
        }
      }
      continue;
    }

    if (base === "ionice") {
      index++;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        if (arg.startsWith("--")) {
          const eq = arg.indexOf("=");
          const flag = eq > 0 ? arg.slice(0, eq) : arg;
          index += eq < 0 && IONICE_LONG_VALUE_FLAGS.has(flag) ? 2 : 1;
        } else {
          index = consumeShortCluster(arg, IONICE_SHORT_VALUE_LETTERS, index);
        }
      }
      continue;
    }

    if (base === "flock") {
      index++;
      let flockCmd: string | undefined;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        if (arg === "-c" || arg === "--command") {
          flockCmd = tokens[index + 1];
          index += 2;
          continue;
        }
        if (arg.startsWith("--command=")) {
          flockCmd = arg.slice("--command=".length);
          index++;
          continue;
        }
        if (arg.startsWith("--")) {
          const eq = arg.indexOf("=");
          const flag = eq > 0 ? arg.slice(0, eq) : arg;
          index += eq < 0 && FLOCK_LONG_VALUE_FLAGS.has(flag) ? 2 : 1;
        } else {
          index = consumeShortCluster(arg, FLOCK_SHORT_VALUE_LETTERS, index);
        }
      }
      if (index < tokens.length) index++;
      if (
        tokens[index] === "-c" ||
        tokens[index] === "--command" ||
        (tokens[index] ?? "").startsWith("--command=")
      ) {
        const cArg = tokens[index] ?? "";
        flockCmd = cArg.startsWith("--command=")
          ? cArg.slice("--command=".length)
          : tokens[index + 1];
        index += cArg.startsWith("--command=") ? 1 : 2;
      }
      if (flockCmd !== undefined && depth < MAX_SHELL_DEPTH) {
        const innerBlocked = guardBashCommandInternal(
          flockCmd,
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
            clearEnv,
            usedSudo,
            blocked: innerBlocked,
          };
        }
      }
      continue;
    }

    if (base === "taskset") {
      index++;
      let hasCpuList = false;
      let hasPid = false;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        if (arg === "-c" || arg === "--cpu-list") {
          hasCpuList = true;
          index += 2;
        } else if (arg.startsWith("--cpu-list=") || (arg.startsWith("-c") && arg.length > 2)) {
          hasCpuList = true;
          index++;
        } else if (arg === "-p" || arg === "--pid" || arg.startsWith("--pid=")) {
          hasPid = true;
          index += arg.includes("=") ? 1 : 2;
        } else {
          index++;
        }
      }
      if (hasPid) return undefined;
      if (!hasCpuList && index < tokens.length) index++;
      continue;
    }

    if (base === "chrt") {
      index++;
      let hasPid = false;
      while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
        const arg = tokens[index] ?? "";
        if (arg === "--") {
          index++;
          break;
        }
        if (arg === "-p" || arg === "--pid" || arg.startsWith("--pid=")) {
          hasPid = true;
          index++;
        } else if (arg.startsWith("--")) {
          const eq = arg.indexOf("=");
          const flag = eq > 0 ? arg.slice(0, eq) : arg;
          index += eq < 0 && CHRT_LONG_VALUE_FLAGS.has(flag) ? 2 : 1;
        } else {
          index = consumeShortCluster(arg, CHRT_SHORT_VALUE_LETTERS, index);
        }
      }
      if (hasPid) return undefined;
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
          clearEnv,
          usedSudo,
          blocked: block("Do not run bulk file deletion through xargs."),
        };
      }
      continue;
    }

    if (ASSIGNMENT_ANY.test(raw)) {
      const blocked = checkAssignment(raw);
      if (blocked !== undefined) {
        return { name: "", words: [], assignments, unsetKeys, clearEnv, usedSudo, blocked };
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
      clearEnv,
      usedSudo,
    };
  }

  return { name: "", words: [], assignments, unsetKeys, clearEnv, usedSudo };
}

function hasHomeExpansion(operand: string): boolean {
  return (
    operand === "~" ||
    operand.startsWith("~/") ||
    /(?:^|[^\\])\$HOME(?![A-Za-z0-9_])/.test(operand) ||
    /(?:^|[^\\])\$\{HOME(?:[}:-]|$)/.test(operand)
  );
}

function isTempSubdirPath(normalizedParent: string): boolean {
  return (
    /^\/(?:var\/)?tmp\/[^/]+(?:\/|$)/.test(normalizedParent) ||
    /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T\/[^/]+(?:\/|$)/.test(normalizedParent)
  );
}

function isProtectedGlobDir(normalizedParent: string, normalizedHome: string): boolean {
  const clean = normalizedParent === "/" ? "/" : normalizedParent.replace(/\/+$/, "");
  if (isTempSubdirPath(clean)) return false;
  if (clean === normalizedHome) return true;
  if (PROTECTED_SYSTEM_GLOB_DIRS.has(clean)) return true;
  if (/^\/(?:home|Users)\/[^/]+$/.test(clean)) return true;
  return PROTECTED_SYSTEM_TREE_ROOTS.some((root) => clean === root || clean.startsWith(`${root}/`));
}

function checkGlobOperand(
  name: string,
  word: string,
  directory: string | undefined,
  normalizedHome: string,
): GuardBlock | undefined {
  const globIndex = word.search(/[*?[]/);
  if (globIndex < 0) return undefined;
  const beforeGlob = word.slice(0, globIndex);

  if (word.startsWith("/")) {
    const normalizedPrefix = posix.normalize(beforeGlob);
    const parentRaw = beforeGlob.endsWith("/") ? normalizedPrefix : posix.dirname(normalizedPrefix);
    const parent = parentRaw === "/" ? "/" : parentRaw.replace(/\/+$/, "");
    if (isTempSubdirPath(parent)) {
      return undefined;
    }
    const depth = parent === "/" ? 0 : parent.split("/").filter((part) => part !== "").length;
    if (depth <= 2 || isProtectedGlobDir(parent, normalizedHome)) {
      return block(`Do not run ${name} with glob ${word} targeting ${parent}.`);
    }
    return undefined;
  }

  const trimmedPrefix = beforeGlob.replace(/\/+$/, "");
  if (trimmedPrefix === "home" || hasHomeExpansion(trimmedPrefix)) {
    return block(`Do not run ${name} with glob ${word}.`);
  }
  if (directory !== undefined) {
    const joined =
      beforeGlob === "" ? directory : posix.join(directory.replaceAll("\\", "/"), beforeGlob);
    const normalized = posix.normalize(joined);
    const parentRaw =
      beforeGlob === "" || beforeGlob.endsWith("/") ? normalized : posix.dirname(normalized);
    const parent = parentRaw === "/" ? "/" : parentRaw.replace(/\/+$/, "");
    if (isProtectedGlobDir(parent, normalizedHome)) {
      return block(`Do not run ${name} with glob ${word} resolving to ${parent}.`);
    }
  }
  return undefined;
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
  const normalizedHome = resolve(home).replaceAll("\\", "/").replace(/\/+$/, "");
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
    const globBlocked = checkGlobOperand(name, word, directory, normalizedHome);
    if (globBlocked !== undefined) return globBlocked;

    const resolved = resolvePath(word, directory, home);
    if (
      resolved !== undefined &&
      (resolved === "/" || resolved.replaceAll("\\", "/").replace(/\/+$/, "") === normalizedHome)
    ) {
      return block(`Do not target ${word} with ${name}.`);
    }
  }
  return undefined;
}

function guardFind(
  args: ReadonlyArray<string>,
  cwd: string,
  home: string,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
  isSubagent: boolean,
  depth: number,
): GuardBlock | undefined {
  let firstAskBlock: GuardBlock | undefined;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (word === "-delete") {
      return block("Do not run bulk deletion with find -delete.");
    }
    if (word === "-exec" || word === "-execdir" || word === "-ok" || word === "-okdir") {
      let endIndex = index + 1;
      while (endIndex < args.length) {
        const token = args[endIndex] ?? "";
        if (token === ";" || token === "+") break;
        endIndex++;
      }
      const execWords = args.slice(index + 1, endIndex);
      let targetIndex = 0;
      while (targetIndex < execWords.length) {
        const candidate = execWords[targetIndex] ?? "";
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
      if (execWords.length > 0 && depth < MAX_SHELL_DEPTH) {
        const synthetic: ScopedSegment = {
          words: execWords,
          background: false,
          scope: ROOT_SCOPE,
          setupKnown: true,
        };
        const innerBlocked = guardBashSegmentsInternal(
          [synthetic],
          cwd,
          home,
          effectiveEnv,
          isSubagent,
          depth + 1,
        );
        if (innerBlocked !== undefined) {
          if (innerBlocked.tier === "hard") return innerBlocked;
          firstAskBlock ??= innerBlocked;
        }
      }
      index = endIndex;
    }
  }
  return firstAskBlock;
}

function normalizeBranchRef(ref: string): string {
  const cleaned = ref.trim();
  if (cleaned.startsWith("refs/heads/")) return cleaned.slice("refs/heads/".length);
  if (cleaned.startsWith("heads/")) return cleaned.slice("heads/".length);
  return cleaned;
}

function isDefaultBranchRef(ref: string): boolean {
  const normalized = normalizeBranchRef(ref);
  return normalized === "main" || normalized === "master";
}

function refspecDestination(refspec: string): string {
  const body = refspec.startsWith("+") ? refspec.slice(1) : refspec;
  const colon = body.indexOf(":");
  return colon >= 0 ? body.slice(colon + 1) : body;
}

function isEmptySourceDelete(refspec: string): boolean {
  const body = refspec.startsWith("+") ? refspec.slice(1) : refspec;
  return body.startsWith(":");
}

const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;

function normalizeWorktreePath(rawPath: string): string {
  const slashed = rawPath.replaceAll("\\", "/");
  if (/^[A-Za-z]:\//.test(slashed)) {
    const drive = slashed.slice(0, 1).toLowerCase();
    const rest = posix.normalize(slashed.slice(2)).replace(/\/+$/, "");
    return `${drive}:${rest}`;
  }
  return posix.normalize(slashed).replace(/\/+$/, "");
}

function isValidWorktreePath(
  rawPath: string,
  home: string,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
): boolean {
  if (rawPath === "" || rawPath.startsWith("~") || rawPath.includes("$") || rawPath.includes("`")) {
    return false;
  }
  const isAbs =
    rawPath.startsWith("/") || WINDOWS_DRIVE_ABS_RE.test(rawPath) || isAbsolute(rawPath);
  if (!isAbs) {
    return false;
  }
  const rawXdg = effectiveEnv["XDG_DATA_HOME"]?.trim();
  const baseData =
    rawXdg !== undefined && rawXdg !== "" ? rawXdg : `${normalizeWorktreePath(home)}/.local/share`;
  const expectedRoot = `${normalizeWorktreePath(baseData)}/agent-worktrees`;
  const normalized = normalizeWorktreePath(rawPath);
  if (!normalized.startsWith(`${expectedRoot}/`)) return false;
  const remainder = normalized.slice(expectedRoot.length + 1);
  const parts = remainder.split("/").filter((part) => part !== "");
  return (
    parts.length === 2 &&
    parts[0] !== "." &&
    parts[0] !== ".." &&
    parts[1] !== "." &&
    parts[1] !== ".."
  );
}

function guardGitWorktreeAdd(
  args: ReadonlyArray<string>,
  home: string,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
): GuardBlock | undefined {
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
    if (!isValidWorktreePath(word, home, effectiveEnv)) {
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
      } else if (
        word === "-f" ||
        word === "--file" ||
        word === "--blob" ||
        word === "--type" ||
        word === "--default" ||
        word === "--get-color" ||
        word === "--get-colorbool"
      ) {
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
  if (hasReadFlag) return undefined;
  if (positionals.length <= 1) return undefined;
  return block("Do not set core.hooksPath to skip repository hooks.");
}

function guardGitPush(args: ReadonlyArray<string>): GuardBlock | undefined {
  let hasBareForce = false;
  let hasForceWithLease = false;
  let hasForceIfIncludes = false;
  let hasMirror = false;
  let hasPrune = false;
  let hasAll = false;
  let hasDeleteFlag = false;
  let hasRepoFlag = false;
  let leaseTargetsDefault = false;
  let hasUnresolvedBeforeRemote = false;
  let hasAnyUnresolved = false;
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
      if (HAS_UNRESOLVED_SHELL.test(flag)) {
        hasAnyUnresolved = true;
        if (positionals.length === 0) hasUnresolvedBeforeRemote = true;
      }
      if (flag === "--repo") hasRepoFlag = true;
      if (eq < 0 && GIT_PUSH_VALUE_FLAGS.has(flag)) {
        const nextVal = args[index + 1] ?? "";
        if (HAS_UNRESOLVED_SHELL.test(nextVal)) hasAnyUnresolved = true;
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
        } else if (/^--pr(?:u(?:n(?:e)?)?)?$/.test(flag)) {
          hasPrune = true;
        } else if (/^--d(?:e(?:l(?:e(?:t(?:e)?)?)?)?)?$/.test(flag)) {
          hasDeleteFlag = true;
        } else if (/^--al(?:l)?$/.test(flag)) {
          hasAll = true;
        }
      } else {
        for (let pos = 1; pos < word.length; pos++) {
          const letter = word[pos] ?? "";
          if (letter === "o") {
            if (pos === word.length - 1) index++;
            break;
          }
          if (letter === "f") hasBareForce = true;
          if (letter === "d") hasDeleteFlag = true;
        }
      }
      continue;
    }
    if (HAS_UNRESOLVED_SHELL.test(word)) {
      hasAnyUnresolved = true;
      if (!hasRepoFlag && positionals.length === 0) hasUnresolvedBeforeRemote = true;
    }
    positionals.push(word);
  }

  const refspecs = hasRepoFlag ? positionals : positionals.slice(1);
  let hasPlusRefspec = false;
  let targetsDefault = leaseTargetsDefault;
  let deletesDefault = false;
  for (const pos of positionals) {
    if (pos.startsWith("+")) hasPlusRefspec = true;
    const dest = refspecDestination(pos);
    if (isDefaultBranchRef(dest)) {
      targetsDefault = true;
      if (hasDeleteFlag || isEmptySourceDelete(pos)) deletesDefault = true;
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
  if (hasUnresolvedBeforeRemote) {
    return block("Do not pass an unresolved variable before the remote in git push.");
  }
  if (targetsDefault && hasAnyUnresolved) {
    return block("Do not pass unresolved variables when pushing to main or master.");
  }
  if (hasBareForce) {
    return block(
      "Do not use bare --force or -f with git push. Use --force-with-lease on an explicit non-default branch.",
    );
  }
  if (hasPlusRefspec) {
    return block(
      "Do not use a + refspec force push. Use --force-with-lease on an explicit non-default branch.",
    );
  }
  if (hasForceWithLease) {
    if (hasAll || refspecs.length === 0) {
      return block("Pass an explicit non-default target refspec with git push --force-with-lease.");
    }
    for (const refspec of refspecs) {
      const dest = normalizeBranchRef(refspecDestination(refspec));
      if (
        refspec.includes("*") ||
        HAS_UNRESOLVED_SHELL.test(refspec) ||
        dest === "" ||
        dest === "HEAD" ||
        dest === "@"
      ) {
        return block(
          "Pass an explicit non-default target refspec with git push --force-with-lease (not HEAD, wildcards, or variables).",
        );
      }
    }
  }
  if (hasDeleteFlag) {
    if (
      refspecs.length === 0 ||
      refspecs.some((spec) => HAS_UNRESOLVED_SHELL.test(spec) || spec.includes("*"))
    ) {
      return block("Pass an explicit literal non-default refspec with git push --delete.");
    }
  }
  for (const refspec of refspecs) {
    if (isEmptySourceDelete(refspec)) {
      const dest = normalizeBranchRef(refspecDestination(refspec));
      if (HAS_UNRESOLVED_SHELL.test(refspec) || refspec.includes("*") || dest === "") {
        return block("Pass an explicit literal non-default refspec when deleting a remote branch.");
      }
    }
  }
  if (hasPrune) {
    if (
      hasAll ||
      refspecs.length === 0 ||
      refspecs.some((spec) => spec.includes("*") || HAS_UNRESOLVED_SHELL.test(spec))
    ) {
      return block("Do not run git push --prune without an explicit non-default refspec.");
    }
  }
  return undefined;
}

function hasNoVerifyFlag(subcommand: string, args: ReadonlyArray<string>): boolean {
  const longValues =
    subcommand === "commit"
      ? GIT_COMMIT_LONG_VALUE_FLAGS
      : subcommand === "am"
        ? GIT_AM_LONG_VALUE_FLAGS
        : GIT_GENERIC_LONG_VALUE_FLAGS;
  const shortValues =
    subcommand === "commit"
      ? "mFCct"
      : subcommand === "am"
        ? "pC"
        : subcommand === "push"
          ? "o"
          : "mFsoxX";
  const optionalShortAttached = subcommand === "commit" ? "uS" : "";

  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (word === "--") break;
    if (!word.startsWith("-") || word === "-") continue;
    if (word.startsWith("--")) {
      if (
        subcommand === "am"
          ? /^--no-v(?:e(?:r(?:i(?:f(?:y)?)?)?)?)?$/.test(word)
          : /^--no-veri(?:f(?:y)?)?$/.test(word)
      ) {
        return true;
      }
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq < 0 && longValues.has(flag)) index++;
      continue;
    }
    for (let pos = 1; pos < word.length; pos++) {
      const letter = word[pos] ?? "";
      if (shortValues.includes(letter)) {
        if (pos === word.length - 1) index++;
        break;
      }
      if (optionalShortAttached.includes(letter)) {
        break;
      }
    }
  }
  return false;
}

function guardGitCommitOrAm(
  subcommand: string,
  args: ReadonlyArray<string>,
): GuardBlock | undefined {
  const valueShort = subcommand === "commit" ? "mFCct" : "pC";
  const optionalShortAttached = subcommand === "commit" ? "uS" : "";
  const longValues =
    subcommand === "commit" ? GIT_COMMIT_LONG_VALUE_FLAGS : GIT_AM_LONG_VALUE_FLAGS;
  let optionsEnded = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (optionsEnded || !word.startsWith("-") || word === "-") continue;
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq < 0 && longValues.has(flag)) index++;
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
      if (optionalShortAttached.includes(letter)) {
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
    return block("Do not force-delete main or master.", "ask");
  }
  return undefined;
}

function guardGitClean(args: ReadonlyArray<string>): GuardBlock | undefined {
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (word === "--") break;
    if (!word.startsWith("-") || word === "-") continue;
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq < 0 && flag === "--exclude") {
        index++;
        continue;
      }
      if (eq < 0 && /^--d(?:r(?:y(?:-r(?:u(?:n)?)?)?)?)?$/.test(flag)) return undefined;
    } else {
      for (let pos = 1; pos < word.length; pos++) {
        const letter = word[pos] ?? "";
        if (letter === "e") {
          if (pos === word.length - 1) index++;
          break;
        }
        if (letter === "n") return undefined;
      }
    }
  }
  return block("Do not run git clean without -n or --dry-run.", "ask");
}

function guardGitReset(args: ReadonlyArray<string>): GuardBlock | undefined {
  for (const word of args) {
    if (word === "--") break;
    if (/^--ha(?:r(?:d)?)?$/.test(word)) {
      return block("Do not run git reset --hard.", "ask");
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
      return block("Do not discard worktree changes in bulk with git checkout.", "ask");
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
    return block("Do not discard worktree changes in bulk with git restore.", "ask");
  }
  return undefined;
}

function guardGitStash(args: ReadonlyArray<string>): GuardBlock | undefined {
  const action = args.find((word) => !word.startsWith("-"));
  if (action === "drop" || action === "clear") {
    return block(`Do not run git stash ${action}.`, "ask");
  }
  return undefined;
}

function guardGitRm(args: ReadonlyArray<string>): GuardBlock | undefined {
  for (const word of args) {
    if (word === "--") break;
    if (!word.startsWith("-") || word === "-") continue;
    if (word.startsWith("--")) {
      if (word === "--recursive") {
        return block("Do not run git rm --recursive. Use git rm -- '<dir>/*' instead.", "ask");
      }
    } else if (/[rR]/.test(word.slice(1))) {
      return block("Do not run git rm -r. Use git rm -- '<dir>/*' instead.", "ask");
    }
  }
  return undefined;
}

function guardGit(
  words: ReadonlyArray<string>,
  home: string,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
): GuardBlock | undefined {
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

  if (hasNoVerifyFlag(subcommand, args)) {
    return block("Do not pass --no-verify to skip repository hooks.");
  }

  if (subcommand === "worktree" && args[0] === "add") {
    return guardGitWorktreeAdd(args.slice(1), home, effectiveEnv);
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
    if ((word.startsWith("-H") || word.startsWith("-c")) && word.length > 2) continue;
    const eq = word.indexOf("=");
    const option = eq > 0 ? word.slice(0, eq) : word;
    if (
      eq < 0 &&
      (Object.hasOwn(COMPOSE_VALUE_OPTIONS, option) ||
        option === "-H" ||
        option === "--host" ||
        option === "-c" ||
        option === "--context" ||
        option === "--connection" ||
        option === "--url")
    ) {
      index++;
    }
  }
  return undefined;
}

function isDestructiveContainerArgs(args: ReadonlyArray<string>): boolean {
  const sub0 = args[0];
  const sub1 = args[1];
  if (sub0 === undefined) return false;
  return (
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
      ["down", "rm", "stop", "kill"].includes(composeSubcommand(args.slice(1)) ?? ""))
  );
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
  while (index < words.length && (words[index] ?? "").startsWith("-")) {
    const word = words[index] ?? "";
    if (word === "--") {
      index++;
      break;
    }
    if (word.startsWith("-H") && word.length > 2) {
      host = word.slice(2);
      index++;
      continue;
    }
    if (word.startsWith("-c") && word.length > 2) {
      context = word.slice(2);
      index++;
      continue;
    }
    const eq = word.indexOf("=");
    const flag = eq > 0 ? word.slice(0, eq) : word;
    if (isPodman && (flag === "--remote" || flag === "-r")) {
      podmanRemoteFlag = true;
      index++;
      continue;
    }
    if (
      valueFlags.has(flag) ||
      (isComposeAlias &&
        (flag === "-H" ||
          flag === "--host" ||
          flag === "-c" ||
          flag === "--context" ||
          flag === "--connection" ||
          flag === "--url"))
    ) {
      const value = eq > 0 ? word.slice(eq + 1) : words[index + 1];
      index += eq > 0 ? 1 : 2;
      if (value === undefined) break;
      if (flag === "-H" || flag === "--host" || flag === "--url") host = value;
      else if (flag === "-c" || flag === "--context" || flag === "--connection") context = value;
      continue;
    }
    if (isComposeAlias && eq < 0 && Object.hasOwn(COMPOSE_VALUE_OPTIONS, flag)) {
      index += 2;
      continue;
    }
    index++;
  }

  const args = isComposeAlias ? ["compose", ...words.slice(index)] : words.slice(index);
  const sub0 = args[0];
  const sub1 = args[1];
  if (sub0 === undefined) return undefined;

  if (sub0 === "compose") {
    for (let cIndex = 1; cIndex < args.length; cIndex++) {
      const word = args[cIndex] ?? "";
      if (!word.startsWith("-")) break;
      if (word === "--") break;
      if (word.startsWith("-H") && word.length > 2) {
        host = word.slice(2);
        continue;
      }
      if (word.startsWith("-c") && word.length > 2) {
        context = word.slice(2);
        continue;
      }
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (
        flag === "-H" ||
        flag === "--host" ||
        flag === "--url" ||
        flag === "-c" ||
        flag === "--context" ||
        flag === "--connection"
      ) {
        const value = eq > 0 ? word.slice(eq + 1) : args[cIndex + 1];
        if (eq < 0) cIndex++;
        if (value === undefined) break;
        if (flag === "-H" || flag === "--host" || flag === "--url") host = value;
        else context = value;
        continue;
      }
      if (eq < 0 && Object.hasOwn(COMPOSE_VALUE_OPTIONS, flag)) {
        cIndex++;
      }
    }
  }

  const isGlobalPrune =
    (sub0 === "system" ||
      sub0 === "container" ||
      sub0 === "image" ||
      sub0 === "volume" ||
      sub0 === "network" ||
      sub0 === "builder" ||
      sub0 === "buildx") &&
    sub1 === "prune";

  if (isGlobalPrune) {
    return block(`Do not run global ${name} prune commands.`);
  }

  const isRemoteHost =
    host !== undefined && host !== "" && !isLocalHost(host) && !isNonProductionHost(host);
  const isRemoteContext =
    context !== undefined &&
    context !== "" &&
    !LOCAL_DOCKER_CONTEXTS.has(context.toLowerCase()) &&
    !isNonProductionValue(context);
  const isPodmanRemoteProduction =
    isPodman &&
    podmanRemoteFlag &&
    (context === undefined || !isNonProductionValue(context)) &&
    (host === undefined || (!isLocalHost(host) && !isNonProductionHost(host)));

  if (!isRemoteHost && !isRemoteContext && !isPodmanRemoteProduction) {
    return undefined;
  }

  if (isDestructiveContainerArgs(args)) {
    return block(
      isSubagent
        ? `In a subagent, do not run destructive ${name} commands on a remote production target. Report them in your final answer.`
        : `Do not run destructive ${name} commands on a remote production target without asking first.`,
      "ask",
    );
  }
  return undefined;
}

function hasExplicitNonProdTarget(
  name: string,
  args: ReadonlyArray<string>,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
): boolean {
  let sawNonProd = false;
  let sawProdConflict = false;
  let explicitProfile: string | undefined;

  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (word === "--") break;
    if (word.startsWith("-")) {
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (REMOTE_TARGET_FLAGS.has(flag)) {
        const value = eq > 0 ? word.slice(eq + 1) : args[index + 1];
        if (eq < 0) index++;
        if (value === undefined) continue;
        if (flag === "--profile") explicitProfile = value;
        if (
          (name === "kubectl" || name === "oc" || name === "helm") &&
          (flag === "--context" || flag === "--kube-context")
        ) {
          if (isLocalKubeContext(value) || isNonProductionValue(value)) {
            sawNonProd = true;
          } else {
            sawProdConflict = true;
          }
          continue;
        }
        if (isExplicitProductionValue(value)) {
          sawProdConflict = true;
        } else if (isNonProductionValue(value)) {
          sawNonProd = true;
        }
      } else if (flag === "-var" || flag === "--var") {
        const value = eq > 0 ? word.slice(eq + 1) : args[index + 1];
        if (eq < 0) index++;
        if (value !== undefined) {
          if (isExplicitProductionValue(value)) sawProdConflict = true;
          else if (isNonProductionValue(value)) sawNonProd = true;
        }
      }
      continue;
    }
    if (
      (name === "aws" || name === "gsutil" || name === "s3cmd") &&
      /^(?:s3|gs):\/\//i.test(word)
    ) {
      if (isExplicitProductionValue(word)) sawProdConflict = true;
      else if (isNonProductionValue(word)) sawNonProd = true;
    }
  }

  if (sawProdConflict) return false;
  if (sawNonProd) return true;

  if (
    (name === "supabase" || name === "neonctl" || name === "neon" || name === "pscale") &&
    args.some((arg) => !arg.startsWith("-") && isNonProductionValue(arg))
  ) {
    return true;
  }

  if (name === "aws" || name === "s3cmd") {
    if (explicitProfile === undefined) {
      const awsProfile = effectiveEnv["AWS_PROFILE"] ?? effectiveEnv["AWS_DEFAULT_PROFILE"];
      if (awsProfile !== undefined && isNonProductionValue(awsProfile)) return true;
    }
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
  effectiveEnv: Readonly<Record<string, string | undefined>>,
  isSubagent: boolean,
): GuardBlock | undefined {
  let destructive = name === "dropdb";
  let host: string | undefined =
    name === "psql" || name === "dropdb" || name === "createdb"
      ? (effectiveEnv["PGHOST"] ?? effectiveEnv["PGHOSTADDR"] ?? effectiveEnv["PGSERVICE"])
      : name === "mysql"
        ? effectiveEnv["MYSQL_HOST"]
        : undefined;
  let unknownConnection = false;

  const valueFlags =
    name === "psql" || name === "dropdb" || name === "createdb"
      ? PSQL_VALUE_FLAGS
      : name === "mysql"
        ? MYSQL_VALUE_FLAGS
        : name === "mongosh"
          ? MONGOSH_VALUE_FLAGS
          : REDIS_VALUE_FLAGS;

  const scanSqlOrCmd = (text: string): void => {
    if ((name === "psql" || name === "mysql") && SQL_DESTRUCTIVE.test(text)) {
      destructive = true;
    } else if (name === "mongosh" && MONGO_DESTRUCTIVE.test(text)) {
      destructive = true;
    } else if (name === "redis-cli" && REDIS_DESTRUCTIVE.test(text)) {
      destructive = true;
    }
  };

  const inspectConnectionTarget = (candidate: string): void => {
    if (HAS_UNRESOLVED_SHELL.test(candidate)) {
      unknownConnection = true;
      return;
    }
    const urlHost = extractUrlHost(candidate);
    if (urlHost !== undefined) {
      host = urlHost;
      return;
    }
    const libpqMatch = LIBPQ_HOST_RE.exec(candidate);
    if (libpqMatch?.[1] !== undefined) {
      host = libpqMatch[1];
      return;
    }
    const serviceMatch = LIBPQ_SERVICE_RE.exec(candidate);
    if (serviceMatch?.[1] !== undefined) {
      host = serviceMatch[1];
    }
  };

  let optionsEnded = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      if (word === "-h" || word === "--host") {
        const nextHost = args[index + 1];
        if (nextHost !== undefined) {
          if (HAS_UNRESOLVED_SHELL.test(nextHost)) unknownConnection = true;
          else host = nextHost;
        }
        index++;
        continue;
      }
      if (word.startsWith("--host=")) {
        const val = word.slice("--host=".length);
        if (HAS_UNRESOLVED_SHELL.test(val)) unknownConnection = true;
        else host = val;
        continue;
      }
      if (word.startsWith("-h") && word.length > 2) {
        const val = word.slice(2);
        if (HAS_UNRESOLVED_SHELL.test(val)) unknownConnection = true;
        else host = val;
        continue;
      }
      if (name === "redis-cli" && (word === "-u" || word.startsWith("-u"))) {
        const val = word === "-u" ? args[++index] : word.slice(2);
        if (val !== undefined) inspectConnectionTarget(val);
        continue;
      }
      if (
        (name === "psql" || name === "dropdb") &&
        (word === "-d" || word === "--dbname" || word.startsWith("--dbname="))
      ) {
        const val = word.startsWith("--dbname=") ? word.slice("--dbname=".length) : args[++index];
        if (val !== undefined) inspectConnectionTarget(val);
        continue;
      }
      if ((name === "psql" || name === "dropdb") && word.startsWith("-d") && word.length > 2) {
        inspectConnectionTarget(word.slice(2));
        continue;
      }
      if ((name === "psql" || name === "dropdb") && word.startsWith("-c") && word.length > 2) {
        scanSqlOrCmd(word.slice(2));
        continue;
      }
      if (name === "mysql" && word.startsWith("-e") && word.length > 2) {
        scanSqlOrCmd(word.slice(2));
        continue;
      }
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq > 0) {
        scanSqlOrCmd(word.slice(eq + 1));
        continue;
      }
      if (valueFlags.has(flag)) {
        const val = args[index + 1];
        if (val !== undefined) scanSqlOrCmd(val);
        index++;
        continue;
      }
      continue;
    }

    scanSqlOrCmd(word);
    if (name !== "redis-cli") {
      inspectConnectionTarget(word);
    }
  }

  if (!destructive) return undefined;
  if (unknownConnection) {
    return block(
      isSubagent
        ? `In a subagent, do not run destructive ${name} operations with an unresolved connection string. Report them in your final answer.`
        : `Do not run destructive ${name} operations with an unresolved connection string without asking first.`,
      "ask",
    );
  }
  if (host === undefined || host === "" || isLocalHost(host) || isNonProductionHost(host)) {
    return undefined;
  }
  return block(
    isSubagent
      ? `In a subagent, do not run destructive ${name} operations against remote production host ${host}. Report them in your final answer.`
      : `Do not run destructive ${name} operations against remote production host ${host} without asking first.`,
    "ask",
  );
}

function stripGhGlobalFlags(args: ReadonlyArray<string>): Array<string> {
  const result: Array<string> = [];
  let optionsEnded = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      result.push(word);
      continue;
    }
    if (!optionsEnded) {
      if (word === "-R" || word === "--repo" || word === "--hostname") {
        index++;
        continue;
      }
      if (
        (word.startsWith("-R") && word.length > 2) ||
        word.startsWith("--repo=") ||
        word.startsWith("--hostname=")
      ) {
        continue;
      }
    }
    result.push(word);
  }
  return result;
}

function guardGh(args: ReadonlyArray<string>, isSubagent: boolean): GuardBlock | undefined {
  const normalizedArgs = stripGhGlobalFlags(args);
  const sub0 = normalizedArgs[0];
  const sub1 = normalizedArgs[1];
  if (sub0 === undefined) return undefined;
  if (GH_READONLY_SUBCOMMANDS.has(sub0)) return undefined;
  if ((sub0 === "run" || sub0 === "cache") && sub1 === "delete") return undefined;

  if (sub0 === "api") {
    let optionsEnded = false;
    for (let index = 1; index < normalizedArgs.length; index++) {
      const word = normalizedArgs[index] ?? "";
      if (!optionsEnded && word === "--") {
        optionsEnded = true;
        continue;
      }
      if (optionsEnded) break;
      if (word === "-X" || word === "--method") {
        if ((normalizedArgs[index + 1] ?? "").toUpperCase() === "DELETE") {
          return block(
            isSubagent
              ? "In a subagent, do not run gh api -X DELETE. Report it in your final answer."
              : "Do not run gh api -X DELETE without asking first.",
            "ask",
          );
        }
        index++;
      } else if (word.startsWith("-X") && word.slice(2).toUpperCase() === "DELETE") {
        return block(
          isSubagent
            ? "In a subagent, do not run gh api -X DELETE. Report it in your final answer."
            : "Do not run gh api -X DELETE without asking first.",
          "ask",
        );
      } else if (
        word.startsWith("--method=") &&
        word.slice("--method=".length).toUpperCase() === "DELETE"
      ) {
        return block(
          isSubagent
            ? "In a subagent, do not run gh api --method=DELETE. Report it in your final answer."
            : "Do not run gh api --method=DELETE without asking first.",
          "ask",
        );
      }
    }
    return undefined;
  }

  if (!GH_DESTRUCTIVE_GROUPS.has(sub0)) return undefined;

  const subPositionals: Array<string> = [];
  for (let index = 1; index < normalizedArgs.length; index++) {
    const word = normalizedArgs[index] ?? "";
    if (word === "--") break;
    if (word.startsWith("-")) {
      if (
        !word.includes("=") &&
        !(word.length > 2 && !word.startsWith("--")) &&
        !GH_BOOLEAN_FLAGS.has(word)
      ) {
        index++;
      }
      continue;
    }
    subPositionals.push(word);
    if (subPositionals.length >= 2) break;
  }
  const action = subPositionals[0];
  const nestedAction = subPositionals[1];
  const isDeleteAction =
    action === "delete" ||
    (action !== undefined && action.endsWith("-delete")) ||
    (action !== undefined &&
      GH_NESTED_DELETE_RESOURCES.has(action) &&
      (nestedAction === "delete" ||
        (nestedAction !== undefined && nestedAction.endsWith("-delete"))));

  if (!isDeleteAction) return undefined;

  if (sub0 === "repo" || sub0 === "release") {
    return block(
      isSubagent
        ? `In a subagent, do not run gh ${sub0} delete. Report it in your final answer.`
        : `Do not run gh ${sub0} delete without asking first.`,
      "ask",
    );
  }

  if (!hasExplicitNonProdTarget("gh", args, {})) {
    return block(
      isSubagent
        ? `In a subagent, do not run destructive gh ${sub0} delete. Report it in your final answer.`
        : `Do not run destructive gh ${sub0} delete without asking first.`,
      "ask",
    );
  }
  return undefined;
}

function isNonProdRcloneTarget(target: string): boolean {
  const colon = target.indexOf(":");
  if (colon < 0) return true;
  const remoteName = target.slice(0, colon);
  const remotePath = target.slice(colon + 1);
  if (isExplicitProductionValue(remoteName) || isExplicitProductionValue(remotePath)) {
    return false;
  }
  return isNonProductionValue(remoteName) || isNonProductionValue(remotePath);
}

function guardRclone(args: ReadonlyArray<string>, isSubagent: boolean): GuardBlock | undefined {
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
      if (eq < 0 && RCLONE_VALUE_FLAGS.has(flag)) index++;
      continue;
    }
    positionals.push(word);
  }

  const verb = positionals[0]?.toLowerCase();
  if (verb === undefined) return undefined;
  const operands = positionals.slice(1);

  if (verb === "sync") {
    const destination = operands[1];
    if (destination !== undefined && /^[A-Za-z0-9_.-]{2,}:/.test(destination)) {
      if (isNonProdRcloneTarget(destination)) return undefined;
      return block(
        isSubagent
          ? "In a subagent, do not run rclone sync to a production remote. Report it in your final answer."
          : "Do not run rclone sync to a production remote without asking first.",
        "ask",
      );
    }
    return undefined;
  }

  if (
    verb === "delete" ||
    verb === "deletefile" ||
    verb === "purge" ||
    verb === "rmdir" ||
    verb === "rmdirs" ||
    verb === "cleanup"
  ) {
    const target = operands[0];
    if (target !== undefined && /^[A-Za-z0-9_.-]{2,}:/.test(target)) {
      if (isNonProdRcloneTarget(target)) return undefined;
      return block(
        isSubagent
          ? `In a subagent, do not run rclone ${verb} on a production remote. Report it in your final answer.`
          : `Do not run rclone ${verb} on a production remote without asking first.`,
        "ask",
      );
    }
    if (target === undefined) {
      return block(
        isSubagent
          ? `In a subagent, do not run rclone ${verb} against a production target. Report it in your final answer.`
          : `Do not run rclone ${verb} against a production target without asking first.`,
        "ask",
      );
    }
  }
  return undefined;
}

function kubectlVerb(args: ReadonlyArray<string>): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (word === "--") return args[index + 1];
    if (!word.startsWith("-") || word === "-") return word;
    const eq = word.indexOf("=");
    const flag = eq > 0 ? word.slice(0, eq) : word;
    if (eq < 0 && KUBECTL_GLOBAL_VALUE_FLAGS.has(flag)) index++;
  }
  return undefined;
}

function isDestructiveProviderVerb(name: string, word: string): boolean {
  const lowered = word.toLowerCase();
  if (REMOTE_DESTRUCTIVE_VERBS.has(lowered)) return true;
  const subParts = lowered.split(/[-:]/);
  return (
    subParts.length > 1 &&
    (subParts.some((part) => part === "delete" || part === "destroy" || part === "terminate") ||
      (name === "aws" && subParts[0] === "stop"))
  );
}

function guardRemoteProvider(
  name: string,
  args: ReadonlyArray<string>,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
  isSubagent: boolean,
): GuardBlock | undefined {
  if (name === "rclone") {
    return guardRclone(args, isSubagent);
  }

  if (name === "kubectl" || name === "oc") {
    const verb = kubectlVerb(args)?.toLowerCase();
    if (verb === undefined || KUBECTL_READONLY_VERBS.has(verb)) return undefined;
    const isDestructive =
      verb === "delete" || ((verb === "apply" || verb === "replace") && args.includes("--prune"));
    if (!isDestructive) return undefined;
    if (hasExplicitNonProdTarget(name, args, effectiveEnv)) return undefined;
    return block(
      isSubagent
        ? `In a subagent, do not run destructive ${name} commands against a production target. Report them in your final answer.`
        : `Do not run destructive ${name} commands against a production target without asking first. Pass an explicit non-production target or ask the user.`,
      "ask",
    );
  }

  let hasDestructive = false;
  if (name === "aws") {
    const awsPositionals: Array<string> = [];
    for (let index = 0; index < args.length; index++) {
      const word = args[index] ?? "";
      if (word === "--") break;
      if (word.startsWith("-")) {
        const eq = word.indexOf("=");
        const flag = eq > 0 ? word.slice(0, eq) : word;
        if (eq < 0 && AWS_GLOBAL_VALUE_FLAGS.has(flag)) index++;
        continue;
      }
      awsPositionals.push(word);
      if (awsPositionals.length >= 2) break;
    }
    const operation = awsPositionals[1];
    if (operation !== undefined && isDestructiveProviderVerb("aws", operation)) {
      hasDestructive = true;
    }
  } else if (name === "fly" || name === "flyctl") {
    const flyPositionals: Array<string> = [];
    for (let index = 0; index < args.length; index++) {
      const word = args[index] ?? "";
      if (word === "--") break;
      if (word.startsWith("-")) {
        const eq = word.indexOf("=");
        const flag = eq > 0 ? word.slice(0, eq) : word;
        if (eq < 0 && FLY_VALUE_FLAGS.has(flag)) index++;
        continue;
      }
      flyPositionals.push(word);
      const maxPositionals = flyPositionals[0]?.toLowerCase() === "extensions" ? 3 : 2;
      if (flyPositionals.length >= maxPositionals) break;
    }
    if (flyPositionals.some((word) => isDestructiveProviderVerb(name, word))) {
      hasDestructive = true;
    }
  } else {
    if (name === "terraform") {
      const hasApply = args.includes("apply");
      const hasDestroyFlag = args.includes("-destroy") || args.includes("--destroy");
      if (hasApply && hasDestroyFlag) hasDestructive = true;
    }
    if ((name === "railway" || name === "pulumi") && args.includes("down")) {
      hasDestructive = true;
    }

    const nonFlagArgs: Array<string> = [];
    for (let index = 0; index < args.length; index++) {
      const word = args[index] ?? "";
      if (word === "--") break;
      if (word.startsWith("-")) {
        const eq = word.indexOf("=");
        const flag = eq > 0 ? word.slice(0, eq) : word;
        const isVercelBoolean =
          name === "vercel" && (flag === "-f" || flag === "--force" || flag === "--yes");
        if (
          eq < 0 &&
          !isVercelBoolean &&
          (REMOTE_TARGET_FLAGS.has(flag) || REMOTE_GENERIC_VALUE_FLAGS.has(flag))
        ) {
          index++;
        }
        continue;
      }
      nonFlagArgs.push(word);
    }

    if (
      !hasDestructive &&
      name === "gcloud" &&
      nonFlagArgs[0]?.toLowerCase() === "compute" &&
      nonFlagArgs[1]?.toLowerCase() === "instances" &&
      nonFlagArgs[2]?.toLowerCase() === "stop"
    ) {
      hasDestructive = true;
    }

    if (!hasDestructive) {
      for (const word of nonFlagArgs) {
        if (isDestructiveProviderVerb(name, word)) {
          hasDestructive = true;
          break;
        }
      }
    }
  }

  if (!hasDestructive) return undefined;
  if (hasExplicitNonProdTarget(name, args, effectiveEnv)) return undefined;
  return block(
    isSubagent
      ? `In a subagent, do not run destructive ${name} commands against a production target. Report them in your final answer.`
      : `Do not run destructive ${name} commands against a production target without asking first. Pass an explicit non-production target or ask the user.`,
    "ask",
  );
}

function isRemoteProductionHostDestructiveSegment(
  segment: ScopedSegment,
  depth: number,
  isSubagent: boolean,
): boolean {
  const unwrapped = unwrapSegment(segment.words, depth, "/", "/", {}, isSubagent);
  if (unwrapped === undefined) return false;
  if (unwrapped.blocked !== undefined) return true;
  const { name, words } = unwrapped;
  if (name === "") return false;
  const args = words.slice(1);
  if (
    name === "rm" ||
    name === "unlink" ||
    name === "shred" ||
    name === "truncate" ||
    name === "kill" ||
    name === "pkill" ||
    name === "killall"
  ) {
    return true;
  }
  if (name === "systemctl") {
    const verb = args.find((w) => !w.startsWith("-"));
    return verb === "stop" || verb === "disable" || verb === "mask";
  }
  if (
    name === "docker" ||
    name === "docker-compose" ||
    name === "podman" ||
    name === "podman-compose"
  ) {
    const isComposeAlias = name === "docker-compose" || name === "podman-compose";
    const subArgs = isComposeAlias
      ? ["compose", ...args]
      : args.slice(
          Math.max(
            0,
            args.findIndex((w) => !w.startsWith("-")),
          ),
        );
    return isDestructiveContainerArgs(subArgs);
  }
  if (
    name === "dropdb" ||
    ((name === "psql" || name === "mysql") && args.some((w) => SQL_DESTRUCTIVE.test(w))) ||
    (name === "mongosh" && args.some((w) => MONGO_DESTRUCTIVE.test(w))) ||
    (name === "redis-cli" && args.some((w) => REDIS_DESTRUCTIVE.test(w)))
  ) {
    return true;
  }
  return false;
}

function guardSsh(
  args: ReadonlyArray<string>,
  isSubagent: boolean,
  depth: number,
): GuardBlock | undefined {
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
  const remoteArgs = args.slice(index + 1);
  if (host === undefined || remoteArgs.length === 0) return undefined;
  const hostName = host.includes("@") ? host.slice(host.indexOf("@") + 1) : host;
  if (isLocalHost(hostName) || isNonProductionValue(hostName)) return undefined;

  const remoteCommand = remoteArgs.length === 1 ? (remoteArgs[0] ?? "") : remoteArgs.join(" ");
  if (remoteCommand.trim() === "") return undefined;

  if (depth < MAX_SHELL_DEPTH) {
    const remoteSegments = scopedSegments(remoteCommand, ROOT_SCOPE);
    const innerBlocked = guardBashSegmentsInternal(
      remoteSegments,
      "/",
      "/",
      {},
      isSubagent,
      depth + 1,
    );
    if (
      innerBlocked !== undefined ||
      remoteSegments.some((seg) =>
        isRemoteProductionHostDestructiveSegment(seg, depth + 1, isSubagent),
      )
    ) {
      const tier = innerBlocked?.tier === "hard" ? "hard" : "ask";
      return block(
        isSubagent
          ? "In a subagent, do not run destructive commands over ssh against a production host. Report them in your final answer."
          : tier === "hard" && innerBlocked !== undefined
            ? innerBlocked.reason
            : "Do not run destructive commands over ssh against a production host without asking first.",
        tier,
      );
    }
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
    "ask",
  );
}

function shellInterpreterCommandArg(args: ReadonlyArray<string>): string | undefined {
  let hasC = false;
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index++;
      break;
    }
    if (!arg.startsWith("-") && !arg.startsWith("+")) break;
    if (arg === "-" || arg === "+") {
      index++;
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      index += eq < 0 && SHELL_LONG_VALUE_FLAGS.has(flag) ? 2 : 1;
      continue;
    }
    let tookNext = false;
    for (let pos = 1; pos < arg.length; pos++) {
      const letter = arg[pos] ?? "";
      if (arg.startsWith("-") && letter === "c") hasC = true;
      if (letter === "o") tookNext = true;
    }
    index += tookNext ? 2 : 1;
  }
  return hasC ? args[index] : undefined;
}

function unescapePrintf(raw: string): string {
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

function literalPipeOutput(
  name: string,
  args: ReadonlyArray<string>,
  heredocs: ReadonlyArray<string> | undefined,
): string | undefined {
  if (name === "echo") {
    let index = 0;
    let interpretEscapes = false;
    while (index < args.length) {
      const arg = args[index] ?? "";
      if (!/^-[neE]+$/.test(arg)) break;
      if (arg.includes("e")) interpretEscapes = true;
      if (arg.includes("E")) interpretEscapes = false;
      index++;
    }
    const joined = args.slice(index).join(" ");
    return interpretEscapes ? unescapePrintf(joined) : joined;
  }
  if (name === "printf") {
    let start = 0;
    if (args[0] === "--") start = 1;
    const format = args[start];
    if (format === undefined) return undefined;
    const rest = args.slice(start + 1);
    let argIndex = 0;
    const rendered = unescapePrintf(format).replace(/%([sb%])/g, (_m, spec: string) => {
      if (spec === "%") return "%";
      const val = rest[argIndex++] ?? "";
      return spec === "b" ? unescapePrintf(val) : val;
    });
    return rendered;
  }
  if (name === "cat" && heredocs !== undefined && heredocs.length > 0) {
    const hasFileArg = args.some((arg) => arg !== "-" && !arg.startsWith("-"));
    if (!hasFileArg) return heredocs.join("\n");
  }
  return undefined;
}

function guardTrapAction(args: ReadonlyArray<string>): string | undefined {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index++;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    if (arg.includes("l") || arg.includes("p")) return undefined;
    index++;
  }
  const rest = args.slice(index);
  if (rest.length < 2) return undefined;
  const action = rest[0] ?? "";
  if (action === "" || action === "-") return undefined;
  return action;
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
    [ROOT_SCOPE, { directory: cwd, env: { ...env }, scriptVars: {} }],
  ]);
  const pendingPipeByScope = new Map<string, string>();
  let firstAskBlock: GuardBlock | undefined;

  const recordBlock = (candidate: GuardBlock | undefined): GuardBlock | undefined => {
    if (candidate === undefined) return undefined;
    if (candidate.tier === "hard") return candidate;
    firstAskBlock ??= candidate;
    return undefined;
  };

  const stateOf = (scope: string): GuardScopeState => {
    const existing = states.get(scope);
    if (existing !== undefined) return existing;
    const parent = stateOf(scope.slice(0, scope.lastIndexOf("/")));
    const copy: GuardScopeState = {
      directory: parent.directory,
      env: { ...parent.env },
      scriptVars: { ...parent.scriptVars },
    };
    states.set(scope, copy);
    return copy;
  };

  for (const segment of segments) {
    const state = stateOf(segment.scope);
    const incomingPipe = pendingPipeByScope.get(segment.scope);
    pendingPipeByScope.delete(segment.scope);

    const hereStrings = extractHereStrings(segment.words);
    const expandedSegmentWords = expandScriptVarsInWords(segment.words, state.scriptVars);
    const unwrapped = unwrapSegment(
      expandedSegmentWords,
      depth,
      state.directory ?? cwd,
      home,
      state.env,
      isSubagent,
    );
    if (unwrapped === undefined) continue;
    const unwrapHard = recordBlock(unwrapped.blocked);
    if (unwrapHard !== undefined) return unwrapHard;

    const { name, words, assignments, unsetKeys, clearEnv, usedSudo } = unwrapped;
    if (name === "") {
      for (const assignment of assignments) {
        applyAssignment(state.env, assignment);
        applyScriptVar(state.scriptVars, assignment);
      }
      continue;
    }

    const args = words.slice(1);
    if (segment.pipeOut === true) {
      const produced = literalPipeOutput(name, args, segment.heredocs);
      if (produced !== undefined) pendingPipeByScope.set(segment.scope, produced);
    }

    if (name === "cd" || name === "pushd") {
      state.directory = changeDirectory(args, state.directory, home);
      continue;
    }
    if (name === "export" || name === "declare" || name === "typeset" || name === "readonly") {
      for (const arg of args) {
        if (arg.startsWith("-") || arg.startsWith("+")) continue;
        if (ASSIGNMENT_ANY.test(arg)) {
          const blocked = recordBlock(checkAssignment(arg));
          if (blocked !== undefined) return blocked;
          applyAssignment(state.env, arg);
          applyScriptVar(state.scriptVars, arg);
        }
      }
      continue;
    }
    if (name === "unset") {
      for (const arg of args) {
        if (!arg.startsWith("-")) {
          delete state.env[arg];
          delete state.scriptVars[arg];
        }
      }
      continue;
    }

    const effectiveEnv: Record<string, string | undefined> = clearEnv ? {} : { ...state.env };
    for (const key of unsetKeys) delete effectiveEnv[key];
    for (const assignment of assignments) applyAssignment(effectiveEnv, assignment);

    if (name === "trap" && depth < MAX_SHELL_DEPTH) {
      const action = guardTrapAction(args);
      if (action !== undefined) {
        const blocked = recordBlock(
          guardBashCommandInternal(
            action,
            state.directory ?? cwd,
            home,
            effectiveEnv,
            isSubagent,
            depth + 1,
          ),
        );
        if (blocked !== undefined) return blocked;
      }
      continue;
    }

    if (name === "eval" && depth < MAX_SHELL_DEPTH) {
      const evalArgs = args[0] === "--" ? args.slice(1) : args;
      const evalCmd = evalArgs.join(" ").trim();
      if (evalCmd !== "") {
        const blocked = recordBlock(
          guardBashCommandInternal(
            evalCmd,
            state.directory ?? cwd,
            home,
            effectiveEnv,
            isSubagent,
            depth + 1,
          ),
        );
        if (blocked !== undefined) return blocked;
      }
      continue;
    }

    if (SHELL_INTERPRETERS.has(name) && depth < MAX_SHELL_DEPTH) {
      const script = shellInterpreterCommandArg(args);
      if (script !== undefined) {
        const blocked = recordBlock(
          guardBashCommandInternal(
            script,
            state.directory ?? cwd,
            home,
            effectiveEnv,
            isSubagent,
            depth + 1,
          ),
        );
        if (blocked !== undefined) return blocked;
      }
      for (const hereStr of hereStrings) {
        const blocked = recordBlock(
          guardBashCommandInternal(
            hereStr,
            state.directory ?? cwd,
            home,
            effectiveEnv,
            isSubagent,
            depth + 1,
          ),
        );
        if (blocked !== undefined) return blocked;
      }
      for (const body of segment.heredocs ?? []) {
        const blocked = recordBlock(
          guardBashCommandInternal(
            body,
            state.directory ?? cwd,
            home,
            effectiveEnv,
            isSubagent,
            depth + 1,
          ),
        );
        if (blocked !== undefined) return blocked;
      }
      if (incomingPipe !== undefined && incomingPipe.trim() !== "") {
        const blocked = recordBlock(
          guardBashCommandInternal(
            incomingPipe,
            state.directory ?? cwd,
            home,
            effectiveEnv,
            isSubagent,
            depth + 1,
          ),
        );
        if (blocked !== undefined) return blocked;
      }
    }

    if (FILE_DELETE_COMMANDS.has(name)) {
      const blocked = recordBlock(guardFileDeletion(name, args, usedSudo, state.directory, home));
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "find") {
      const blocked = recordBlock(
        guardFind(args, state.directory ?? cwd, home, effectiveEnv, isSubagent, depth),
      );
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "git") {
      const blocked = recordBlock(guardGit(words, home, effectiveEnv));
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (
      name === "docker" ||
      name === "docker-compose" ||
      name === "podman" ||
      name === "podman-compose"
    ) {
      const blocked = recordBlock(guardContainerRuntime(name, words, effectiveEnv, isSubagent));
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "sqlite3") continue;

    if (
      name === "psql" ||
      name === "mysql" ||
      name === "mongosh" ||
      name === "redis-cli" ||
      name === "dropdb" ||
      name === "createdb"
    ) {
      const blocked = recordBlock(guardDatabaseClient(name, args, effectiveEnv, isSubagent));
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "gh") {
      const blocked = recordBlock(guardGh(args, isSubagent));
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (REMOTE_PROVIDER_CLIS.has(name)) {
      const blocked = recordBlock(guardRemoteProvider(name, args, effectiveEnv, isSubagent));
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "ssh") {
      const blocked = recordBlock(guardSsh(args, isSubagent, depth));
      if (blocked !== undefined) return blocked;
      continue;
    }

    if (name === "rsync") {
      const blocked = recordBlock(guardRsync(args, isSubagent));
      if (blocked !== undefined) return blocked;
    }
  }
  return firstAskBlock;
}

function guardBashCommandInternal(
  command: string,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  isSubagent: boolean,
  depth: number,
): GuardBlock | undefined {
  try {
    return guardBashSegmentsInternal(
      scopedSegments(command, ROOT_SCOPE),
      cwd,
      home,
      env,
      isSubagent,
      depth,
    );
  } catch (error) {
    if (error instanceof ShellNestingLimitError || error instanceof RangeError) {
      return block("Command nesting exceeds guard parser limit.");
    }
    throw error;
  }
}

export function guardBashSegments(
  segments: ReadonlyArray<ScopedSegment>,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  isSubagent = false,
): GuardBlock | undefined {
  return finalizeGuardBlock(
    guardBashSegmentsInternal(segments, cwd, home, env, isSubagent, 0),
    isSubagent,
  );
}

export function guardBashCommand(
  command: string,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  isSubagent = false,
): GuardBlock | undefined {
  return finalizeGuardBlock(
    guardBashCommandInternal(command, cwd, home, env, isSubagent, 0),
    isSubagent,
  );
}

interface EvalToken {
  readonly kind: "ident" | "string" | "template" | "punct" | "other";
  readonly text: string;
}

const EVAL_SUBPROCESS_METHODS: ReadonlySet<string> = new Set([
  "run",
  "Popen",
  "call",
  "check_call",
  "check_output",
]);
const EVAL_EXEC_STR_FUNCS: ReadonlySet<string> = new Set(["exec", "execSync"]);
const EVAL_SPAWN_FUNCS: ReadonlySet<string> = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
]);
const EVAL_FS_RM_NAMES: ReadonlySet<string> = new Set(["rm", "rmSync", "rmdir", "rmdirSync"]);
const EVAL_SINGLE_DELETE_NAMES: ReadonlySet<string> = new Set(["remove", "unlink", "unlinkSync"]);
const EVAL_DANGEROUS_PATH_RE = /^(?:~(?:\/.*)?|\/)$|\$HOME(?![A-Za-z0-9_])|\$\{HOME(?:[}:-]|$)/;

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

function tokenizeEvalCode(code: string): {
  readonly tokens: Array<EvalToken>;
  readonly closeOf: Int32Array;
} {
  const tokens: Array<EvalToken> = [];
  let index = 0;
  const len = code.length;

  while (index < len) {
    const ch = code[index] ?? "";
    const next = code[index + 1];

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      index++;
      continue;
    }

    if (ch === "/" && next === "/") {
      const nl = code.indexOf("\n", index + 2);
      index = nl === -1 ? len : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", index + 2);
      index = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === "#") {
      const prev = tokens.at(-1);
      if (prev === undefined || prev.kind !== "punct" || prev.text !== ".") {
        const nl = code.indexOf("\n", index + 1);
        index = nl === -1 ? len : nl + 1;
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      const triple = code[index + 1] === ch && code[index + 2] === ch;
      if (triple) {
        const opener = ch + ch + ch;
        const end = code.indexOf(opener, index + 3);
        const raw = end === -1 ? code.slice(index + 3) : code.slice(index + 3, end);
        tokens.push({ kind: "string", text: unescapeStringLiteral(raw) });
        index = end === -1 ? len : end + 3;
      } else {
        let cursor = index + 1;
        while (cursor < len) {
          const c = code[cursor];
          if (c === "\\") {
            cursor += 2;
            continue;
          }
          if (c === ch) break;
          cursor++;
        }
        tokens.push({ kind: "string", text: unescapeStringLiteral(code.slice(index + 1, cursor)) });
        index = cursor < len ? cursor + 1 : len;
      }
      continue;
    }

    if (ch === "`") {
      let cursor = index + 1;
      let braceDepth = 0;
      while (cursor < len) {
        const c = code[cursor];
        if (c === "\\") {
          cursor += 2;
          continue;
        }
        if (braceDepth === 0) {
          if (c === "`") break;
          if (c === "$" && code[cursor + 1] === "{") {
            braceDepth = 1;
            cursor += 2;
            continue;
          }
        } else {
          if (c === "{") braceDepth++;
          else if (c === "}") braceDepth--;
        }
        cursor++;
      }
      tokens.push({ kind: "template", text: unescapeStringLiteral(code.slice(index + 1, cursor)) });
      index = cursor < len ? cursor + 1 : len;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = index;
      index++;
      while (index < len && /[A-Za-z0-9_$]/.test(code[index] ?? "")) index++;
      const text = code.slice(start, index);
      if ((code[index] === '"' || code[index] === "'") && /^[rRfFbBuU]{1,2}$/.test(text)) {
        continue;
      }
      tokens.push({ kind: "ident", text });
      continue;
    }

    if ("(){}[],.:;+".includes(ch)) {
      tokens.push({ kind: "punct", text: ch });
      index++;
      continue;
    }

    tokens.push({ kind: "other", text: ch });
    index++;
  }

  const closeOf = new Int32Array(tokens.length);
  closeOf.fill(-1);
  const stack: Array<{ index: number; close: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined || tok.kind !== "punct") continue;
    if (tok.text === "(") stack.push({ index: i, close: ")" });
    else if (tok.text === "[") stack.push({ index: i, close: "]" });
    else if (tok.text === "{") stack.push({ index: i, close: "}" });
    else if (tok.text === ")" || tok.text === "]" || tok.text === "}") {
      while (stack.length > 0) {
        const top = stack.pop();
        if (top !== undefined && top.close === tok.text) {
          closeOf[top.index] = i;
          break;
        }
      }
    }
  }
  return { tokens, closeOf };
}

function splitTopLevelArgs(
  tokens: ReadonlyArray<EvalToken>,
  closeOf: Int32Array,
  openIndex: number,
): Array<{ readonly start: number; readonly end: number }> {
  const closeIndex = closeOf[openIndex] ?? -1;
  const limit = closeIndex >= 0 ? closeIndex : tokens.length;
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  let argStart = openIndex + 1;
  let i = openIndex + 1;
  while (i < limit) {
    const tok = tokens[i];
    if (tok === undefined) break;
    if (tok.kind === "punct" && (tok.text === "(" || tok.text === "[" || tok.text === "{")) {
      const match = closeOf[i] ?? -1;
      if (match < 0) break;
      i = match + 1;
      continue;
    }
    if (tok.kind === "punct" && tok.text === ",") {
      if (i > argStart) ranges.push({ start: argStart, end: i });
      argStart = i + 1;
    } else if (tok.kind === "punct" && tok.text === ";" && closeIndex < 0) {
      break;
    }
    i++;
  }
  if (i > argStart) ranges.push({ start: argStart, end: i });
  return ranges;
}

function extractStringFromRange(
  tokens: ReadonlyArray<EvalToken>,
  start: number,
  end: number,
): string | undefined {
  let out = "";
  let sawAny = false;
  for (let i = start; i < end; i++) {
    const tok = tokens[i];
    if (tok === undefined) break;
    if (tok.kind === "string" || tok.kind === "template") {
      out += tok.text;
      sawAny = true;
    } else if (tok.kind === "punct" && tok.text === "+") {
      continue;
    } else {
      return undefined;
    }
  }
  return sawAny ? out : undefined;
}

function extractStringArrayFromRange(
  tokens: ReadonlyArray<EvalToken>,
  closeOf: Int32Array,
  start: number,
  end: number,
): Array<string> | undefined {
  const first = tokens[start];
  if (first === undefined || first.kind !== "punct" || first.text !== "[") return undefined;
  const closeIdx = closeOf[start] ?? -1;
  if (closeIdx < 0 || closeIdx >= end) return undefined;
  const elements = splitTopLevelArgs(tokens, closeOf, start);
  const words: Array<string> = [];
  for (const el of elements) {
    const str = extractStringFromRange(tokens, el.start, el.end);
    if (str === undefined) return undefined;
    words.push(str);
  }
  return words.length > 0 ? words : undefined;
}

function extractObjectPropertyRange(
  tokens: ReadonlyArray<EvalToken>,
  closeOf: Int32Array,
  objOpen: number,
  propName: string,
): { readonly start: number; readonly end: number } | undefined {
  const entries = splitTopLevelArgs(tokens, closeOf, objOpen);
  for (const entry of entries) {
    const keyTok = tokens[entry.start];
    if (keyTok === undefined) continue;
    const keyMatches =
      (keyTok.kind === "ident" || keyTok.kind === "string") && keyTok.text === propName;
    if (!keyMatches) continue;
    const colon = tokens[entry.start + 1];
    if (colon !== undefined && colon.kind === "punct" && colon.text === ":") {
      return { start: entry.start + 2, end: entry.end };
    }
  }
  return undefined;
}

function isEvalDangerousPathArg(
  tokens: ReadonlyArray<EvalToken>,
  start: number,
  end: number,
): boolean {
  for (let i = start; i < end; i++) {
    const tok = tokens[i];
    if (tok === undefined) break;
    if (
      (tok.kind === "string" || tok.kind === "template") &&
      EVAL_DANGEROUS_PATH_RE.test(tok.text.trim())
    ) {
      return true;
    }
  }
  return false;
}

function optionsMayBeRecursive(
  tokens: ReadonlyArray<EvalToken>,
  closeOf: Int32Array,
  start: number,
  end: number,
): boolean {
  if (start >= end) return false;
  const first = tokens[start];
  if (first === undefined) return false;
  if (first.kind === "ident" && (first.text === "undefined" || first.text === "null")) {
    return false;
  }
  if (first.kind !== "punct" || first.text !== "{") {
    return true;
  }
  const closeIdx = closeOf[start] ?? -1;
  if (closeIdx < 0) return true;
  const props = splitTopLevelArgs(tokens, closeOf, start);
  for (const prop of props) {
    const tok0 = tokens[prop.start];
    if (tok0 === undefined) continue;
    if (
      tok0.kind === "punct" &&
      tok0.text === "." &&
      tokens[prop.start + 1]?.text === "." &&
      tokens[prop.start + 2]?.text === "."
    ) {
      return true;
    }
    if ((tok0.kind === "ident" || tok0.kind === "string") && tok0.text === "recursive") {
      const next = tokens[prop.start + 1];
      if (next === undefined || prop.start + 1 >= prop.end) {
        return true;
      }
      if (next.kind === "punct" && next.text === ":") {
        const val = tokens[prop.start + 2];
        if (
          val === undefined ||
          !(
            (val.kind === "ident" &&
              (val.text === "false" || val.text === "undefined" || val.text === "null")) ||
            (val.kind === "other" && val.text === "0")
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function isCallbackArg(tokens: ReadonlyArray<EvalToken>, start: number, end: number): boolean {
  if (start >= end) return false;
  const first = tokens[start];
  if (first === undefined) return false;
  if (first.kind === "ident" && (first.text === "function" || first.text === "async")) return true;
  for (let i = start; i + 1 < end; i++) {
    if (tokens[i]?.text === "=" && tokens[i + 1]?.text === ">") return true;
  }
  return false;
}

function collectPythonImports(tokens: ReadonlyArray<EvalToken>): {
  readonly subprocessFuncs: Set<string>;
  readonly rmtreeFuncs: Set<string>;
} {
  const subprocessFuncs = new Set<string>();
  const rmtreeFuncs = new Set<string>();
  for (let i = 0; i + 3 < tokens.length; i++) {
    if (
      tokens[i]?.kind !== "ident" ||
      tokens[i]?.text !== "from" ||
      tokens[i + 1]?.kind !== "ident" ||
      tokens[i + 2]?.kind !== "ident" ||
      tokens[i + 2]?.text !== "import"
    ) {
      continue;
    }
    const mod = tokens[i + 1]?.text;
    if (mod !== "subprocess" && mod !== "shutil") continue;
    let cursor = i + 3;
    const hasParen = tokens[cursor]?.kind === "punct" && tokens[cursor]?.text === "(";
    if (hasParen) cursor++;
    while (cursor < tokens.length) {
      const item = tokens[cursor];
      if (item === undefined) break;
      if (hasParen && item.kind === "punct" && item.text === ")") break;
      if (item.kind === "punct" && item.text === ";") break;
      if (item.kind === "punct" && item.text === ",") {
        cursor++;
        continue;
      }
      if (item.kind !== "ident") break;
      const orig = item.text;
      let alias = orig;
      if (
        tokens[cursor + 1]?.kind === "ident" &&
        tokens[cursor + 1]?.text === "as" &&
        tokens[cursor + 2]?.kind === "ident"
      ) {
        alias = tokens[cursor + 2]?.text ?? orig;
        cursor += 3;
      } else {
        cursor++;
      }
      if (mod === "subprocess" && EVAL_SUBPROCESS_METHODS.has(orig)) subprocessFuncs.add(alias);
      if (mod === "shutil" && orig === "rmtree") rmtreeFuncs.add(alias);
      if (!hasParen && tokens[cursor]?.text !== ",") break;
    }
  }
  return { subprocessFuncs, rmtreeFuncs };
}

export function guardEvalCode(
  code: string,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  isSubagent = false,
): GuardBlock | undefined {
  const { tokens, closeOf } = tokenizeEvalCode(code);
  const { subprocessFuncs, rmtreeFuncs } = collectPythonImports(tokens);
  let firstAskBlock: GuardBlock | undefined;

  const recordBlock = (candidate: GuardBlock | undefined): GuardBlock | undefined => {
    if (candidate === undefined) return undefined;
    if (candidate.tier === "hard") return candidate;
    firstAskBlock ??= candidate;
    return undefined;
  };

  const checkCommandString = (cmd: string): GuardBlock | undefined =>
    recordBlock(guardBashCommand(cmd, cwd, home, env, isSubagent));

  const checkCommandWords = (words: ReadonlyArray<string>): GuardBlock | undefined =>
    recordBlock(
      guardBashSegments(
        [{ words: [...words], background: false, scope: ROOT_SCOPE, setupKnown: true }],
        cwd,
        home,
        env,
        isSubagent,
      ),
    );

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined || tok.kind !== "ident") continue;

    const prev = tokens[i - 1];
    const prev2 = tokens[i - 2];
    const next = tokens[i + 1];
    const afterDot = prev !== undefined && prev.kind === "punct" && prev.text === ".";
    const receiver =
      afterDot && prev2 !== undefined && prev2.kind === "ident" ? prev2.text : undefined;

    if (
      (tok.text === "rmtree" && receiver === "shutil") ||
      (!afterDot &&
        rmtreeFuncs.has(tok.text) &&
        next !== undefined &&
        next.kind === "punct" &&
        next.text === "(")
    ) {
      return block("Do not delete directories recursively with shutil.rmtree.");
    }
    if (
      tok.text === "removedirs" &&
      receiver === "os" &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      return block("Do not delete directories recursively with os.removedirs.");
    }
    if (
      (tok.text === "rimraf" || tok.text === "rimrafSync") &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      return block("Do not delete directories recursively with rimraf.");
    }

    if (
      (!afterDot && (tok.text === "sh" || tok.text === "$")) ||
      (receiver === "Bun" && tok.text === "$")
    ) {
      if (next !== undefined && next.kind === "template") {
        const blocked = checkCommandString(next.text);
        if (blocked !== undefined) return blocked;
        continue;
      }
      if (next !== undefined && next.kind === "punct" && next.text === "(") {
        const args = splitTopLevelArgs(tokens, closeOf, i + 1);
        const firstArg = args[0];
        if (firstArg !== undefined) {
          const str = extractStringFromRange(tokens, firstArg.start, firstArg.end);
          if (str !== undefined) {
            const blocked = checkCommandString(str);
            if (blocked !== undefined) return blocked;
          }
        }
        continue;
      }
    }

    if (
      ((receiver === "subprocess" && EVAL_SUBPROCESS_METHODS.has(tok.text)) ||
        (!afterDot && subprocessFuncs.has(tok.text))) &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      const args = splitTopLevelArgs(tokens, closeOf, i + 1);
      const firstArg = args[0];
      if (firstArg !== undefined) {
        const str = extractStringFromRange(tokens, firstArg.start, firstArg.end);
        if (str !== undefined) {
          const blocked = checkCommandString(str);
          if (blocked !== undefined) return blocked;
        } else {
          const arr = extractStringArrayFromRange(tokens, closeOf, firstArg.start, firstArg.end);
          if (arr !== undefined) {
            const blocked = checkCommandWords(arr);
            if (blocked !== undefined) return blocked;
          }
        }
      }
      continue;
    }

    if (
      receiver === "os" &&
      (tok.text === "system" || tok.text === "popen") &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      const args = splitTopLevelArgs(tokens, closeOf, i + 1);
      const firstArg = args[0];
      if (firstArg !== undefined) {
        const str = extractStringFromRange(tokens, firstArg.start, firstArg.end);
        if (str !== undefined) {
          const blocked = checkCommandString(str);
          if (blocked !== undefined) return blocked;
        }
      }
      continue;
    }

    if (
      receiver === "Bun" &&
      (tok.text === "spawn" || tok.text === "spawnSync") &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      const args = splitTopLevelArgs(tokens, closeOf, i + 1);
      const firstArg = args[0];
      if (firstArg !== undefined) {
        const arr = extractStringArrayFromRange(tokens, closeOf, firstArg.start, firstArg.end);
        if (arr !== undefined) {
          const blocked = checkCommandWords(arr);
          if (blocked !== undefined) return blocked;
        } else if (
          tokens[firstArg.start]?.kind === "punct" &&
          tokens[firstArg.start]?.text === "{"
        ) {
          const cmdProp = extractObjectPropertyRange(tokens, closeOf, firstArg.start, "cmd");
          if (cmdProp !== undefined) {
            const cmdArr = extractStringArrayFromRange(tokens, closeOf, cmdProp.start, cmdProp.end);
            if (cmdArr !== undefined) {
              const blocked = checkCommandWords(cmdArr);
              if (blocked !== undefined) return blocked;
            }
          }
        }
      }
      continue;
    }

    if (
      EVAL_EXEC_STR_FUNCS.has(tok.text) &&
      (tok.text === "execSync" ||
        !afterDot ||
        receiver === "child_process" ||
        receiver === "cp" ||
        receiver === "childProcess") &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      const args = splitTopLevelArgs(tokens, closeOf, i + 1);
      const firstArg = args[0];
      if (firstArg !== undefined) {
        const str = extractStringFromRange(tokens, firstArg.start, firstArg.end);
        if (str !== undefined) {
          const blocked = checkCommandString(str);
          if (blocked !== undefined) return blocked;
        }
      }
      continue;
    }

    if (
      EVAL_SPAWN_FUNCS.has(tok.text) &&
      receiver !== "Bun" &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      const args = splitTopLevelArgs(tokens, closeOf, i + 1);
      const firstArg = args[0];
      const secondArg = args[1];
      if (firstArg !== undefined) {
        const cmdStr = extractStringFromRange(tokens, firstArg.start, firstArg.end);
        if (cmdStr !== undefined) {
          const argArr =
            secondArg !== undefined
              ? extractStringArrayFromRange(tokens, closeOf, secondArg.start, secondArg.end)
              : undefined;
          const blocked =
            argArr !== undefined
              ? checkCommandWords([cmdStr, ...argArr])
              : checkCommandString(cmdStr);
          if (blocked !== undefined) return blocked;
        }
      }
      continue;
    }

    if (
      afterDot &&
      tok.text === "bash" &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      const args = splitTopLevelArgs(tokens, closeOf, i + 1);
      const firstArg = args[0];
      if (
        firstArg !== undefined &&
        tokens[firstArg.start]?.kind === "punct" &&
        tokens[firstArg.start]?.text === "{"
      ) {
        const cmdProp = extractObjectPropertyRange(tokens, closeOf, firstArg.start, "command");
        if (cmdProp !== undefined) {
          const cmdStr = extractStringFromRange(tokens, cmdProp.start, cmdProp.end);
          if (cmdStr !== undefined) {
            const blocked = checkCommandString(cmdStr);
            if (blocked !== undefined) return blocked;
          }
        }
      }
      continue;
    }

    if (
      EVAL_FS_RM_NAMES.has(tok.text) &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "(" &&
      (!afterDot || receiver === "fs" || receiver === "promises" || receiver === "os")
    ) {
      const args = splitTopLevelArgs(tokens, closeOf, i + 1);
      const firstArg = args[0];
      const secondArg = args[1];
      if (firstArg !== undefined && isEvalDangerousPathArg(tokens, firstArg.start, firstArg.end)) {
        return block("Do not target ~, $HOME, or / in file deletion calls.");
      }
      if (secondArg !== undefined) {
        const secondIsObject =
          tokens[secondArg.start]?.kind === "punct" && tokens[secondArg.start]?.text === "{";
        const isCallbackOnlyForm =
          receiver === "fs" &&
          (tok.text === "rm" || tok.text === "rmdir") &&
          args.length === 2 &&
          !secondIsObject;
        if (
          !isCallbackOnlyForm &&
          !isCallbackArg(tokens, secondArg.start, secondArg.end) &&
          optionsMayBeRecursive(tokens, closeOf, secondArg.start, secondArg.end)
        ) {
          return block("Do not delete directories recursively with recursive options.");
        }
      }
      continue;
    }

    if (
      EVAL_SINGLE_DELETE_NAMES.has(tok.text) &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      const args = splitTopLevelArgs(tokens, closeOf, i + 1);
      const firstArg = args[0];
      if (firstArg !== undefined && isEvalDangerousPathArg(tokens, firstArg.start, firstArg.end)) {
        return block("Do not target ~, $HOME, or / in file deletion calls.");
      }
      continue;
    }

    if (
      receiver === "Bun" &&
      tok.text === "file" &&
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      const closeParen = closeOf[i + 1] ?? -1;
      if (
        closeParen >= 0 &&
        tokens[closeParen + 1]?.kind === "punct" &&
        tokens[closeParen + 1]?.text === "." &&
        tokens[closeParen + 2]?.kind === "ident" &&
        tokens[closeParen + 2]?.text === "delete"
      ) {
        const args = splitTopLevelArgs(tokens, closeOf, i + 1);
        const firstArg = args[0];
        if (
          firstArg !== undefined &&
          isEvalDangerousPathArg(tokens, firstArg.start, firstArg.end)
        ) {
          return block("Do not target ~, $HOME, or / in file deletion calls.");
        }
      }
    }
  }

  return finalizeGuardBlock(firstAskBlock, isSubagent);
}

export interface AskPromptEntry {
  readonly names: ReadonlyArray<string>;
  readonly ids: ReadonlyArray<string>;
  readonly prompt: string;
}

const ASK_RETRY_HINT = "Ask through the ask tool with the question `Run <command>?`, then retry.";

function finalizeGuardBlock(
  result: GuardBlock | undefined,
  isSubagent: boolean,
): GuardBlock | undefined {
  if (result === undefined || result.tier !== "ask" || isSubagent) return result;
  if (result.reason.includes(ASK_RETRY_HINT)) return result;
  return {
    block: true,
    reason: `${result.reason} ${ASK_RETRY_HINT}`,
    tier: result.tier,
  };
}

const ASK_REJECT_WORDS_RE =
  /\b(?:no|nope|nah|not|don['’]?t|won['’]?t|can['’]?t|cannot|wouldn['’]?t|shouldn['’]?t|couldn['’]?t|never|instead|only|hold|wait|later|maybe|unsure|stop|cancel(?:led|ed)?|abort(?:ed)?|reject(?:ed)?|deny|denied|skip(?:ped)?|keep|leave|decline(?:d)?|refuse(?:d)?|negative|except|but|first|before|after|unless)\b/i;
const ASK_STRICT_AFFIRMATIVE_RE =
  /^(?:yes|y|allow|approve|approved|proceed|confirm|confirmed|ok|okay|go\s+ahead|do\s+it|run\s+it|sim|pode\s+rodar)(?:[\s,]+(?:allow|approve|proceed|confirm|go\s+ahead|do\s+it|run\s+it|please|now|once))?[.!]?$/i;
const ASK_AFFIRMATIVE_CMD_PREFIX_RE =
  /^(?:yes|y|allow|approve|approved|proceed|confirm|confirmed|ok|okay|go\s+ahead|sim|pode\s+rodar)(?:[\s,:]+(?:and\s+)?(?:run|execute|allow|approve|proceed\s+with|confirm|with))?[\s,:]+/i;
const ASK_ABORT_CONTENT_RE =
  /\b(?:timed\s+out|no\s+answer\s+before\s+the\s+timeout|ask\s+interrupted\s+by\s+message|cancelled\s+by\s+the\s+user|was\s+cancelled)\b/i;

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&nbsp;", " ");
}

function stripHtmlTags(text: string): string {
  return decodeHtmlEntities(text.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeCommandText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function collectControlRefs(fragment: string, names: Set<string>, ids: Set<string>): void {
  for (const tagMatch of fragment.matchAll(
    /<(?:fieldset|input|select|textarea|card|booldeck)\b([^>]*)>/gi,
  )) {
    const attrs = tagMatch[1] ?? "";
    for (const attrMatch of attrs.matchAll(
      /\b(name|fieldid|data-field-id|id)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi,
    )) {
      const attrName = (attrMatch[1] ?? "").toLowerCase();
      const value = (attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "").trim();
      if (value === "") continue;
      if (attrName === "id") ids.add(value);
      else names.add(value);
    }
  }
}

function extractFieldsetPromptText(fieldsetHtml: string): string {
  const legends = [...fieldsetHtml.matchAll(/<legend\b[^>]*>([\s\S]*?)<\/legend>/gi)];
  if (legends.length === 1) {
    const legendText = stripHtmlTags(legends[0]?.[1] ?? "");
    if (legendText !== "") return legendText;
  }
  const withoutOptions = fieldsetHtml
    .replace(/<option\b[^>]*>[\s\S]*?<\/option>/gi, " ")
    .replace(/<label\b[^>]*>[\s\S]*?<\/label>/gi, " ");
  const promptOnly = stripHtmlTags(withoutOptions);
  if (promptOnly !== "") return promptOnly;
  return stripHtmlTags(fieldsetHtml);
}

function extractHtmlPromptEntries(html: string): Array<AskPromptEntry> {
  const entries: Array<AskPromptEntry> = [];
  let sawFieldset = false;
  for (const match of html.matchAll(/<fieldset\b[^>]*>([\s\S]*?)<\/fieldset>/gi)) {
    sawFieldset = true;
    const full = match[0];
    const body = match[1] ?? "";
    const names = new Set<string>();
    const ids = new Set<string>();
    collectControlRefs(full, names, ids);
    if (names.size <= 1) {
      entries.push({ names: [...names], ids: [...ids], prompt: extractFieldsetPromptText(body) });
    }
  }
  if (sawFieldset) return entries;

  let sawCard = false;
  for (const match of html.matchAll(/<card\b[^>]*>([\s\S]*?)<\/card>/gi)) {
    sawCard = true;
    const full = match[0];
    const body = match[1] ?? "";
    const names = new Set<string>();
    const ids = new Set<string>();
    collectControlRefs(full, names, ids);
    if (names.size <= 1) {
      entries.push({ names: [...names], ids: [...ids], prompt: stripHtmlTags(body) });
    }
  }
  if (sawCard) return entries;

  const names = new Set<string>();
  const ids = new Set<string>();
  collectControlRefs(html, names, ids);
  if (names.size <= 1) {
    const prompt = extractFieldsetPromptText(html);
    if (prompt !== "") {
      entries.push({ names: [...names], ids: [...ids], prompt });
    }
  }
  return entries;
}

export function extractAskPromptEntries(input: unknown): ReadonlyArray<AskPromptEntry> {
  if (typeof input === "string") return extractHtmlPromptEntries(input);
  if (!isPlainRecord(input)) return [];
  const entries: Array<AskPromptEntry> = [];
  if (typeof input["html"] === "string") {
    entries.push(...extractHtmlPromptEntries(input["html"]));
  }
  const questions = input["questions"];
  if (Array.isArray(questions)) {
    for (const item of questions) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed !== "") entries.push({ names: [], ids: [], prompt: trimmed });
      } else if (isPlainRecord(item)) {
        const names: Array<string> = [];
        const ids: Array<string> = [];
        for (const key of ["fieldId", "name"] as const) {
          if (typeof item[key] === "string" && item[key].trim() !== "") {
            names.push(item[key].trim());
          }
        }
        if (typeof item["id"] === "string" && item["id"].trim() !== "") {
          ids.push(item["id"].trim());
        }
        let prompt = "";
        for (const key of ["question", "prompt", "label", "header"] as const) {
          if (typeof item[key] === "string" && item[key].trim() !== "") {
            prompt = normalizeCommandText(item[key]);
            break;
          }
        }
        entries.push({ names, ids, prompt });
      }
    }
  }
  if (entries.length === 0) {
    for (const key of ["question", "prompt", "message"] as const) {
      if (typeof input[key] === "string" && input[key].trim() !== "") {
        entries.push({ names: [], ids: [], prompt: normalizeCommandText(input[key]) });
        break;
      }
    }
  }
  return entries;
}

const ASK_QUESTION_LEAD_IN_RE = /^(?:run|execute|allow|approve|confirm|proceed\s+with)\s+/i;

function matchesExactOrWrappedCommand(candidate: string, normalizedCommand: string): boolean {
  if (normalizedCommand === "" || candidate === "") return false;
  if (candidate === normalizedCommand) return true;
  for (const quote of ["`", '"', "'"] as const) {
    if (
      candidate.length >= 2 &&
      candidate.startsWith(quote) &&
      candidate.endsWith(quote) &&
      candidate.slice(1, -1).trim() === normalizedCommand
    ) {
      return true;
    }
  }
  return false;
}

function stripOptionalTrailingPunctuation(text: string): string {
  if (text.endsWith("?") || text.endsWith("!")) {
    return text.slice(0, -1).trim();
  }
  if (
    text.endsWith(".") &&
    !text.endsWith("..") &&
    text.length >= 2 &&
    !/\s/.test(text[text.length - 2] ?? "")
  ) {
    return text.slice(0, -1).trim();
  }
  return text;
}

function matchesExactCommandQuestion(questionText: string, normalizedCommand: string): boolean {
  if (normalizedCommand === "") return false;
  const normalized = normalizeCommandText(questionText);
  if (normalized === "") return false;
  const candidates = [normalized];
  const withoutLeadIn = normalized.replace(ASK_QUESTION_LEAD_IN_RE, "").trim();
  if (withoutLeadIn !== "" && withoutLeadIn !== normalized) {
    candidates.push(withoutLeadIn);
  }
  for (const candidate of candidates) {
    if (matchesExactOrWrappedCommand(candidate, normalizedCommand)) return true;
    const withoutPunctuation = stripOptionalTrailingPunctuation(candidate);
    if (
      withoutPunctuation !== candidate &&
      matchesExactOrWrappedCommand(withoutPunctuation, normalizedCommand)
    ) {
      return true;
    }
  }
  return false;
}

function matchesExactCommandPayload(rest: string, normalizedCommand: string): boolean {
  if (matchesExactOrWrappedCommand(rest, normalizedCommand)) return true;
  const trimmedPunc = stripOptionalTrailingPunctuation(rest);
  return trimmedPunc !== rest && matchesExactOrWrappedCommand(trimmedPunc, normalizedCommand);
}

function isStrictAffirmativeAnswer(rawAnswer: string, normalizedCommand: string): boolean {
  const stripped = rawAnswer
    .replace(/^\s*other:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped === "") return false;
  const prefixMatch = ASK_AFFIRMATIVE_CMD_PREFIX_RE.exec(stripped);
  if (prefixMatch !== null) {
    const prefix = prefixMatch[0];
    const rest = stripped.slice(prefix.length).trim();
    if (!ASK_REJECT_WORDS_RE.test(prefix) && matchesExactCommandPayload(rest, normalizedCommand)) {
      return true;
    }
  }
  if (ASK_REJECT_WORDS_RE.test(stripped)) return false;
  return ASK_STRICT_AFFIRMATIVE_RE.test(stripped);
}

function extractAnswerValueText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    const items = value
      .map((entry) => extractAnswerValueText(entry))
      .filter((entry) => entry !== "");
    return items.join(" ").trim();
  }
  return "";
}

function extractStructuredEntryAnswer(entry: Readonly<Record<string, unknown>>): string {
  for (const key of ["answer", "selected", "value", "label", "text"] as const) {
    if (Object.hasOwn(entry, key)) {
      return extractAnswerValueText(entry[key]);
    }
  }
  return "";
}

function extractContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: Array<string> = [];
  for (const item of content) {
    if (isPlainRecord(item) && item["type"] === "text" && typeof item["text"] === "string") {
      parts.push(item["text"]);
    }
  }
  return parts.join("\n").trim();
}

function matchPromptEntry(
  promptEntries: ReadonlyArray<AskPromptEntry>,
  keys: ReadonlyArray<string>,
  index: number,
  totalAnswers: number,
): AskPromptEntry | undefined {
  if (promptEntries.length === 0) return undefined;
  if (keys.length > 0) {
    const byName = promptEntries.find((entry) => keys.some((key) => entry.names.includes(key)));
    if (byName !== undefined) return byName;
    const byId = promptEntries.find((entry) => keys.some((key) => entry.ids.includes(key)));
    if (byId !== undefined) return byId;
  }
  const candidate =
    promptEntries.length === totalAnswers
      ? promptEntries[index]
      : promptEntries.length === 1 && totalAnswers === 1
        ? promptEntries[0]
        : undefined;
  if (candidate === undefined) return undefined;
  if (keys.length > 0 && candidate.names.length > 0) return undefined;
  return candidate;
}

function extractNoteKeys(note: Readonly<Record<string, unknown>>): Array<string> {
  const keys: Array<string> = [];
  for (const key of ["fieldId", "name", "id"] as const) {
    if (typeof note[key] === "string" && note[key].trim() !== "") {
      keys.push(note[key].trim());
    }
  }
  return keys;
}

function extractNoteText(note: Readonly<Record<string, unknown>>): string {
  for (const key of ["text", "note"] as const) {
    if (typeof note[key] === "string" && note[key].trim() !== "") {
      return note[key].trim();
    }
  }
  return "";
}

function noteAppliesToEntry(
  note: Readonly<Record<string, unknown>>,
  entry: AskEvaluatedEntry,
  totalEntries: number,
): boolean {
  const noteKeys = extractNoteKeys(note);
  if (noteKeys.length > 0 && entry.keys.length > 0) {
    return noteKeys.some((key) => entry.keys.includes(key));
  }
  const noteQuestion = typeof note["question"] === "string" ? note["question"].trim() : "";
  if (noteQuestion !== "" && entry.prompt !== "") {
    return normalizeCommandText(entry.prompt) === normalizeCommandText(noteQuestion);
  }
  const noteOption =
    typeof note["option"] === "string"
      ? note["option"].trim()
      : typeof note["label"] === "string"
        ? note["label"].trim()
        : typeof note["value"] === "string"
          ? note["value"].trim()
          : "";
  if (noteOption !== "" && entry.answer !== "") {
    return (
      normalizeCommandText(entry.answer).toLowerCase() ===
      normalizeCommandText(noteOption).toLowerCase()
    );
  }
  if (noteKeys.length === 0 && noteQuestion === "") {
    return true;
  }
  return totalEntries === 1;
}

function contentOptionNotesValid(
  optionNotesText: string,
  matching: ReadonlyArray<AskEvaluatedEntry>,
  evaluated: ReadonlyArray<AskEvaluatedEntry>,
  normalizedCommand: string,
): boolean {
  const allKnownKeys = new Set(evaluated.flatMap((entry) => entry.keys));
  const lines = optionNotesText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  for (const rawLine of lines) {
    const line = rawLine.replace(/^[-*]\s+/, "");
    const colon = line.indexOf(":");
    if (colon > 0) {
      const head = line.slice(0, colon).trim();
      const noteText = line.slice(colon + 1).trim();
      if (noteText === "") continue;
      const headKey = head.replace(/\s*\([^)]*\)\s*$/, "").trim();
      const belongsToOtherEntry =
        allKnownKeys.has(headKey) && !matching.some((entry) => entry.keys.includes(headKey));
      if (belongsToOtherEntry) continue;
      if (!isStrictAffirmativeAnswer(noteText, normalizedCommand)) return false;
    } else if (!isStrictAffirmativeAnswer(line, normalizedCommand)) {
      return false;
    }
  }
  return true;
}

interface AskEvaluatedEntry {
  readonly keys: ReadonlyArray<string>;
  readonly prompt: string;
  readonly answer: string;
  readonly note: string;
  readonly blockedByFlag: boolean;
}

export function isAskApprovalValid(
  pendingCommand: string,
  recordedPromptEntries: ReadonlyArray<AskPromptEntry> | undefined,
  event: {
    readonly isError?: unknown;
    readonly details?: unknown;
    readonly content?: unknown;
    readonly input?: unknown;
  },
): boolean {
  const normalizedCommand = normalizeCommandText(pendingCommand);
  if (normalizedCommand === "") return false;
  if (Object.is(event.isError, true)) return false;

  const contentText = extractContentText(event.content);
  if (ASK_ABORT_CONTENT_RE.test(contentText)) return false;

  const details = isPlainRecord(event.details) ? event.details : undefined;
  if (details !== undefined) {
    if (
      details["timedOut"] === true ||
      details["cancelled"] === true ||
      details["canceled"] === true ||
      details["aborted"] === true ||
      details["interrupted"] === true
    ) {
      return false;
    }
  }

  const inputEntries = extractAskPromptEntries(event.input);
  const promptEntries = inputEntries.length > 0 ? inputEntries : (recordedPromptEntries ?? []);
  const evaluated: Array<AskEvaluatedEntry> = [];
  let sawStructured = false;
  let contentOptionNotes = "";

  if (details !== undefined) {
    for (const listKey of ["answers", "results"] as const) {
      const list = details[listKey];
      if (!Array.isArray(list)) continue;
      sawStructured = true;
      if (list.length === 0) return false;
      for (const [index, entry] of list.entries()) {
        if (!isPlainRecord(entry)) return false;
        if (
          entry["timedOut"] === true ||
          entry["cancelled"] === true ||
          entry["canceled"] === true
        ) {
          return false;
        }
        const blockedByFlag = entry["skipped"] === true || entry["answered"] === false;
        const keys: Array<string> = [];
        for (const key of ["fieldId", "name", "id"] as const) {
          if (typeof entry[key] === "string" && entry[key].trim() !== "") {
            keys.push(entry[key].trim());
          }
        }
        const entryAnswer = extractStructuredEntryAnswer(entry);
        const entryNote = typeof entry["note"] === "string" ? entry["note"].trim() : "";
        let entryQuestion = "";
        for (const key of ["question", "prompt", "label"] as const) {
          if (typeof entry[key] === "string" && entry[key].trim() !== "") {
            entryQuestion = entry[key].trim();
            break;
          }
        }
        const resolvedPrompt =
          entryQuestion !== ""
            ? entryQuestion
            : (matchPromptEntry(promptEntries, keys, index, list.length)?.prompt ?? "");
        evaluated.push({
          keys,
          prompt: resolvedPrompt,
          answer: entryAnswer,
          note: entryNote,
          blockedByFlag,
        });
      }
    }
  }

  if (!sawStructured) {
    const trimmedContent = contentText.trim();
    const jsonMatch = /^User answers:\s*(\{[\s\S]*\})(?:\s+Option notes:\s*([\s\S]*))?$/i.exec(
      trimmedContent,
    );
    if (jsonMatch?.[1] !== undefined) {
      contentOptionNotes = jsonMatch[2]?.trim() ?? "";
      try {
        const parsed: unknown = JSON.parse(jsonMatch[1]);
        if (!isPlainRecord(parsed)) return false;
        const pairs = Object.entries(parsed);
        if (pairs.length === 0) return false;
        for (const [index, [key, value]] of pairs.entries()) {
          const matchedPrompt = matchPromptEntry(promptEntries, [key], index, pairs.length);
          evaluated.push({
            keys: [key],
            prompt: matchedPrompt?.prompt ?? "",
            answer: extractAnswerValueText(value),
            note: "",
            blockedByFlag: false,
          });
        }
      } catch {
        return false;
      }
    } else if (promptEntries.length === 1 && trimmedContent !== "") {
      const single = promptEntries[0];
      if (single !== undefined) {
        evaluated.push({
          keys: [...single.names, ...single.ids],
          prompt: single.prompt,
          answer: trimmedContent,
          note: "",
          blockedByFlag: false,
        });
      }
    }
  }

  const matching = evaluated.filter((entry) =>
    matchesExactCommandQuestion(entry.prompt, normalizedCommand),
  );
  if (matching.length === 0) return false;

  const notes = details?.["notes"];
  if (Array.isArray(notes)) {
    for (const note of notes) {
      if (typeof note === "string") {
        const noteText = note.trim();
        if (noteText !== "" && !isStrictAffirmativeAnswer(noteText, normalizedCommand)) {
          return false;
        }
        continue;
      }
      if (!isPlainRecord(note) || note["unchosen"] === true) continue;
      const noteText = extractNoteText(note);
      if (noteText === "") continue;
      if (
        matching.some((entry) => noteAppliesToEntry(note, entry, evaluated.length)) &&
        !isStrictAffirmativeAnswer(noteText, normalizedCommand)
      ) {
        return false;
      }
    }
  } else if (isPlainRecord(notes)) {
    for (const [key, value] of Object.entries(notes)) {
      const noteText = extractAnswerValueText(value);
      if (noteText === "") continue;
      const applies = matching.some(
        (entry) => entry.keys.includes(key) || (entry.keys.length === 0 && evaluated.length === 1),
      );
      if (applies && !isStrictAffirmativeAnswer(noteText, normalizedCommand)) {
        return false;
      }
    }
  }

  if (
    !sawStructured &&
    contentOptionNotes !== "" &&
    !contentOptionNotesValid(contentOptionNotes, matching, evaluated, normalizedCommand)
  ) {
    return false;
  }

  return matching.every(
    (entry) =>
      !entry.blockedByFlag &&
      isStrictAffirmativeAnswer(entry.answer, normalizedCommand) &&
      (entry.note === "" || isStrictAffirmativeAnswer(entry.note, normalizedCommand)),
  );
}
