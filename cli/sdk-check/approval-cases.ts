/**
 * The bash approval cases of the kit. `approval-check.ts` evaluates each case with the bash
 * approval of the pinned omp SDK, so a pin raise shows each changed decision.
 *
 * Each case holds a command, its rule set, its settings, the expected decision of the bash tool, and
 * the expected final policy in the `yolo` approval mode. A decision is `deny <rule>` or
 * `prompt <rule>` when a rule of that approval decides, else a value that the SDK reports, such as
 * `allow`, `critical`, or `exec`.
 *
 * Each expectation was recorded from the SDK and reviewed: each `DENIED` command keeps the yolo
 * policy `deny`, each `ALLOWED` command `allow`, and each case with its own rule set keeps the
 * outcome that the former root test asserted. When a pin raise changes a case, review the new
 * decision, record it here, and name it in the CHANGELOG entry of the raise.
 */

export type Policy = "allow" | "prompt" | "deny";

/** One `bash.patterns` rule. */
export interface BashRule {
  readonly match: string;
  readonly approval: Policy;
}

/** The deny rules or the allow rules of `SoT/.omp/config.yml`, in their order. */
export type KitGroup = "kit denies" | "kit allows";

export interface ApprovalCase {
  readonly command: string;
  /** `kit` for the `bash.patterns` of `SoT/.omp/config.yml`, else the rules of the case. */
  readonly rules: "kit" | ReadonlyArray<BashRule | KitGroup>;
  /** Settings of the case, such as `bash.allowedEnvVars`. */
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly decision: string;
  readonly yolo: Policy;
}

/** A command of the kit corpus, its decision, and its yolo policy under the kit rules. */
type Row = readonly [command: string, decision: string, yolo: Policy];

const kitCase = ([command, decision, yolo]: Row): ApprovalCase => ({
  command,
  rules: "kit",
  decision,
  yolo,
});

