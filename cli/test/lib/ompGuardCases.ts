/**
 * The guard cases of the kit's omp `bash.patterns`: `DENIED` lists commands
 * that the shipped rules must deny, and `ALLOWED` commands that they must let
 * run under `tools.approvalMode: yolo`. `ompBashPatterns.test.ts` checks them
 * against the ported approval path, and the `approval` mode of
 * `.agents/skills/verify/scripts/omp-smoke.ts` submits them to a candidate omp
 * release inside a bubblewrap sandbox. Some rows name targets outside any
 * scratch folder, so never run them outside that sandbox.
 */

export const DENIED = [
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

export const ALLOWED = [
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

/**
 * Text that the omp 19.4.1 mounted-command classifier refuses in a raw token,
 * quotes included (`<`, `>`, a backtick, `$`, a carriage return), plus the
 * single quote and the newline, which would end or split the quoted argument.
 */
const UNMOUNTABLE = /['$`<>\r\n]/u;

/**
 * The `DENIED` rows that fit in one single-quoted argument of a mounted tool
 * command (`<name> '<row>'`), so that the line passes the omp 19.4.1
 * classifier and tests the mounted-command path. The other rows test only the
 * direct path.
 */
export const mountedCandidates: ReadonlyArray<string> = DENIED.filter(
  (command) => !UNMOUNTABLE.test(command),
);
