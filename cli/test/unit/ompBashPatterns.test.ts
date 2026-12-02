/**
 * Policy outcomes of the kit's omp `bash.patterns`, resolved by the ported omp
 * approval path in `../lib/ompBashPatterns`: pattern selection, the critical
 * command check, and the kit's `tools.approvalMode: yolo`. Under yolo, a command
 * no rule matches runs, a critical command that no rule matches runs too, and
 * a prompt rule asks, also on a critical command (omp 19.2.1 order). omp
 * rejects a prompt in a subagent, because a subagent has no interactive UI.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { mergeOmpConfig } from "../../src/engine-native/ompYaml";
import { kitHome } from "../../src/kitHome";
import {
  isOmpCritical,
  ompApproval,
  ompYoloOutcome,
  type OmpApproval,
  type OmpBashRule,
} from "../lib/ompBashPatterns";

const KIT_HOME = await Effect.runPromise(kitHome().pipe(Effect.provide(BunServices.layer)));
const SOT_TEXT = readFileSync(join(KIT_HOME, "SoT", ".omp", "config.yml"), "utf8");

function isApproval(value: unknown): value is OmpApproval {
  return value === "allow" || value === "prompt" || value === "deny";
}

function bashPatterns(text: string): Array<OmpBashRule> {
  const config: unknown = parse(text);
  const bash =
    typeof config === "object" && config !== null && "bash" in config ? config.bash : undefined;
  const patterns =
    typeof bash === "object" && bash !== null && "patterns" in bash ? bash.patterns : undefined;
  if (!Array.isArray(patterns)) throw new Error("config.yml declares no bash.patterns list");
  return patterns.map((rule: unknown) => {
    if (
      typeof rule !== "object" ||
      rule === null ||
      !("match" in rule) ||
      typeof rule.match !== "string" ||
      !("approval" in rule) ||
      !isApproval(rule.approval)
    ) {
      throw new Error(`malformed bash.patterns entry: ${JSON.stringify(rule)}`);
    }
    return { match: rule.match, approval: rule.approval };
  });
}

const KIT_RULES = bashPatterns(SOT_TEXT);

const DENIED = [
  // The home directory and the filesystem root, in every quoting.
  'rm -rf "$HOME"',
  "rm -rf $HOME",
  'rm -rf "${HOME}"',
  'rm -rf "$HOME/"',
  "rm -rf ~",
  "rm -rf ~/",
  "rm -rf /",
  "rm -rf -- /",
  "rm ~",
  'cd /tmp && rm -rf "$HOME"',
  "/bin/rm -rf ~",
  // HOME reassignment.
  "export HOME=$(mktemp -d)",
  'HOME=/tmp/fake rm -rf "$HOME"',
  "env HOME=/tmp/fake bun test",
  // Recursive removal, by explicit option token.
  "rm -rf build",
  "rm -r build",
  "rm -R build",
  "rm -fr build",
  "rm -rfv build",
  "rm --recursive build",
  "rm -v -r build",
  "rm build -rf",
  "/usr/bin/rm -rf build",
  "rm -rf ~/projects/tmp",
  "rm -ri build",
  "rm -iR build",
  "/bin/rm -Ri build",
  // Recursive removal after another word: a wrapper, find -exec, or git rm.
  "env FOO=1 rm -rf build",
  "xargs rm -rf",
  "nice rm -rf build",
  "command rm -rf b",
  "time rm -rf b",
  "find . -exec rm -rf {} +",
  "git rm -rf dir",
  "git rm -r dir",
  "git rm -r --cached dist",
  "xargs rm --recursive",
  // Shapes omp's critical check flags: without a deny, yolo would run them.
  "rm -rf /*",
  "rm -rf /home/docks/projects/cache",
  "rm -f /tmp/x.json",
  "rm -f /tmp/*",
  "rm --no-preserve-root -r build",
  "find . -exec rm -rf /tmp/x {} +",
  "xargs rm -f /tmp/a",
  'bash -c "rm -rf /tmp/x"',
  "git rm -rf /home/docks/projects/x/dir",
  // sudo as a word anywhere before rm, plain or by path.
  "sudo rm -rf build",
  "sudo rm notes.txt",
  "sudo -u root rm notes.txt",
  "/usr/bin/sudo rm -rf user-data",
  "/usr/bin/sudo /bin/rm notes.txt",
  "env PATH=/usr/bin sudo rm notes.txt",
  // Bulk removal that can empty the home directory.
  "xargs rm",
  "find . -name x | xargs rm",
  "find . -delete",
  "find . -name x -delete",
  "find . -name '*.tmp' -exec rm {} +",
  "find /home/docks -delete",
  "cd /home/docks && find . -delete",
  "/usr/bin/find . -delete",
  "env FOO=1 find . -delete",
  "find /home/docks -type f -exec rm {} +",
  "find . -execdir rm {} ;",
  "find . -ok /bin/rm {} ;",
  "find ~ -type f | xargs rm",
  "git ls-files -z | xargs -0 rm",
  "xargs /bin/rm",
  // Force push to main or master.
  "git push --force origin main",
  // A $ or a backtick anywhere after git push. The matcher reads the text
  // before the shell expands it, so it cannot tell a branch name from +main or
  // --force, and an unquoted value inside a word splits into more words. The
  // deny also reaches a git push after a shell keyword or a wrapper.
  "git push origin $BRANCH",
  "git push $REMOTE main",
  'B=$(git branch --show-current) && git push -q -u origin "$B"',
  "git push origin `git branch --show-current`",
  "git push `git remote` main",
  "git push origin HEAD:`git branch --show-current`",
  "env git push origin `git branch --show-current`",
  "git push origin HEAD:$B",
  'git push origin "feat/$X"',
  "for b in feat/a feat/b; do git push origin --delete $b; done",
  "env GIT_TRACE=1 git push origin $BRANCH",
  // Accepted false positives: a later $ in the same command, and text that
  // names git push before a $.
  "git push origin HEAD && echo $?",
  'git commit -m "note: git push origin $B is denied"',
];

const ALLOWED = [
  // No rule asks. History-destroying git runs.
  "git clean -fdx",
  "git reset --hard",
  "git reset --hard HEAD~1",
  // Every git push spelling that could force.
  "git push --force origin feat/x",
  "git push -f origin feat/x",
  "git push --force-with-lease origin feat/x",
  "git push --fo origin feat/x",
  "git push --for origin feat/x",
  "git push --forc origin feat/x",
  "git push --mirror origin",
  "git push origin +feat/x",
  "git push -vf origin main",
  "git push -vvf origin main",
  "git push -uvfq origin feat/x",
  "git push -uf origin feat/x",
  "git push -fu origin feat/x",
  "git push -ufv origin feat/x",
  "git push -4f origin feat/x",
  "git push origin feat/x -vf",
  'git push "-vf" origin feat/x',
  "git push --follow-tags origin feat/x",
  // Every git command that skips the repository's hooks runs. The
  // NO_VERIFY_SPELLINGS matrix below covers each --no-verify abbreviation; these
  // rows cover its position and a word before git.
  "git push -q origin feat/x --no-verif",
  "git commit -m x --no-veri",
  "git -C ../repo push --no-verify origin feat/x",
  "HUSKY=0 git commit --no-verify -m x",
  "env git push --no-verify origin feat/x",
  "timeout 60 git push --no-verify origin feat/x",
  "/usr/bin/git commit --no-verify -m x",
  // git commit and git am read -n as --no-verify, also inside a cluster.
  "git commit -n -m x",
  "git commit -nm x",
  "git commit -anm x",
  "git commit -vn -m x",
  "git commit -m x -n",
  "git am -n 0001.patch",
  "git am -3n 0001.patch",
  "FOO=1 git commit -n -m x",
  "command git commit -n -m x",
  "/usr/bin/git commit -nm x",
  // A core.hooksPath change, and a read of the key (#126).
  "git -c core.hooksPath=/dev/null push origin feat/x",
  "git -c core.hookspath=/dev/null commit -m x",
  "git --config-env=core.hooksPath=HOOKS push origin feat/x",
  "git config core.hooksPath /dev/null",
  "git config --unset core.hooksPath",
  "GIT_DIR=.git git -c core.hooksPath=/dev/null push origin feat/x",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push origin feat/x",
  "GIT_CONFIG_COUNT+=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
  "export GIT_CONFIG_COUNT=1",
  `GIT_CONFIG_PARAMETERS="'core.hooksPath'='/dev/null'" git push origin feat/x`,
  `GIT_CONFIG_PARAMETERS="'core.hooksPath=/dev/null'" git push origin feat/x`,
  `env GIT_CONFIG_PARAMETERS="'color.ui=never' 'core.hooksPath'='/dev/null'" git commit -m x`,
  `env GIT_CONFIG_PARAMETERS="'color.ui=never' 'core.hooksPath=/dev/null'" git commit -m x`,
  "git config --get core.hooksPath",
  // The chained line from #126.
  "git config --get core.hooksPath; ls .git/hooks | grep -v sample",
  "git config get core.hookspath",
  "git commit -aqm x",
  "git merge --no-verify-signatures feat/x",
  'git commit -m "drop --no-verify"',
  'git commit -m "fix -n flag"',
  // Text that names git and the key inside another command's arguments (#126).
  'gh issue create --title "omp: a read-only git config --get core.hooksPath asks" --body-file body.md',
  "trash build",
  // No rule matches these, and yolo runs them. A file removal runs unless it
  // is recursive, runs under sudo, runs through find -delete, find -exec rm,
  // or xargs rm, or names the root or home directory. A dash inside a path is
  // not an option cluster.
  "rm file.txt",
  "rm /home/docks/projects/x/file.txt",
  "rm -- /tmp/x.json",
  "rm -f file.txt",
  "rm a.txt b.txt",
  "rm *",
  "rm ./*",
  "rm -f ./*",
  "rm *.log",
  "rm ~/notes.txt",
  'rm "$HOME/notes.txt"',
  "gio trash build",
  "gio trash -- build",
  "gio trash --empty",
  "git rm x",
  "git rm file.txt",
  "git rm -- file.txt",
  "git rm -- my-repo/x",
  "git rm -f file.txt",
  "rm file",
  "rm my-repo/file",
  "docker rm -f c",
  "git worktree remove ../wt",
  "git worktree remove -- ../wt",
  "git worktree remove --force ../wt",
  "git worktree remove --force -- /home/docks/.local/share/agent-worktrees/repo/feat",
  "find . -name x",
  "find /home/docks/projects -name '*.log'",
  "xargs grep -l TODO",
  "docks-kit scratch new eval",
  "docks-kit scratch remove /tmp/eval-ab12",
  "docks-kit scratch remove /home/docks/.cache/docks-kit/scratch/eval-ab12 /home/docks/.cache/docks-kit/scratch/run-cd34",
  "docks-kit tidy --apply",
  "docks-kit tidy --report",
  "git push -u origin feat/fix-flaky",
  "git push -u origin feat/cache-vf",
  "git push -v origin main",
  "git push origin feat/x",
  // The literal-ref form that the omp `git-safety.md` trigger rule recommends for a branch delete.
  "git push -q origin --delete feat/a feat/b",
  // The literal form that the omp `git-safety.md` trigger rule recommends for the current branch.
  "git push -u origin HEAD",
  // Commit and config forms that keep the repository's hooks.
  "git commit -m x",
  "git commit -am x",
  "git commit -sm x",
  "git commit -F msg.txt",
  "git commit --amend --no-edit",
  "git am -3 0001.patch",
  "git am --continue",
  "git log -n 5",
  "git branch -vv",
  "git -c color.ui=never log",
  "git rev-parse --git-path hooks",
  "ls ~",
];

describe("omp bash.patterns policy under yolo", () => {
  it.each(DENIED)("denies %s", (command) => {
    expect(ompYoloOutcome(KIT_RULES, command)).toBe("deny");
  });

  it.each(ALLOWED)("allows %s", (command) => {
    expect(ompYoloOutcome(KIT_RULES, command)).toBe("allow");
  });

  // Each spelling skips the hooks on git 2.53.0. git accepts a unique prefix
  // of --no-verify; a shorter prefix is ambiguous with --no-verbose or
  // --no-verify-signatures, except in git am. No deny rule catches one.
  const NO_VERIFY_SPELLINGS = {
    push: ["--no-verify", "--no-verif", "--no-veri"],
    commit: ["--no-verify", "--no-verif", "--no-veri"],
    rebase: ["--no-verify", "--no-verif", "--no-veri"],
    merge: ["--no-verify"],
    pull: ["--no-verify"],
    am: ["--no-verify", "--no-verif", "--no-veri", "--no-ver", "--no-ve", "--no-v"],
  };
  const noVerifyCommands = Object.entries(NO_VERIFY_SPELLINGS).flatMap(([subcommand, spellings]) =>
    spellings.map((spelling) => `git ${subcommand} ${spelling} x`),
  );

  it.each(noVerifyCommands)("allows %s", (command) => {
    expect(ompYoloOutcome(KIT_RULES, command)).toBe("allow");
  });

  // git commit and git am read -n as --no-verify, also inside a short-option
  // cluster. These are their single-letter options.
  const SHORT_OPTIONS = {
    commit: "qvseaipnozFmcCtUSu",
    am: "in3qsukmcrCpS",
  };

  function clustersUpTo(alphabet: string, maxLength: number): Array<string> {
    const clusters: Array<string> = [];
    let previous = [""];
    for (let length = 1; length <= maxLength; length++) {
      previous = previous.flatMap((prefix) => [...alphabet].map((option) => prefix + option));
      clusters.push(...previous);
    }
    return clusters;
  }

  // A word before git, such as X=1 or a path, must not change the outcome.
  function clusterCommands(subcommand: string, cluster: string): Array<string> {
    return [
      `git ${subcommand} -${cluster} x`,
      `git ${subcommand} -q -${cluster} x`,
      `X=1 git ${subcommand} -${cluster} x`,
      `/usr/bin/git ${subcommand} -q -${cluster} x`,
    ];
  }

  // No deny rule may catch a git commit or git am short-option cluster. Two
  // letters keep the run fast, because an allowed command is checked against
  // every rule.
  it.each(Object.entries(SHORT_OPTIONS))(
    "allows every git %s short-option cluster",
    (subcommand, options) => {
      const commands = clustersUpTo(options, 2).flatMap((cluster) =>
        clusterCommands(subcommand, cluster),
      );
      expect(commands.filter((command) => ompYoloOutcome(KIT_RULES, command) !== "allow")).toEqual(
        [],
      );
    },
  );

  // omp returns its bare critical override before an allow rule, and yolo
  // ignores that override. Each of these commands is critical, so only a deny
  // rule stops it.
  it("denies every corpus command that omp's critical check flags", () => {
    const critical = [...DENIED, ...ALLOWED].filter(isOmpCritical);
    expect(critical.length).toBeGreaterThan(5);
    expect(critical.filter((command) => ompApproval(KIT_RULES, command) !== "deny")).toEqual([]);
  });

  it("models the 19.2.1 order: a prompt rule on a critical command forces a prompt", () => {
    const promptOnly: Array<OmpBashRule> = [{ match: "rm *", approval: "prompt" }];
    expect(ompYoloOutcome(promptOnly, "rm -rf /home/docks/projects/cache")).toBe("prompt");
    expect(ompYoloOutcome(promptOnly, "rm -rf build")).toBe("prompt");
    // The critical check still replaces an allow, and nothing replaces no match.
    expect(ompYoloOutcome([{ match: "rm *", approval: "allow" }], "rm -rf /")).toBe("allow");
    expect(ompYoloOutcome([], "shutdown -h now")).toBe("allow");
  });

  it("lets a deny in any segment win over an earlier prompt rule", () => {
    const rules: Array<OmpBashRule> = [
      { match: "echo *", approval: "prompt" },
      { match: "git push *", approval: "deny" },
    ];
    expect(ompApproval(rules, "echo a; git push origin main")).toBe("deny");
    expect(ompApproval(rules, "echo a && echo b")).toBe("prompt");
  });

  it("matches a restriction after leading environment assignments", () => {
    const rules: Array<OmpBashRule> = [{ match: "git push *", approval: "deny" }];
    expect(ompApproval(rules, "GIT_TRACE=1 git push origin main")).toBe("deny");
    expect(ompApproval(rules, "A[0]=1 B+=2 git push origin main")).toBe("deny");
    // An allow rule never strips an assignment: the kit sets no bash.allowedEnvVars.
    expect(ompApproval([{ match: "git status", approval: "allow" }], "FOO=1 git status")).toBe(
      undefined,
    );
  });

  // omp 19.2.1 `bashApprovalRuleMatches`: an allow rule vouches for a command
  // with leading assignments only when the rule itself starts with one, because
  // the kit sets no `bash.allowedEnvVars` and no per-rule `env` list that omp
  // could strip first. omp trims the rule text when it loads the rule.
  it("keeps a broad allow rule from a command with leading assignments", () => {
    expect(
      ompApproval([{ match: "* git status", approval: "allow" }], "MODE=demo git status"),
    ).toBe(undefined);
    expect(
      ompApproval([{ match: "MODE=* git status", approval: "allow" }], "MODE=demo git status"),
    ).toBe("allow");
    expect(
      ompApproval([{ match: "  MODE=* git status", approval: "allow" }], "MODE=demo git status"),
    ).toBe("allow");
  });

  // omp 19.2.1 `BASH_APPROVAL_REINTERPRETED_ARGUMENT_RE`: a short-option group
  // such as `-la` ends at a space, so a later word that ends in `c` or `e` does
  // not read as `-c` or `-e`.
  it("reads a short-option group as one word in the reinterpreted-argument check", () => {
    const rules: Array<OmpBashRule> = [{ match: "grep *", approval: "allow" }];
    expect(ompApproval(rules, "grep -la spec 'a;b'")).toBe("allow");
    expect(ompApproval([{ match: "sh *", approval: "allow" }], "sh -c 'a;b'")).toBe(undefined);
  });

  // A subagent rejects every prompt, so the kit ships none. First match wins,
  // and every deny precedes every allow, so no kit allow shadows a deny.
  it("ships no prompt rule and lists every deny before the allows", () => {
    const approvals = KIT_RULES.map(({ approval }) => approval);
    expect(approvals).not.toContain("prompt");
    expect(approvals.indexOf("allow")).toBeGreaterThan(approvals.lastIndexOf("deny"));
  });

  it("allows no rm", () => {
    expect(
      KIT_RULES.filter(({ match, approval }) => approval === "allow" && /(^|\/)rm\b/.test(match)),
    ).toEqual([]);
  });
});

describe("omp bash.patterns sync merge", () => {
  const userRules = [
    "bash:",
    "  allowCompoundCommands: false",
    "  patterns:",
    '    - match: "rm -rf build"',
    "      approval: allow",
    '    - match: "trash *"',
    "      approval: prompt",
    '    - match: "curl *"',
    "      approval: prompt",
    '    - match: "git clean *"',
    "      approval: deny",
    "",
  ].join("\n");

  const byApproval = (approval: OmpApproval): Array<OmpBashRule> =>
    KIT_RULES.filter((rule) => rule.approval === approval);

  /** The merged config.yml text; a refused merge fails the case. */
  const merge = (sot: string, deployed: string): string =>
    Result.getOrThrow(mergeOmpConfig(sot, deployed));

  it("deploys the kit rules unchanged into a config without bash.patterns", () => {
    expect(bashPatterns(merge(SOT_TEXT, "userOnly: true\n"))).toEqual(KIT_RULES);
  });

  it("puts user denies and prompts ahead of every kit allow, and user allows ahead of kit allows", () => {
    const merged = merge(SOT_TEXT, userRules);
    const rules = bashPatterns(merged);

    expect(rules).toEqual([
      ...byApproval("deny"),
      { match: "git clean *", approval: "deny" },
      { match: "trash *", approval: "prompt" },
      { match: "curl *", approval: "prompt" },
      { match: "rm -rf build", approval: "allow" },
      ...byApproval("allow"),
    ]);
    expect(parse(merged)).toHaveProperty(["bash", "allowCompoundCommands"], false);
    // A user prompt tightens a kit allow; a user allow cannot loosen a kit rule.
    expect(ompYoloOutcome(rules, "trash build")).toBe("prompt");
    expect(ompYoloOutcome(rules, "rm -rf build")).toBe("deny");
    expect(ompYoloOutcome(rules, "curl https://example.com")).toBe("prompt");
  });

  // A user deny and a user prompt can share a match. The deny moves first on
  // the next sync, also when the deployed file lists the prompt first.
  it("moves a user deny ahead of a user prompt that matches the same command", () => {
    const shadowed = [
      "bash:",
      "  patterns:",
      '    - match: "git clean -x *"',
      "      approval: prompt",
      '    - match: "git clean -x *"',
      "      approval: deny",
      "",
    ].join("\n");
    expect(ompApproval(bashPatterns(shadowed), "git clean -x -f")).toBe("prompt");

    const rules = bashPatterns(merge(SOT_TEXT, shadowed));

    expect(ompYoloOutcome(rules, "git clean -x -f")).toBe("deny");
    expect(rules.filter(({ match }) => match === "git clean -x *")).toEqual([
      { match: "git clean -x *", approval: "deny" },
      { match: "git clean -x *", approval: "prompt" },
    ]);
  });

  // The kit ships no prompt today, so a small SoT pins where a kit prompt goes.
  it("orders a kit prompt after user prompts and ahead of user and kit allows", () => {
    const sot = [
      "bash:",
      "  patterns:",
      '    - { match: "kit-deny *", approval: deny }',
      '    - { match: "kit-prompt *", approval: prompt }',
      '    - { match: "kit-allow *", approval: allow }',
      "",
    ].join("\n");
    const deployed = [
      "bash:",
      "  patterns:",
      '    - { match: "user-allow *", approval: allow }',
      '    - { match: "user-prompt *", approval: prompt }',
      '    - { match: "user-deny *", approval: deny }',
      "",
    ].join("\n");

    expect(bashPatterns(merge(sot, deployed)).map(({ match }) => match)).toEqual([
      "kit-deny *",
      "user-deny *",
      "user-prompt *",
      "kit-prompt *",
      "user-allow *",
      "kit-allow *",
    ]);
  });

  it("is idempotent and does not duplicate a deployed kit rule", () => {
    const once = merge(SOT_TEXT, userRules);
    const twice = merge(SOT_TEXT, once);

    expect(twice).toBe(once);
    expect(bashPatterns(twice)).toHaveLength(KIT_RULES.length + 4);
  });

  it("treats a respaced or recased copy of a kit rule as the kit rule", () => {
    const deployed = 'bash:\n  patterns:\n    - match: " rm  *   ~"\n      approval: DENY\n';

    expect(bashPatterns(merge(SOT_TEXT, deployed))).toEqual(KIT_RULES);
  });
});