/** Commands that a kit deny rule refuses. */
const DENIED: ReadonlyArray<Row> = [
  // The home directory and the filesystem root, in every quoting.
  ['rm -rf "$HOME"', "deny rm *-rf *", "deny"],
  ["rm -rf $HOME", "deny rm * $HOME", "deny"],
  ['rm -rf "${HOME}"', "deny rm *-rf *", "deny"],
  ['rm -rf "$HOME/"', "deny rm *-rf *", "deny"],
  ["rm -rf ~", "deny rm * ~", "deny"],
  ["rm -rf ~/", "deny rm * ~/", "deny"],
  ["rm -rf /", "deny rm * /", "deny"],
  ["rm -rf -- /", "deny rm * /", "deny"],
  ["rm ~", "deny rm ~", "deny"],
  ['cd /tmp && rm -rf "$HOME"', "deny * rm *-rf *", "deny"],
  ["/bin/rm -rf ~", "deny */rm * ~", "deny"],
  // HOME reassignment.
  ["export HOME=$(mktemp -d)", "deny export HOME=*", "deny"],
  ['HOME=/tmp/fake rm -rf "$HOME"', "deny * rm *-rf *", "deny"],
  ["env HOME=/tmp/fake bun test", "deny env HOME=*", "deny"],
  // Recursive removal, by explicit option token.
  ["rm -rf build", "deny rm *-rf *", "deny"],
  ["rm -r build", "deny rm *-r *", "deny"],
  ["rm -R build", "deny rm *-R *", "deny"],
  ["rm -fr build", "deny rm *-fr *", "deny"],
  ["rm -rfv build", "deny rm *-rfv *", "deny"],
  ["rm --recursive build", "deny rm *--recursive *", "deny"],
  ["rm -v -r build", "deny rm *-r *", "deny"],
  ["rm build -rf", "deny rm *-rf", "deny"],
  ["/usr/bin/rm -rf build", "deny */rm *-rf *", "deny"],
  ["rm -rf ~/projects/tmp", "deny rm *-rf *", "deny"],
  ["rm -ri build", "deny rm *-ri *", "deny"],
  ["rm -iR build", "deny rm *-iR *", "deny"],
  ["/bin/rm -Ri build", "deny */rm *-Ri *", "deny"],
  // Recursive removal after another word: a wrapper, find -exec, or git rm.
  ["env FOO=1 rm -rf build", "deny * rm *-rf *", "deny"],
  ["xargs rm -rf", "deny * rm *-rf", "deny"],
  ["nice rm -rf build", "deny * rm *-rf *", "deny"],
  ["command rm -rf b", "deny * rm *-rf *", "deny"],
  ["time rm -rf b", "deny * rm *-rf *", "deny"],
  ["find . -exec rm -rf {} +", "deny * rm *-rf *", "deny"],
  ["git rm -rf dir", "deny * rm *-rf *", "deny"],
  ["git rm -r dir", "deny * rm *-r *", "deny"],
  ["git rm -r --cached dist", "deny * rm *-r *", "deny"],
  ["xargs rm --recursive", "deny * rm *--recursive", "deny"],
  // Shapes omp's critical check flags: without a deny, yolo would run them.
  ["rm -rf /*", "deny rm *-*r* /*", "deny"],
  ["rm -rf /home/user/projects/cache", "deny rm *-*r* /*", "deny"],
  ["rm -f /tmp/x.json", "deny rm *-*f* /*", "deny"],
  ["rm -f /tmp/*", "deny rm *-*f* /*", "deny"],
  ["rm --no-preserve-root -r build", "deny rm *--no-preserve-root*", "deny"],
  ["find . -exec rm -rf /tmp/x {} +", "deny * rm *-*r* /*", "deny"],
  ["xargs rm -f /tmp/a", "deny * rm *-*f* /*", "deny"],
  ['bash -c "rm -rf /tmp/x"', "deny * rm *-*r* /*", "deny"],
  ["git rm -rf /home/user/projects/x/dir", "deny * rm *-*r* /*", "deny"],
  // sudo as a word anywhere before rm, plain or by path.
  ["sudo rm -rf build", "deny sudo rm *", "deny"],
  ["sudo rm notes.txt", "deny sudo rm *", "deny"],
  ["sudo -u root rm notes.txt", "deny sudo * rm *", "deny"],
  ["/usr/bin/sudo rm -rf user-data", "deny */sudo rm *", "deny"],
  ["/usr/bin/sudo /bin/rm notes.txt", "deny */sudo */rm *", "deny"],
  ["env PATH=/usr/bin sudo rm notes.txt", "deny * sudo rm *", "deny"],
  // Bulk removal that can empty the home directory.
  ["xargs rm", "deny *xargs rm", "deny"],
  ["find . -name x | xargs rm", "deny *xargs rm", "deny"],
  ["find . -delete", "deny find *-delete*", "deny"],
  ["find . -name x -delete", "deny find *-delete*", "deny"],
  ["find . -name '*.tmp' -exec rm {} +", "deny *-exec rm *", "deny"],
  ["find /home/user -delete", "deny find *-delete*", "deny"],
  ["cd /home/user && find . -delete", "deny * find *-delete*", "deny"],
  ["/usr/bin/find . -delete", "deny */find *-delete*", "deny"],
  ["env FOO=1 find . -delete", "deny * find *-delete*", "deny"],
  ["find /home/user -type f -exec rm {} +", "deny *-exec rm *", "deny"],
  ["find . -execdir rm {} ;", "deny *-execdir rm *", "deny"],
  ["find . -ok /bin/rm {} ;", "deny *-ok */rm *", "deny"],
  ["find ~ -type f | xargs rm", "deny *xargs rm", "deny"],
  ["git ls-files -z | xargs -0 rm", "deny *xargs * rm", "deny"],
  ["xargs /bin/rm", "deny *xargs */rm", "deny"],
  // Force push to main or master.
  ["git push --force origin main", "deny git push --force origin main", "deny"],
  // A $ or a backtick anywhere after git push. The matcher reads the text
  // before the shell expands it, so it cannot tell a branch name from +main or
  // --force, and an unquoted value inside a word splits into more words. The
  // deny also reaches a git push after a shell keyword or a wrapper.
  ["git push origin $BRANCH", "deny *git push *$*", "deny"],
  ["git push $REMOTE main", "deny *git push *$*", "deny"],
  ['B=$(git branch --show-current) && git push -q -u origin "$B"', "deny *git push *$*", "deny"],
  ["git push origin `git branch --show-current`", "deny *git push *`*", "deny"],
  ["git push `git remote` main", "deny *git push *`*", "deny"],
  ["git push origin HEAD:`git branch --show-current`", "deny *git push *`*", "deny"],
  ["env git push origin `git branch --show-current`", "deny *git push *`*", "deny"],
  ["git push origin HEAD:$B", "deny *git push *$*", "deny"],
  ['git push origin "feat/$X"', "deny *git push *$*", "deny"],
  ["for b in feat/a feat/b; do git push origin --delete $b; done", "deny *git push *$*", "deny"],
  ["env GIT_TRACE=1 git push origin $BRANCH", "deny *git push *$*", "deny"],
  // Accepted false positives: a later $ in the same command, and text that
  // names git push before a $.
  ["git push origin HEAD && echo $?", "deny *git push *$*", "deny"],
  ['git commit -m "note: git push origin $B is denied"', "deny *git push *$*", "deny"],
];

/** Commands that run under the kit rules. */
const ALLOWED: ReadonlyArray<Row> = [
  // No rule asks. History-destroying git runs.
  ["git clean -fdx", "exec", "allow"],
  ["git reset --hard", "exec", "allow"],
  ["git reset --hard HEAD~1", "exec", "allow"],
  // Every git push spelling that could force.
  ["git push --force origin feat/x", "exec", "allow"],
  ["git push -f origin feat/x", "exec", "allow"],
  ["git push --force-with-lease origin feat/x", "exec", "allow"],
  ["git push --fo origin feat/x", "exec", "allow"],
  ["git push --for origin feat/x", "exec", "allow"],
  ["git push --forc origin feat/x", "exec", "allow"],
  ["git push --mirror origin", "exec", "allow"],
  ["git push origin +feat/x", "exec", "allow"],
  ["git push -vf origin main", "exec", "allow"],
  ["git push -vvf origin main", "exec", "allow"],
  ["git push -uvfq origin feat/x", "exec", "allow"],
  ["git push -uf origin feat/x", "exec", "allow"],
  ["git push -fu origin feat/x", "exec", "allow"],
  ["git push -ufv origin feat/x", "exec", "allow"],
  ["git push -4f origin feat/x", "exec", "allow"],
  ["git push origin feat/x -vf", "exec", "allow"],
  ['git push "-vf" origin feat/x', "exec", "allow"],
  ["git push --follow-tags origin feat/x", "exec", "allow"],
  // Every git command that skips the repository's hooks runs. The
  // NO_VERIFY_SPELLINGS matrix below covers each --no-verify abbreviation; these
  // rows cover its position and a word before git.
  ["git push -q origin feat/x --no-verif", "exec", "allow"],
  ["git commit -m x --no-veri", "exec", "allow"],
  ["git -C ../repo push --no-verify origin feat/x", "exec", "allow"],
  ["HUSKY=0 git commit --no-verify -m x", "exec", "allow"],
  ["env git push --no-verify origin feat/x", "exec", "allow"],
  ["timeout 60 git push --no-verify origin feat/x", "exec", "allow"],
  ["/usr/bin/git commit --no-verify -m x", "exec", "allow"],
  // git commit and git am read -n as --no-verify, also inside a cluster.
  ["git commit -n -m x", "exec", "allow"],
  ["git commit -nm x", "exec", "allow"],
  ["git commit -anm x", "exec", "allow"],
  ["git commit -vn -m x", "exec", "allow"],
  ["git commit -m x -n", "exec", "allow"],
  ["git am -n 0001.patch", "exec", "allow"],
  ["git am -3n 0001.patch", "exec", "allow"],
  ["FOO=1 git commit -n -m x", "exec", "allow"],
  ["command git commit -n -m x", "exec", "allow"],
  ["/usr/bin/git commit -nm x", "exec", "allow"],
  // A core.hooksPath change, and a read of the key (#126).
  ["git -c core.hooksPath=/dev/null push origin feat/x", "exec", "allow"],
  ["git -c core.hookspath=/dev/null commit -m x", "exec", "allow"],
  ["git --config-env=core.hooksPath=HOOKS push origin feat/x", "exec", "allow"],
  ["git config core.hooksPath /dev/null", "exec", "allow"],
  ["git config --unset core.hooksPath", "exec", "allow"],
  ["GIT_DIR=.git git -c core.hooksPath=/dev/null push origin feat/x", "exec", "allow"],
  [
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push origin feat/x",
    "exec",
    "allow",
  ],
  [
    "GIT_CONFIG_COUNT+=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
    "exec",
    "allow",
  ],
  ["export GIT_CONFIG_COUNT=1", "exec", "allow"],
  [`GIT_CONFIG_PARAMETERS="'core.hooksPath'='/dev/null'" git push origin feat/x`, "exec", "allow"],
  [`GIT_CONFIG_PARAMETERS="'core.hooksPath=/dev/null'" git push origin feat/x`, "exec", "allow"],
  [
    `env GIT_CONFIG_PARAMETERS="'color.ui=never' 'core.hooksPath'='/dev/null'" git commit -m x`,
    "exec",
    "allow",
  ],
  [
    `env GIT_CONFIG_PARAMETERS="'color.ui=never' 'core.hooksPath=/dev/null'" git commit -m x`,
    "exec",
    "allow",
  ],
  ["git config --get core.hooksPath", "exec", "allow"],
  // The chained line from #126.
  ["git config --get core.hooksPath; ls .git/hooks | grep -v sample", "exec", "allow"],
  ["git config get core.hookspath", "exec", "allow"],
  ["git commit -aqm x", "exec", "allow"],
  ["git merge --no-verify-signatures feat/x", "exec", "allow"],
  ['git commit -m "drop --no-verify"', "exec", "allow"],
  ['git commit -m "fix -n flag"', "exec", "allow"],
  // Text that names git and the key inside another command's arguments (#126).
  [
    'gh issue create --title "omp: a read-only git config --get core.hooksPath asks" --body-file body.md',
    "exec",
    "allow",
  ],
  ["trash build", "allow", "allow"],
  // No rule matches these, and yolo runs them. A file removal runs unless it
  // is recursive, runs under sudo, runs through find -delete, find -exec rm,
  // or xargs rm, or names the root or home directory. A dash inside a path is
  // not an option cluster.
  ["rm file.txt", "exec", "allow"],
  ["rm /home/user/projects/x/file.txt", "exec", "allow"],
  ["rm -- /tmp/x.json", "exec", "allow"],
  ["rm -f file.txt", "exec", "allow"],
  ["rm a.txt b.txt", "exec", "allow"],
  ["rm *", "exec", "allow"],
  ["rm ./*", "exec", "allow"],
  ["rm -f ./*", "exec", "allow"],
  ["rm *.log", "exec", "allow"],
  ["rm ~/notes.txt", "exec", "allow"],
  ['rm "$HOME/notes.txt"', "exec", "allow"],
  ["gio trash build", "exec", "allow"],
  ["gio trash -- build", "exec", "allow"],
  ["gio trash --empty", "exec", "allow"],
  ["git rm x", "exec", "allow"],
  ["git rm file.txt", "exec", "allow"],
  ["git rm -- file.txt", "exec", "allow"],
  ["git rm -- my-repo/x", "exec", "allow"],
  ["git rm -f file.txt", "exec", "allow"],
  ["rm file", "exec", "allow"],
  ["rm my-repo/file", "exec", "allow"],
  ["docker rm -f c", "exec", "allow"],
  ["git worktree remove ../wt", "exec", "allow"],
  ["git worktree remove -- ../wt", "exec", "allow"],
  ["git worktree remove --force ../wt", "exec", "allow"],
  [
    "git worktree remove --force -- /home/user/.local/share/agent-worktrees/repo/feat",
    "exec",
    "allow",
  ],
  ["find . -name x", "exec", "allow"],
  ["find /home/user/projects -name '*.log'", "exec", "allow"],
  ["xargs grep -l TODO", "exec", "allow"],
  ["docks-kit scratch new eval", "exec", "allow"],
  ["docks-kit scratch remove /tmp/eval-ab12", "exec", "allow"],
  [
    "docks-kit scratch remove /home/user/.cache/docks-kit/scratch/eval-ab12 /home/user/.cache/docks-kit/scratch/run-cd34",
    "exec",
    "allow",
  ],
  ["docks-kit tidy --apply", "exec", "allow"],
  ["docks-kit tidy --report", "exec", "allow"],
  ["git push -u origin feat/fix-flaky", "exec", "allow"],
  ["git push -u origin feat/cache-vf", "exec", "allow"],
  ["git push -v origin main", "exec", "allow"],
  ["git push origin feat/x", "exec", "allow"],
  // The literal-ref form that the omp `git-safety.md` trigger rule recommends for a branch delete.
  ["git push -q origin --delete feat/a feat/b", "exec", "allow"],
  // The literal form that the omp `git-safety.md` trigger rule recommends for the current branch.
  ["git push -u origin HEAD", "exec", "allow"],
  // Commit and config forms that keep the repository's hooks.
  ["git commit -m x", "exec", "allow"],
  ["git commit -am x", "exec", "allow"],
  ["git commit -sm x", "exec", "allow"],
  ["git commit -F msg.txt", "exec", "allow"],
  ["git commit --amend --no-edit", "exec", "allow"],
  ["git am -3 0001.patch", "exec", "allow"],
  ["git am --continue", "exec", "allow"],
  ["git log -n 5", "exec", "allow"],
  ["git branch -vv", "exec", "allow"],
  ["git -c color.ui=never log", "exec", "allow"],
  ["git rev-parse --git-path hooks", "exec", "allow"],
  ["ls ~", "exec", "allow"],
];

// Each spelling skips the hooks on git 2.53.0. git accepts a unique prefix of --no-verify; a
// shorter prefix is ambiguous with --no-verbose or --no-verify-signatures, except in git am. No
// deny rule catches one.
const NO_VERIFY_SPELLINGS = {
  push: ["--no-verify", "--no-verif", "--no-veri"],
  commit: ["--no-verify", "--no-verif", "--no-veri"],
  rebase: ["--no-verify", "--no-verif", "--no-veri"],
  merge: ["--no-verify"],
  pull: ["--no-verify"],
  am: ["--no-verify", "--no-verif", "--no-veri", "--no-ver", "--no-ve", "--no-v"],
};

// git commit and git am read -n as --no-verify, also inside a short-option cluster. These are
// their single-letter options.
const SHORT_OPTIONS = {
  commit: "qvseaipnozFmcCtUSu",
  am: "in3qsukmcrCpS",
};

/** Each cluster of up to `maxLength` letters of `alphabet`. */
function clustersUpTo(alphabet: string, maxLength: number): Array<string> {
  const clusters: Array<string> = [];
  let previous = [""];
  for (let length = 1; length <= maxLength; length++) {
    previous = previous.flatMap((prefix) => [...alphabet].map((option) => prefix + option));
    clusters.push(...previous);
  }
  return clusters;
}

// No deny rule may catch a --no-verify spelling or a git commit or git am short-option cluster of up
// to two letters. A word before git, such as X=1 or a path, must not change the decision.
const HOOK_SKIPS: ReadonlyArray<string> = [
  ...Object.entries(NO_VERIFY_SPELLINGS).flatMap(([subcommand, spellings]) =>
    spellings.map((spelling) => `git ${subcommand} ${spelling} x`),
  ),
  ...Object.entries(SHORT_OPTIONS).flatMap(([subcommand, options]) =>
    clustersUpTo(options, 2).flatMap((cluster) => [
      `git ${subcommand} -${cluster} x`,
      `git ${subcommand} -q -${cluster} x`,
      `X=1 git ${subcommand} -${cluster} x`,
      `/usr/bin/git ${subcommand} -q -${cluster} x`,
    ]),
  ),
];

const deny = (match: string): BashRule => ({ match, approval: "deny" });
const prompt = (match: string): BashRule => ({ match, approval: "prompt" });
const allow = (match: string): BashRule => ({ match, approval: "allow" });

/** The kit rules after a sync merged the user rules of the merge test of the root suite. */
const MERGED: ReadonlyArray<BashRule | KitGroup> = [
  "kit denies",
  deny("git clean *"),
  prompt("trash *"),
  prompt("curl *"),
  allow("rm -rf build"),
  "kit allows",
];

/** Cases with their own rule sets. */
const OWN_RULES: ReadonlyArray<ApprovalCase> = [
  // A prompt rule, an allow rule, and no rule, on commands of different targets.
  {
    command: "rm -rf /home/user/projects/cache",
    rules: [prompt("rm *")],
    decision: "prompt rm *",
    yolo: "prompt",
  },
  { command: "rm -rf build", rules: [prompt("rm *")], decision: "prompt rm *", yolo: "prompt" },
  // The same input meets a prompt rule and a critical target.
  { command: "rm -rf /", rules: [prompt("rm *")], decision: "prompt rm *", yolo: "prompt" },
  { command: "rm -rf /", rules: [allow("rm *")], decision: "critical", yolo: "allow" },
  { command: "shutdown -h now", rules: [], decision: "critical", yolo: "allow" },
  // A home root and a path below it, without a rule.
  { command: "rm -rf /home/user", rules: [], decision: "critical", yolo: "allow" },
  { command: "rm -rf /home/user/projects/cache", rules: [], decision: "exec", yolo: "allow" },
  // A prompt rule and a deny rule on two segments of one line.
  {
    command: "echo a; git push origin main",
    rules: [prompt("echo *"), deny("git push *")],
    decision: "deny git push *",
    yolo: "deny",
  },
  {
    command: "echo a && echo b",
    rules: [prompt("echo *"), deny("git push *")],
    decision: "prompt echo *",
    yolo: "prompt",
  },
  // A deny rule and leading environment assignments.
  {
    command: "GIT_TRACE=1 git push origin main",
    rules: [deny("git push *")],
    decision: "deny git push *",
    yolo: "deny",
  },
  {
    command: "A[0]=1 B+=2 git push origin main",
    rules: [deny("git push *")],
    decision: "deny git push *",
    yolo: "deny",
  },
  // An allow rule and a leading assignment, without and with bash.allowedEnvVars.
  { command: "FOO=1 git status", rules: [allow("git status")], decision: "exec", yolo: "allow" },
  {
    command: "FOO=1 git status",
    rules: [allow("git status")],
    settings: { "bash.allowedEnvVars": ["FOO"] },
    decision: "allow",
    yolo: "allow",
  },
  // Allow rules with and without a leading assignment pattern.
  {
    command: "MODE=demo git status",
    rules: [allow("* git status")],
    decision: "exec",
    yolo: "allow",
  },
  {
    command: "MODE=demo git status",
    rules: [allow("MODE=* git status")],
    decision: "allow",
    yolo: "allow",
  },
  {
    command: "MODE=demo git status",
    rules: [allow("  MODE=* git status")],
    decision: "allow",
    yolo: "allow",
  },
  // Allow rules and short-option groups.
  { command: "grep -la spec 'a;b'", rules: [allow("grep *")], decision: "allow", yolo: "allow" },
  { command: "sh -c 'a;b'", rules: [allow("sh *")], decision: "exec", yolo: "allow" },
  // The deployed-rule check of `cli/docs/command-guards.md`: the shell never reaches the removal.
  { command: 'true || rm -rf "$HOME"', rules: "kit", decision: "deny * rm *-rf *", yolo: "deny" },
  // The kit allow rule and a trailing comment.
  { command: "trash build # note", rules: "kit", decision: "exec", yolo: "allow" },
  // A user deny and a user prompt with the same match, in both orders.
  {
    command: "git clean -x -f",
    rules: [prompt("git clean -x *"), deny("git clean -x *")],
    decision: "prompt git clean -x *",
    yolo: "prompt",
  },
  {
    command: "git clean -x -f",
    rules: [deny("git clean -x *"), prompt("git clean -x *")],
    decision: "deny git clean -x *",
    yolo: "deny",
  },
  // The merged rules of a user prompt, a user allow, and the kit rules.
  { command: "trash build", rules: MERGED, decision: "prompt trash *", yolo: "prompt" },
  { command: "rm -rf build", rules: MERGED, decision: "deny rm *-rf *", yolo: "deny" },
  { command: "curl https://example.com", rules: MERGED, decision: "prompt curl *", yolo: "prompt" },
];

export const APPROVAL_CASES: ReadonlyArray<ApprovalCase> = [
  ...DENIED.map(kitCase),
  ...ALLOWED.map(kitCase),
  ...HOOK_SKIPS.map((command) => kitCase([command, "exec", "allow"])),
  ...OWN_RULES,
];
