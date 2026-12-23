import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractAskPromptEntries,
  guardBashCommand,
  guardBashSegments,
  guardEvalCode,
  isAskApprovalValid,
  type GuardBlock,
} from "../../../SoT/.omp/plugin/extensions/hygiene-guards-core.ts";
import {
  createDockerCheckCache,
  detectResources,
  NON_PRODUCTION_TARGETS,
  stillExists,
  type HygieneResource,
} from "../../../SoT/.omp/plugin/extensions/hygiene-core.ts";
import {
  ROOT_SCOPE,
  scopedSegments,
  type DockerTarget,
} from "../../../SoT/.omp/plugin/extensions/hygiene-shell-core.ts";
import { EXTENSIONS_DIR, extensionRegistrations } from "../lib/extensions/harness";

const CWD = "/workspace/repo";
const HOME = "/home/tester";
const BASE_ENV: Readonly<Record<string, string | undefined>> = { PATH: "/usr/bin:/bin" };
const roots: Array<string> = [];

function sandbox(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hygiene-guards-")));
  roots.push(dir);
  return dir;
}

function checkBash(
  command: string,
  env: Readonly<Record<string, string | undefined>> = BASE_ENV,
  isSubagent = false,
): GuardBlock | undefined {
  return guardBashCommand(command, CWD, HOME, env, isSubagent);
}

function checkEval(
  code: string,
  env: Readonly<Record<string, string | undefined>> = BASE_ENV,
  isSubagent = false,
): GuardBlock | undefined {
  return guardEvalCode(code, CWD, HOME, env, isSubagent);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("guardBashCommand catastrophic blocks", () => {
  it.each([
    "HOME=/tmp/fake ls",
    "export HOME=/tmp/fake",
    "env HOME=/tmp/fake bun test",
    "rm /",
    "rm /*",
    "rm ~",
    "rm ~/",
    "rm ~/*",
    "rm $HOME",
    'rm "$HOME"',
    "rm ${HOME}",
    "rm ${HOME}/*",
    "rm .",
    "rm ..",
    "rm *",
    "rm -f /dev/sda1",
    "shred -n 1 /dev/sdb",
    "rm --no-preserve-root /tmp/x",
    "rm -r build",
    "rm -rf build",
    "rm -R build",
    "rm -d olddir",
    "rm --recursive build",
    "rm --dir olddir",
    "rm -vfR build",
    "sudo rm notes.txt",
    "sudo -u root rm notes.txt",
    "find . -delete",
    "find . -name '*.tmp' -exec rm {} +",
    "find . -execdir rm {} ;",
    "find . -ok /bin/rm {} ;",
    "find . -okdir unlink {} ;",
    "xargs rm",
    "find . -name x | xargs -0 rm",
    'bash -c "rm -rf /tmp/x"',
    "bash -euo pipefail -c 'git restore .'",
    "bash -c -- 'git restore .'",
    "bash --rcfile /tmp/rc -c 'git restore .'",
    "eval 'git restore .'",
    "sudo --user root rm notes.txt",
    "sudo -Eu root rm notes.txt",
    "env -S 'git restore .'",
    "echo $'\\'' && git restore . && echo ''",
    "cat <(git restore .)",
    "echo hi > >(git restore .)",
    "git reset --hard>/tmp/log",
    "sh <<< 'git restore .'",
    "bash <<'EOF'\ngit restore .\nEOF",
    "echo 'git restore .' | sh",
    "printf '%s\\n' 'git restore .' | bash",
    "stdbuf -oL git restore .",
    "ionice -c 3 git restore .",
    "flock /tmp/lock git restore .",
    "flock /tmp/lock -c 'git restore .'",
    "builtin eval 'git restore .'",
    "taskset -c 0 git restore .",
    "chrt -f 10 git restore .",
    "find . -exec git restore . ;",
    "find . -execdir docker system prune ;",
    "rm -f /home/docks/*",
    "rm -f /tmp/../home/docks/*",
    "rm -f /../*",
    "rm -f /etc/*",
    "rm -f /usr/local/bin/*",
    "rm -f /etc/ssl/certs/*",
    "rm -f /tmp/../usr/local/bin/*",
    "rm -f /var/*",
    "rm -f /var/log/*",
    "rm -f /tmp/*",
    "rm -f /var/tmp/*",
    "grep -rn '<<' src\nrm -f /home/docks/*",
    "echo '<<'\nrm -f /etc/*",
    "grep '<<EOF' a\nrm -f /home/docks/*",
    "(( x = 1 << 2 ))\nrm -f /home/docks/*",
    "cat <<EOF\n$(rm -f /home/docks/*)\nEOF",
    "cat <<EOF\n$(git restore .)\nEOF",
    "trap 'git restore .' EXIT",
    "function f { git restore .; }; f",
    "rm ~/notes.txt",
    'rm "$HOME/notes.txt"',
    "unlink ~",
    "shred ~/secret.txt",
  ])("blocks catastrophic filesystem command: %s", (command) => {
    const res = checkBash(command);
    expect(res?.block).toBe(true);
    expect(res?.reason.length).toBeGreaterThan(0);
  });

  it.each([
    "git worktree add ../wt",
    "git worktree add /tmp/wt",
    "git worktree add ~/agent-worktrees/repo/wt",
    'git worktree add "$HOME/.local/share/agent-worktrees/repo/wt"',
    "git worktree add /home/tester/.local/share/agent-worktrees/repo",
    "git worktree add /home/tester/.local/share/my-agent-worktrees/repo/wt",
    "git worktree add /agent-worktrees/repo/wt",
    "git -C /repo worktree add -b feat /tmp/wt main",
    "git worktree add /home/tester/.local/share/agent-worktrees/repo/../../evil",
    "git worktree add /tmp/agent-worktrees/repo/name",
    "git worktree add /home/tester/.local/share/agent-worktrees/repo/name/extra",
    "git -C /workspace/repo worktree add -b feat-2 /var/data/agent-worktrees/repo/wt main",
  ])("blocks invalid worktree path: %s", (command) => {
    expect(checkBash(command)?.block).toBe(true);
  });

  it.each([
    "git push -f origin main",
    "git push --force origin main",
    "git push --force origin master",
    "git push --fo origin main",
    "git push --for origin main",
    "git push --forc origin master",
    "git push -vf origin main",
    "git push -uf origin main",
    "git push -fu origin master",
    "git push --force-with-lease origin main",
    "git push --force-with-lease origin master",
    "git push --force-with-lease=refs/heads/main:abc origin feat/x",
    "git push --force-if-includes origin main",
    "git push --mirror origin",
    "git push --prune origin main",
    "git push --prune origin",
    "git push origin +main",
    "git push origin +master",
    "git push origin +HEAD:main",
    "git push origin +HEAD:master",
    "git push -f origin HEAD:refs/heads/main",
    "git push --force-with-lease origin refs/heads/master",
    "git -C /repo push --force origin main",
    "env GIT_TRACE=1 git push -f origin main",
    "git status && git push -f origin main",
    "git push --force origin feat/x",
    "git push -f origin feat/x",
    "git push --fo origin feat/x",
    "git push origin +feat/x",
    "git push origin --delete main",
    "git push --del origin main",
    "git push --de origin main",
    "git push --d origin main",
    "git push --dele origin master",
    "git push origin :master",
    "git push origin :heads/main",
    "git push origin :heads/master",
    "git push origin :refs/heads/main",
    "git push origin :refs/heads/master",
    "git push -f origin HEAD:heads/main",
    "git push --force-with-lease --force origin feat/x",
    "git push --force-with-lease -f origin feat/x",
    "git push --force-with-lease origin +feat/x",
    "git push --force-with-lease origin HEAD",
    "git push --force-with-lease origin",
    "git push --force-with-lease",
    "git push --force-with-lease --all origin",
    "git push --force-with-lease origin refs/heads/*:refs/heads/*",
    "git push --prune origin refs/heads/*",
    "git push --prune --all origin",
    'git push --delete origin "$branch"',
    'git push origin :"$branch"',
    'git push --prune origin "$branch"',
    "F=--force; git push $F origin main",
    "b=+main; git push origin $b",
    "git push $F origin feat/x",
    "git push origin $X main",
    "git branch -D main",
    "git branch -D master",
    "git branch -df main",
    "git branch --delete --force master",
  ])("blocks dangerous git push or default branch delete: %s", (command) => {
    expect(checkBash(command)?.block).toBe(true);
  });

  it.each([
    "git commit --no-verify -m x",
    "git commit --no-verif -m x",
    "git commit --no-veri -m x",
    "git push --no-verify origin feat/x",
    "git am --no-v 0001.patch",
    "git commit -n -m x",
    "git commit -nm x",
    "git commit -anm x",
    "git commit -m x -n",
    "git am -n 0001.patch",
    "git am -3n 0001.patch",
    "git -c core.hooksPath=/dev/null commit -m x",
    "git -c core.hookspath=/dev/null push origin feat/x",
    "git --config-env=core.hooksPath=H push origin feat/x",
    "git config core.hooksPath /dev/null",
    "git config --unset core.hooksPath",
    "GIT_CONFIG_PARAMETERS=\"'core.hooksPath'='/dev/null'\" git push origin feat/x",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
    "git clean -fdx",
    "git clean",
    "git clean -fd -- -n",
    "git clean -fd -enode_modules",
    "git clean -fd -e -n",
    "git clean -fd --exclude -n",
    "git reset --hard",
    "git reset --hard HEAD~1",
    "git checkout -- .",
    "git checkout .",
    "git checkout HEAD -- .",
    "git checkout -- :/",
    "git restore .",
    "git restore --worktree .",
    "git restore --staged --worktree .",
    "git restore -SW .",
    "git restore -- --staged .",
    "git stash drop",
    "git stash clear",
    "git rm -r dir",
    "git rm -rf dir",
    "git rm --recursive dir",
  ])("blocks hook skip or bulk git discard: %s", (command) => {
    expect(checkBash(command)?.block).toBe(true);
  });

  it.each([
    "docker system prune",
    "docker container prune",
    "docker image prune",
    "docker volume prune",
    "docker network prune",
    "docker builder prune",
    "docker buildx prune",
    "docker image prune -a",
    "docker image prune --all",
    "podman system prune",
    "podman container prune",
    "podman image prune",
    "podman volume prune",
    "podman network prune",
    "podman image prune -a",
    "DOCKER_HOST=ssh://prod docker rm c",
    "DOCKER_HOST=tcp://10.0.0.5:2376 docker compose down",
    "docker -H ssh://prod stop c",
    "docker -Hssh://prod rm c",
    "docker --host ssh://dev@prod.example.com rm c",
    "docker-compose -H ssh://prod down",
    "docker compose -H ssh://prod down",
    "podman-compose --host ssh://prod down",
    "docker --context prod volume rm v",
    "docker -c production rmi img",
    "DOCKER_CONTEXT=prod docker container rm c",
    "podman --remote rm c",
    "podman --connection prod stop c",
    "CONTAINER_HOST=ssh://prod podman compose down",
  ])("blocks global Docker/Podman prune or remote production cleanup: %s", (command) => {
    expect(checkBash(command)?.block).toBe(true);
  });

  it.each([
    "kubectl delete pod web-1",
    "kubectl --context prod delete -n test ns x",
    "helm uninstall app",
    "wrangler delete",
    "terraform destroy",
    "terraform apply -destroy",
    "railway down",
    "pulumi destroy",
    "pulumi down",
    "aws s3 rb s3://prod-bucket",
    "aws ec2 stop-instances --instance-ids i-123",
    "aws ec2 terminate-instances --instance-ids i-123",
    "aws --cli-binary-format raw-in-base64-out ec2 terminate-instances --instance-ids i-1",
    "gcloud compute instances delete vm-1",
    "gcloud compute instances stop x",
    "az group delete --name prod",
    "fly apps destroy my-app",
    "fly extensions sentry destroy x",
    "vercel -f rm x",
    "vercel --force rm x",
    "vercel --yes rm x",
    "rclone purge prod:bucket",
    "rclone --config /tmp/remote.conf purge prod:assets",
    "rclone sync ./dist prod:bucket",
    "rclone sync staging:a prod:a",
    "rclone sync --transfers 4 staging:assets prod:assets",
    "gh repo delete org/repo",
    "gh release delete v1.0.0",
    "gh -R o/r release delete v1 --yes",
    "gh --repo=o/r release delete v1 --yes",
    "gh --repo o/r issue delete 5",
    "gh -R o/r secret delete KEY",
    "gh issue -Ro/r delete 5",
    "gh cs delete -c x",
    "gh api -X DELETE repos/org/repo",
    "gh api --method=DELETE repos/org/repo",
    'psql -h prod.db.internal -c "DROP TABLE users"',
    'psql -hprod.db -c "DROP TABLE users"',
    'psql -h prod.db -c" DROP TABLE tmp"',
    'psql "service=prod" -c "DROP TABLE x"',
    "PGHOST=prod.db dropdb app",
    'MYSQL_HOST=prod.db mysql -e "DROP DATABASE app"',
    'mysql -h prod.db -e" DROP TABLE tmp"',
    'psql "$DATABASE_URL" -c "DROP TABLE users"',
    'psql "host=prod.db dbname=x" -c "DROP TABLE users"',
    'psql postgres://dev@prod.db/app -c "DROP TABLE users"',
    'mysql --host=prod.db -e "DROP DATABASE app"',
    'psql postgres://user:pw@prod.db/app -c "TRUNCATE TABLE sessions"',
    'mongosh "mongodb+srv://prod.cluster/app" --eval "db.dropDatabase()"',
    "redis-cli -h prod.redis FLUSHALL",
    "ssh prod rm -rf /srv/app",
    "ssh prod 'rm -rf /app'",
    "ssh prod 'docker rm c'",
    "rsync -a --delete src/ prod:/srv/",
  ])("blocks destructive remote production command: %s", (command) => {
    expect(checkBash(command)?.block).toBe(true);
    expect(checkBash(command, BASE_ENV, true)?.reason).toContain("subagent");
  });
});

describe("guardBashCommand autonomy unlocks", () => {
  it.each([
    "rm file.txt",
    "rm -f /tmp/x.json",
    "rm *.log",
    "rm -f /tmp/sub/*.log",
    "rm -f /var/tmp/sub/*.log",
    "rm -f /var/folders/a/b/T/x/*.tmp",
    "rm -f /private/var/folders/a/b/T/x/*.tmp",
    "rm /workspace/repo/temp.log",
    "rm -f /dev/null",
    "shred --random-source /dev/urandom /tmp/artifact.bin",
    "rm x < /dev/sda",
    "git worktree add /home/tester/.local/share/agent-worktrees/docks-kit/feat-1 -b feat-1",
    "git -C /workspace/repo worktree add -b feat-2 /home/tester/.local/share/agent-worktrees/repo/wt main",
    "git push",
    "git push -u origin HEAD",
    'git commit -m "feat: add guard" && git push',
    "git push && gh pr create --draft",
    'git push -u origin "$branch"',
    'B=$(git branch --show-current) && git push -u origin "$B"',
    "git push -oflag origin feat/x",
    "git push --dry-run origin main",
    "git push origin HEAD && echo $?",
    "git push --force-with-lease origin feat/autonomy",
    "git push --force-with-lease origin HEAD:feat/autonomy",
    "git push --follow-tags origin main",
    "git push -v origin main",
    "git push origin --delete feat/old",
    "git branch -D feat/old",
    "git branch -df feat/old",
    "git config --get core.hooksPath",
    "git config --get core.hooksPath ^foo",
    "git config --type path core.hooksPath",
    "git config get core.hooksPath",
    "git config core.hooksPath",
    "git commit -uno -m x",
    'git commit -m "--no-verify"',
    'git commit --author "--no-verify" -m x',
    "git commit -m 'fix -n flag and --no-verify docs'",
    "git commit -mnotes",
    "git commit -m x -- --no-verify",
    "git commit -m x -- -n",
    "git merge --no-verify-signatures feat/x",
    "git clean -n",
    "git clean -nd",
    "git clean --dry-run -fd",
    "git reset --soft HEAD~1",
    "git reset -q -- --hard",
    "git checkout -b feat/new",
    "git checkout -- file.txt",
    "git restore -- file.txt",
    "git restore --staged .",
    "git restore -S .",
    "git stash push -m 'wip'",
    "git stash list",
    "git stash pop",
    "git rm -- file.txt",
    "git rm -- -r",
    "docker rm c1",
    "docker rm -f c1",
    "docker stop c1",
    "docker kill c1",
    "docker rmi img",
    "docker image rm img",
    "docker volume rm v1",
    "docker network rm n1",
    "docker container rm c1",
    "docker buildx rm b1",
    "docker compose down",
    "docker compose down -v",
    "docker compose down --volumes",
    "DOCKER_HOST=unix:///var/run/docker.sock docker rm c1",
    "DOCKER_HOST=tcp://127.0.0.1:2375 docker volume rm v1",
    "DOCKER_HOST=tcp://localhost:2375 docker compose down --volumes",
    "docker --context default rm c1",
    "docker --context desktop-linux volume rm v1",
    "docker --context colima rm c1",
    "docker --context orbstack rm c1",
    "docker --context dev rm c1",
    "docker --context my-app-staging compose down -v",
    "docker --host ssh://staging rm c",
    "podman rm c1",
    "podman volume rm v1",
    "podman compose down --volumes",
    "podman --connection staging rm c1",
    'sqlite3 app.db "DROP TABLE users"',
    'psql -c "DROP TABLE users"',
    'psql -h localhost -c "DROP TABLE users"',
    'PGHOST=prod.db psql -h localhost -c "DROP TABLE tmp"',
    'psql postgres://[::1]/app -c "DROP TABLE users"',
    'psql -h 127.0.0.1 -c "DROP TABLE users"',
    'psql -h /var/run/postgresql -c "DROP TABLE users"',
    'psql -h staging-db.internal -c "DROP TABLE users"',
    'mysql -h 127.0.0.1 -e "DROP DATABASE test"',
    'mongosh --eval "db.dropDatabase()"',
    "redis-cli FLUSHDB",
    "redis-cli -h 127.0.0.1 FLUSHALL",
    "gh run delete 12345",
    "gh cache delete 67890",
    "gh search code delete",
    "gh issue list --search delete",
    "gh pr create --draft",
    "gh api repos/org/repo",
    "gh api repos/org/repo -- -X DELETE",
    "kubectl get pod cleanup",
    "kubectl --context minikube delete pod web-1",
    "kubectl --context kind-dev delete pod web-1",
    "kubectl --context docker-desktop delete pod web-1",
    "kubectl -n staging delete pod web-1",
    "kubectl --context my-app-dev delete deployment api",
    "helm uninstall app --namespace preview-pr-4",
    "wrangler delete --env dev",
    "fly apps destroy --app my-app-staging",
    "fly logs -a delete-service",
    "supabase branches delete dev",
    "neonctl branches delete preview-1",
    "pscale branch delete mydb test",
    "aws s3 rb s3://my-app-staging-bucket",
    "aws lambda invoke --function-name delete-user o.json",
    "AWS_PROFILE=dev aws s3 rm s3://bucket/key",
    "cat <<'EOF'\n$(rm -f /home/docks/*)\nEOF",
    'cat <<"EOF"\n$(git restore .)\nEOF',
    "cat <<\\EOF\n$(git restore .)\nEOF",
    "(( x = 1 << 2 ))\necho done",
    "gcloud compute instances delete vm-1 --project my-dev-proj",
    "terraform destroy -var env=staging",
    "pulumi destroy --stack dev",
    "rclone purge staging:bucket",
    "rclone sync prod:a staging:a",
    "rclone sync a b",
    "ssh staging rm -rf /tmp/cache",
    "ssh prod 'grep rm x'",
    "ssh prod uptime",
    "rsync -a --delete src/ dst/",
    "rsync -a --delete src/ staging:/srv/",
    'echo "rm -rf / && git push -f origin main"',
    'git commit -m "docs: mention rm -rf / and git reset --hard"',
    "printf '%s' 'kubectl delete pod x'",
  ])("allows routine and non-production command: %s", (command) => {
    expect(checkBash(command)).toBeUndefined();
  });

  it("tracks NON_PRODUCTION_TARGETS from hygiene-core.ts", () => {
    expect(NON_PRODUCTION_TARGETS.has("staging")).toBe(true);
    expect(NON_PRODUCTION_TARGETS.has("production")).toBe(false);
  });

  it("respects inherited DOCKER_HOST env and XDG_DATA_HOME worktree root", () => {
    expect(checkBash("docker rm c1", { DOCKER_HOST: "ssh://prod" })?.block).toBe(true);
    expect(
      checkBash("docker rm c1", { DOCKER_HOST: "unix:///var/run/docker.sock" }),
    ).toBeUndefined();
    expect(
      checkBash("env -u DOCKER_HOST docker rm c1", { DOCKER_HOST: "ssh://prod" }),
    ).toBeUndefined();
    expect(
      checkBash("git worktree add /var/data/agent-worktrees/repo/wt", {
        ...BASE_ENV,
        XDG_DATA_HOME: "/var/data",
      }),
    ).toBeUndefined();
  });

  it("validates Windows drive-letter worktree paths across platforms", () => {
    const winHome = "C:\\Users\\tester";
    expect(
      guardBashCommand(
        "git worktree add 'C:\\Users\\tester\\.local\\share\\agent-worktrees\\repo\\wt'",
        CWD,
        winHome,
        {},
        false,
      ),
    ).toBeUndefined();
    expect(
      guardBashCommand(
        "git worktree add C:/Users/tester/.local/share/agent-worktrees/repo/wt",
        CWD,
        winHome,
        {},
        false,
      ),
    ).toBeUndefined();
    expect(
      guardBashCommand(
        "git worktree add c:/Users/tester/.local/share/agent-worktrees/repo/wt",
        CWD,
        winHome,
        {},
        false,
      ),
    ).toBeUndefined();
    expect(
      guardBashCommand(
        "git worktree add 'C:\\Temp\\agent-worktrees\\repo\\wt'",
        CWD,
        winHome,
        {},
        false,
      )?.block,
    ).toBe(true);
    expect(
      guardBashCommand(
        "git worktree add 'C:\\..\\C:\\Users\\tester\\.local\\share\\agent-worktrees\\repo\\wt'",
        CWD,
        winHome,
        {},
        false,
      )?.block,
    ).toBe(true);
  });
});

describe("guardEvalCode", () => {
  it.each([
    'sh("rm -rf /tmp/dir")',
    "sh('git push -f origin main')",
    "await sh`git reset --hard`",
    'sh("git worktree add ../bad")',
    'subprocess.run(["git", "reset", "--hard"])',
    'from subprocess import run; run("git restore .", shell=True)',
    'subprocess.Popen("rm -rf /tmp/x", shell=True)',
    'os.system("git push -f origin main")',
    'os.popen("git clean -fdx")',
    'execSync("rm -rf build")',
    'Bun.spawn(["rm", "-rf", "/tmp/x"])',
    'Bun.spawnSync({ cmd: ["git", "reset", "--hard"] })',
    "await $`git reset --hard`",
    "await Bun.$`git restore .`",
    'await tool.bash({ command: "git push -f origin main" })',
    "shutil.rmtree('/tmp/dir')",
    "os.removedirs('/tmp/a/b')",
    'fs.rmSync("/tmp/dir", { recursive: true })',
    'fs.rm("x", opts, cb)',
    'fs.rm("x", { recursive: true }, cb)',
    'fs.rmSync("d", {"recursive":true})',
    'fs.rmSync("d", { recursive })',
    'fs.rmSync("d", opts)',
    'fs.rmSync("d", { ...opts })',
    'await fs.promises.rm("/tmp/dir", { force: true, recursive: true })',
    'fs.rmdirSync("/tmp/dir", { recursive: true })',
    'rimraf("/tmp/dir")',
    'os.remove("~")',
    'os.remove("~/secret.txt")',
    'fs.unlinkSync("$HOME/file")',
    'await Bun.file("/").delete()',
  ])("blocks dangerous eval code: %s", (code) => {
    expect(checkEval(code)?.block).toBe(true);
  });

  it.each([
    'sh("rm -f /tmp/out.json")',
    'sh("git push --force-with-lease origin feat/x")',
    'sh("docker compose down --volumes")',
    'os.remove("/tmp/out.json")',
    'fs.unlinkSync("/tmp/out.json")',
    'await fs.promises.unlink("/tmp/out.json")',
    'await Bun.file("/tmp/out.json").delete()',
    'fs.rmSync("/tmp/out.json")',
    'fs.rmSync("/tmp/out.json", { force: true })',
    'fs.rm("x", cb)',
    'fs.rm("x", () => {})',
    'push("git reset --hard")',
    'print("shutil.rmtree")',
    '// shutil.rmtree("/tmp/x")\nconsole.log("ok")',
    '# shutil.rmtree("/tmp/x")\nprint("ok")',
    '/* fs.rmSync("d", { recursive: true }) */\nconsole.log("ok")',
  ])("allows safe single-file and routine eval code: %s", (code) => {
    expect(checkEval(code)).toBeUndefined();
  });

  it("handles deeply nested eval and shell inputs in linear time without stack overflow", async () => {
    const repeatedUnclosed = "fs.rm(".repeat(5_000);
    const start = performance.now();
    expect(checkEval(repeatedUnclosed)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(500);

    const deeplyNestedBash = "$(".repeat(22_000) + "ls" + ")".repeat(22_000);
    expect(deeplyNestedBash.length).toBeGreaterThan(65_000);
    const guardRes = checkBash(deeplyNestedBash);
    expect(guardRes).toEqual({
      block: true,
      reason: "Command nesting exceeds guard parser limit.",
      tier: "hard",
    });

    const { handlers } = await extensionRegistrations(join(EXTENSIONS_DIR, "hygiene.ts"));
    const toolCall = handlers.get("tool_call");
    const hookRes = await toolCall?.(
      { toolName: "bash", toolCallId: "nest1", input: { command: deeplyNestedBash } },
      { cwd: CWD },
    );
    expect(hookRes).toEqual({
      block: true,
      reason: "Command nesting exceeds guard parser limit.",
    });
  });

  it("assigns hard vs ask tiers and keeps hard precedence in compound commands", () => {
    expect(checkBash("rm -rf /tmp/x")?.tier).toBe("hard");
    expect(checkBash("git push -f origin main")?.tier).toBe("hard");
    expect(checkBash("git config --unset core.hooksPath")?.tier).toBe("hard");
    expect(checkBash("docker system prune")?.tier).toBe("hard");
    expect(checkBash("git reset --hard")?.tier).toBe("ask");
    expect(checkBash("git clean -fdx")?.tier).toBe("ask");
    expect(checkBash("git checkout -- .")?.tier).toBe("ask");
    expect(checkBash("git restore .")?.tier).toBe("ask");
    expect(checkBash("git stash drop")?.tier).toBe("ask");
    expect(checkBash("git rm -r dir")?.tier).toBe("ask");
    expect(checkBash("git branch -D main")?.tier).toBe("ask");
    expect(checkBash("kubectl delete pod web-1")?.tier).toBe("ask");
    expect(checkBash("docker -H ssh://prod rm c")?.tier).toBe("ask");
    expect(checkBash("git reset --hard && rm -rf /tmp/x")?.tier).toBe("hard");
    expect(checkBash("ssh prod 'git restore .; docker system prune'")?.tier).toBe("hard");
    expect(checkBash("ssh prod 'git restore .'")?.tier).toBe("ask");
  });
});

describe("hygiene.ts tool_call integration, caching, and Docker stop batching", () => {
  it("enforces main-session one-shot post-ask approval while keeping hard blocks and subagents locked", async () => {
    const { handlers } = await extensionRegistrations(join(EXTENSIONS_DIR, "hygiene.ts"));
    const toolCall = handlers.get("tool_call");
    const toolResult = handlers.get("tool_result");
    const sessionStop = handlers.get("session_stop");
    expect(toolCall).toBeDefined();
    expect(toolResult).toBeDefined();
    expect(sessionStop).toBeDefined();

    const approveCommand = async (id: string, command: string) => {
      const html = `<form><fieldset><legend>Run ${command}?</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;
      await toolCall?.({ toolName: "ask", toolCallId: id, input: { html } }, { cwd: CWD });
      await toolResult?.(
        {
          toolName: "ask",
          toolCallId: id,
          isError: false,
          input: { html },
          details: {
            answers: [{ name: "confirm", question: `Run ${command}?`, answer: "Yes" }],
          },
          content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
        },
        { cwd: CWD },
      );
    };

    const first = await toolCall?.(
      { toolName: "bash", toolCallId: "a1", input: { command: "git reset --hard" } },
      { cwd: CWD },
    );
    expect(first).toEqual({
      block: true,
      reason:
        "Do not run git reset --hard. Ask through the ask tool with the question `Run <command>?`, then retry.",
    });

    const blindRetry = await toolCall?.(
      { toolName: "bash", toolCallId: "a2", input: { command: "git reset --hard" } },
      { cwd: CWD },
    );
    expect(blindRetry).toEqual({
      block: true,
      reason:
        "Do not run git reset --hard. Ask through the ask tool with the question `Run <command>?`, then retry.",
    });

    await toolResult?.(
      { toolName: "ask", toolCallId: "ask-err", isError: true, content: [] },
      { cwd: CWD },
    );
    const afterFailedAsk = await toolCall?.(
      { toolName: "bash", toolCallId: "a3", input: { command: "git reset --hard" } },
      { cwd: CWD },
    );
    expect(afterFailedAsk).toMatchObject({ block: true });

    await approveCommand("ask-1", "git reset --hard");

    const subagentAttempt = await toolCall?.(
      { toolName: "bash", toolCallId: "sub-1", input: { command: "git reset --hard" } },
      { cwd: CWD, agent: { kind: "sub" } },
    );
    expect(subagentAttempt).toMatchObject({ block: true });

    const approvedOnce = await toolCall?.(
      { toolName: "bash", toolCallId: "a4", input: { command: "git reset --hard" } },
      { cwd: CWD },
    );
    expect(approvedOnce).toBeUndefined();

    const secondRetry = await toolCall?.(
      { toolName: "bash", toolCallId: "a5", input: { command: "git reset --hard" } },
      { cwd: CWD },
    );
    expect(secondRetry).toMatchObject({ block: true });

    await approveCommand("ask-2", "git reset --hard");
    const differentAsk = await toolCall?.(
      { toolName: "bash", toolCallId: "a6", input: { command: "git clean -fdx" } },
      { cwd: CWD },
    );
    expect(differentAsk).toMatchObject({ block: true });
    const invalidatedPrior = await toolCall?.(
      { toolName: "bash", toolCallId: "a7", input: { command: "git reset --hard" } },
      { cwd: CWD },
    );
    expect(invalidatedPrior).toMatchObject({ block: true });

    await approveCommand("ask-3", "git reset --hard");
    await sessionStop?.({}, { cwd: CWD });
    const afterStop = await toolCall?.(
      { toolName: "bash", toolCallId: "a8", input: { command: "git reset --hard" } },
      { cwd: CWD },
    );
    expect(afterStop).toMatchObject({ block: true });

    const hardFirst = await toolCall?.(
      { toolName: "bash", toolCallId: "h1", input: { command: "rm -rf /tmp/x" } },
      { cwd: CWD },
    );
    expect(hardFirst).toMatchObject({ block: true });
    await approveCommand("ask-hard", "rm -rf /tmp/x");
    const hardAfterAsk = await toolCall?.(
      { toolName: "bash", toolCallId: "h2", input: { command: "rm -rf /tmp/x" } },
      { cwd: CWD },
    );
    expect(hardAfterAsk).toMatchObject({ block: true });

    const sshHardCommand = "ssh prod 'git restore .; docker system prune'";
    const sshHardFirst = await toolCall?.(
      { toolName: "bash", toolCallId: "h3", input: { command: sshHardCommand } },
      { cwd: CWD },
    );
    expect(sshHardFirst).toMatchObject({ block: true });
    await approveCommand("ask-ssh-hard", sshHardCommand);
    const sshHardAfterAsk = await toolCall?.(
      { toolName: "bash", toolCallId: "h4", input: { command: sshHardCommand } },
      { cwd: CWD },
    );
    expect(sshHardAfterAsk).toMatchObject({ block: true });
  });

  it("rejects negative, empty, timed-out, unrelated, and stale ask approvals for git restore .", async () => {
    const { handlers } = await extensionRegistrations(join(EXTENSIONS_DIR, "hygiene.ts"));
    const toolCall = handlers.get("tool_call");
    const toolResult = handlers.get("tool_result");
    expect(toolCall).toBeDefined();
    expect(toolResult).toBeDefined();

    const restoreCmd = "git restore .";
    const restoreHtml =
      '<form><fieldset><legend>Run git restore .?</legend><label><input type="radio" name="confirm" value="yes"> Yes</label><label><input type="radio" name="confirm" value="no"> No</label></fieldset></form>';

    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r0", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ask-no", input: { html: restoreHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ask-no",
        isError: false,
        input: { html: restoreHtml },
        details: { answers: [{ name: "confirm", question: "Run git restore .?", answer: "No" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "No"\n}' }],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r1", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ask-empty", input: { html: restoreHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ask-empty",
        isError: false,
        input: { html: restoreHtml },
        details: { answers: [] },
        content: [{ type: "text", text: "Error: the form has no named controls." }],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r2", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ask-timeout", input: { html: restoreHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ask-timeout",
        isError: false,
        input: { html: restoreHtml },
        details: {
          answers: [{ name: "confirm", question: "Run git restore .?", answer: "Yes" }],
          timedOut: true,
        },
        content: [
          {
            type: "text",
            text: 'No answer before the timeout; submitted the form\'s current values:\n{\n  "confirm": "yes"\n}',
          },
        ],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r3", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });

    const unrelatedHtml =
      '<form><fieldset><legend>Use dark mode?</legend><label><input type="radio" name="theme" value="yes"> Yes</label></fieldset></form>';
    await toolCall?.(
      { toolName: "ask", toolCallId: "ask-unrelated", input: { html: unrelatedHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ask-unrelated",
        isError: false,
        input: { html: unrelatedHtml },
        details: { answers: [{ name: "theme", question: "Use dark mode?", answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "theme": "yes"\n}' }],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r4", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ask-stale", input: { html: restoreHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ask-stale",
        isError: false,
        input: { html: restoreHtml },
        details: { answers: [{ name: "confirm", question: "Run git restore .?", answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r-status", input: { command: "git status" } },
        { cwd: CWD },
      ),
    ).toBeUndefined();
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r5", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ask-ok", input: { html: restoreHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ask-ok",
        isError: false,
        input: { html: restoreHtml },
        details: {
          answers: [{ name: "confirm", question: "Run git restore .?", answer: "Yes, proceed" }],
        },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r6", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toBeUndefined();
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r7", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ask-yes-then-no-1", input: { html: restoreHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ask-yes-then-no-1",
        isError: false,
        input: { html: restoreHtml },
        details: {
          answers: [{ name: "confirm", question: "Run git restore .?", answer: "Yes" }],
        },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      },
      { cwd: CWD },
    );
    await toolCall?.(
      { toolName: "ask", toolCallId: "ask-yes-then-no-2", input: { html: restoreHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ask-yes-then-no-2",
        isError: false,
        input: { html: restoreHtml },
        details: {
          answers: [{ name: "confirm", question: "Run git restore .?", answer: "No" }],
        },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "no"\n}' }],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r8", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ask-yes-cmd", input: { html: restoreHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ask-yes-cmd",
        isError: false,
        input: { html: restoreHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "Yes, run git restore ." },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "Yes, run git restore ."\n}' },
        ],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r9", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toBeUndefined();
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "r10", input: { command: restoreCmd } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });
  });

  it.each([
    "dont run it",
    "Not sure",
    "I cannot approve this",
    "won't allow it",
    "Hold off, I need to run tests first",
    "Run git stash instead",
    "Discard only src/a.ts",
    "Run tests instead",
  ])("rejects negative or qualified ask answer %s for git restore .", (answer) => {
    const html =
      '<form><fieldset><legend>Run git restore .?</legend><label><input type="text" name="confirm"></label></fieldset></form>';
    expect(
      isAskApprovalValid("git restore .", extractAskPromptEntries({ html }), {
        isError: false,
        input: { html },
        details: { answers: [{ name: "confirm", question: "Run git restore .?", answer }] },
        content: [{ type: "text", text: `User answers:\n${JSON.stringify({ confirm: answer })}` }],
      }),
    ).toBe(false);
  });

  it.each([
    ["Run git restore src/a.ts?", "git restore ."],
    ["Run git restore ./src/a.ts?", "git restore ."],
    ["Delete git branch old-feature?", "git branch -D main"],
    ["Run git branch -D main-backup?", "git branch -D main"],
    ["Run git restore over ssh on staging?", "ssh prod 'git restore .'"],
    ["Run gh release delete v0-draft?", "gh -R o/r release delete v1 --yes"],
    ["Run git clean -fd --dry-run?", "git clean -fd"],
    ["Run git clean -fd -- src/generated/?", "git clean -fd"],
    ["Run git clean -fd build/?", "git clean -fd"],
    ["Execute git clean -fd .", "git clean -fd"],
    ["Run git restore . --staged?", "git restore ."],
    ["Run ssh staging 'git restore .'?", "git restore ."],
    ["Run cd /tmp/x && git restore .?", "git restore ."],
    ["Run git stash drop stash@{2}?", "git stash drop"],
    ["Run git reset --hard HEAD~3?", "git reset --hard"],
    ["Run gh release delete v1 --yes -R o/sandbox?", "gh release delete v1 --yes"],
    ["Skip the blocked git restore . and move on?", "git restore ."],
    ["Use git stash instead of git restore .?", "git restore ."],
  ])(
    "rejects mismatched ask question %s trying to unlock %s even with Yes",
    (question, command) => {
      const html = `<form><fieldset><legend>${question}</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;
      expect(
        isAskApprovalValid(command, extractAskPromptEntries({ html }), {
          isError: false,
          input: { html },
          details: { answers: [{ name: "confirm", question, answer: "Yes" }] },
          content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
        }),
      ).toBe(false);
    },
  );

  it("isolates per-field questions from form context and sibling fields in one fieldset", async () => {
    const contextLeakHtml =
      '<form><p>Blocked: git restore .</p><fieldset><legend>Run git status instead?</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>';
    const insideFieldsetLeakHtml =
      '<form><fieldset><p>Blocked: git restore .</p><legend>Run git status instead?</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>';
    const noFieldsetLeakHtml =
      '<form><p>Blocked: git restore .</p><p>Run git status instead?</p><label><input type="radio" name="confirm" value="yes"> Yes</label></form>';

    for (const html of [contextLeakHtml, insideFieldsetLeakHtml, noFieldsetLeakHtml]) {
      const recorded = extractAskPromptEntries({ html });
      expect(
        isAskApprovalValid("git restore .", recorded, {
          isError: false,
          input: { html },
          details: {
            answers: [{ name: "confirm", question: "Run git status instead?", answer: "Yes" }],
          },
          content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
        }),
      ).toBe(false);
      expect(
        isAskApprovalValid("git restore .", recorded, {
          isError: false,
          content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
        }),
      ).toBe(false);
    }

    const sharedFieldsetHtml = [
      "<form><fieldset>",
      "<legend>Confirm</legend>",
      '<p>Run git restore .?</p><label><input type="radio" name="confirm" value="yes"> Yes</label>',
      '<p>Use dark mode?</p><label><input type="radio" name="theme" value="no"> No</label>',
      "</fieldset></form>",
    ].join("");
    const sharedRecorded = extractAskPromptEntries({ html: sharedFieldsetHtml });

    expect(
      isAskApprovalValid("git restore .", sharedRecorded, {
        isError: false,
        input: { html: sharedFieldsetHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "Yes" },
            { name: "theme", question: "Use dark mode?", answer: "No" },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "yes",\n  "theme": "no"\n}' },
        ],
      }),
    ).toBe(true);

    expect(
      isAskApprovalValid("git restore .", sharedRecorded, {
        isError: false,
        input: { html: sharedFieldsetHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "No" },
            { name: "theme", question: "Use dark mode?", answer: "Yes" },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "no",\n  "theme": "yes"\n}' },
        ],
      }),
    ).toBe(false);

    const { handlers } = await extensionRegistrations(join(EXTENSIONS_DIR, "hygiene.ts"));
    const toolCall = handlers.get("tool_call");
    const toolResult = handlers.get("tool_result");
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "sf-0", input: { command: "git restore ." } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });
    await toolCall?.(
      { toolName: "ask", toolCallId: "sf-ask-1", input: { html: sharedFieldsetHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "sf-ask-1",
        isError: false,
        input: { html: sharedFieldsetHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "Yes" },
            { name: "theme", question: "Use dark mode?", answer: "No" },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "yes",\n  "theme": "no"\n}' },
        ],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "sf-1", input: { command: "git restore ." } },
        { cwd: CWD },
      ),
    ).toBeUndefined();
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "sf-2", input: { command: "git restore ." } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });
  });

  it("rejects conditional or free-text option notes attached to matched answers", () => {
    const html =
      '<form><fieldset><legend>Run git restore .?</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>';
    const recorded = extractAskPromptEntries({ html });

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        input: { html },
        details: {
          answers: [{ fieldId: "confirm", question: "Run git restore .?", answer: "Yes" }],
          notes: [{ fieldId: "confirm", option: "Yes", text: "If all tests pass." }],
        },
        content: [
          {
            type: "text",
            text: 'User answers:\n{\n  "confirm": "yes"\n}\nOption notes:\n- confirm (Yes): If all tests pass.',
          },
        ],
      }),
    ).toBe(false);

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        input: { html },
        details: {
          answers: [
            {
              fieldId: "confirm",
              question: "Run git restore .?",
              answer: "Yes",
              note: "If all tests pass.",
            },
          ],
        },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      }),
    ).toBe(false);

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        content: [
          {
            type: "text",
            text: 'User answers:\n{\n  "confirm": "yes"\n}\nOption notes:\n- confirm (Yes): If all tests pass.',
          },
        ],
      }),
    ).toBe(false);

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        input: { html },
        details: {
          answers: [
            { fieldId: "confirm", question: "Run git restore .?", answer: "Yes" },
            { fieldId: "theme", question: "Use dark mode?", answer: "No" },
          ],
          notes: [{ fieldId: "theme", option: "No", text: "Prefer light mode." }],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "yes",\n  "theme": "no"\n}' },
        ],
      }),
    ).toBe(true);

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        input: { html },
        details: {
          answers: [{ fieldId: "confirm", question: "Run git restore .?", answer: "Yes" }],
          notes: [{ fieldId: "confirm", option: "Yes", text: "Yes, proceed" }],
        },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      }),
    ).toBe(true);
  });

  it.each(["Run git restore .?", "Allow `git restore .`?", "Execute git restore ."])(
    "unlocks git restore . once for exact valid question format %s",
    async (question) => {
      const { handlers } = await extensionRegistrations(join(EXTENSIONS_DIR, "hygiene.ts"));
      const toolCall = handlers.get("tool_call");
      const toolResult = handlers.get("tool_result");
      const html = `<form><fieldset><legend>${question}</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;

      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: "vf-0", input: { command: "git restore ." } },
          { cwd: CWD },
        ),
      ).toMatchObject({ block: true });

      await toolCall?.({ toolName: "ask", toolCallId: "vf-ask", input: { html } }, { cwd: CWD });
      await toolResult?.(
        {
          toolName: "ask",
          toolCallId: "vf-ask",
          isError: false,
          input: { html },
          details: { answers: [{ name: "confirm", question, answer: "Yes" }] },
          content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
        },
        { cwd: CWD },
      );

      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: "vf-1", input: { command: "git restore ." } },
          { cwd: CWD },
        ),
      ).toBeUndefined();
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: "vf-2", input: { command: "git restore ." } },
          { cwd: CWD },
        ),
      ).toMatchObject({ block: true });
    },
  );

  it("distinguishes standalone trailing dot argument from trailing sentence period in ask questions", async () => {
    const dotArgQuestion = "Execute git clean -fd .";
    const dotArgHtml = `<form><fieldset><legend>${dotArgQuestion}</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;
    const periodQuestion = "Execute git clean -fd.";
    const periodHtml = `<form><fieldset><legend>${periodQuestion}</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;

    expect(
      isAskApprovalValid("git clean -fd", extractAskPromptEntries({ html: dotArgHtml }), {
        isError: false,
        input: { html: dotArgHtml },
        details: { answers: [{ name: "confirm", question: dotArgQuestion, answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      }),
    ).toBe(false);
    expect(
      isAskApprovalValid("git clean -fd .", extractAskPromptEntries({ html: dotArgHtml }), {
        isError: false,
        input: { html: dotArgHtml },
        details: { answers: [{ name: "confirm", question: dotArgQuestion, answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      }),
    ).toBe(true);
    expect(
      isAskApprovalValid("git clean -fd", extractAskPromptEntries({ html: periodHtml }), {
        isError: false,
        input: { html: periodHtml },
        details: { answers: [{ name: "confirm", question: periodQuestion, answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      }),
    ).toBe(true);

    const { handlers } = await extensionRegistrations(join(EXTENSIONS_DIR, "hygiene.ts"));
    const toolCall = handlers.get("tool_call");
    const toolResult = handlers.get("tool_result");

    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "td-0", input: { command: "git clean -fd" } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });
    await toolCall?.(
      { toolName: "ask", toolCallId: "td-ask-0", input: { html: dotArgHtml } },
      { cwd: CWD },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "td-ask-0",
        isError: false,
        input: { html: dotArgHtml },
        details: { answers: [{ name: "confirm", question: dotArgQuestion, answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      },
      { cwd: CWD },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "td-1", input: { command: "git clean -fd" } },
        { cwd: CWD },
      ),
    ).toMatchObject({ block: true });

    for (const [idx, [command, question, html]] of [
      ["git clean -fd .", dotArgQuestion, dotArgHtml],
      ["git clean -fd", periodQuestion, periodHtml],
    ].entries()) {
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `td-ok-pre-${idx}`, input: { command } },
          { cwd: CWD },
        ),
      ).toMatchObject({ block: true });
      await toolCall?.(
        { toolName: "ask", toolCallId: `td-ok-ask-${idx}`, input: { html } },
        { cwd: CWD },
      );
      await toolResult?.(
        {
          toolName: "ask",
          toolCallId: `td-ok-ask-${idx}`,
          isError: false,
          input: { html },
          details: { answers: [{ name: "confirm", question, answer: "Yes" }] },
          content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
        },
        { cwd: CWD },
      );
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `td-ok-1-${idx}`, input: { command } },
          { cwd: CWD },
        ),
      ).toBeUndefined();
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `td-ok-2-${idx}`, input: { command } },
          { cwd: CWD },
        ),
      ).toMatchObject({ block: true });
    }
  });

  it("evaluates only the matching fieldset answer in multi-question ask forms", () => {
    const multiHtml = [
      "<form>",
      '<fieldset><legend>Run git restore .?</legend><label><input type="radio" name="confirm" value="later"> Later</label><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset>',
      '<fieldset><legend>Use dark mode?</legend><label><input type="radio" name="theme" value="yes"> Yes</label></fieldset>',
      "</form>",
    ].join("");
    const recorded = extractAskPromptEntries({ html: multiHtml });

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        input: { html: multiHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "Later" },
            { name: "theme", question: "Use dark mode?", answer: "Yes" },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "later",\n  "theme": "yes"\n}' },
        ],
      }),
    ).toBe(false);

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        details: {
          answers: [
            { fieldId: "confirm", answer: "Later" },
            { fieldId: "theme", answer: "Yes" },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "later",\n  "theme": "yes"\n}' },
        ],
      }),
    ).toBe(false);

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "later",\n  "theme": "yes"\n}' },
        ],
      }),
    ).toBe(false);

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        input: { html: multiHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "Yes" },
            { name: "theme", question: "Use dark mode?", answer: "No" },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "yes",\n  "theme": "no"\n}' },
        ],
      }),
    ).toBe(true);

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        input: { html: multiHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "Yes, run git restore ." },
            { name: "theme", question: "Use dark mode?", answer: "No" },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "Yes, run git restore ."\n}' },
        ],
      }),
    ).toBe(true);

    expect(
      isAskApprovalValid("git restore .", recorded, {
        isError: false,
        input: { html: multiHtml },
        details: {
          answers: [
            {
              name: "confirm",
              question: "Run git restore .?",
              answer: "Yes, run git restore . only after tests",
            },
          ],
        },
        content: [],
      }),
    ).toBe(false);
  });

  it.each([
    "git restore .",
    "git branch -D main",
    "ssh prod 'git restore .'",
    "gh -R o/r release delete v1 --yes",
  ])("accepts exact-command ask approval for %s", (command) => {
    const html = `<form><fieldset><legend>Run ${command}?</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;
    const recorded = extractAskPromptEntries({ html });
    expect(
      isAskApprovalValid(command, recorded, {
        isError: false,
        input: { html },
        details: { answers: [{ name: "confirm", question: `Run ${command}?`, answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      }),
    ).toBe(true);
    expect(
      isAskApprovalValid(command, recorded, {
        isError: false,
        input: { html },
        details: {
          answers: [{ name: "confirm", question: `Run ${command}?`, answer: `Allow ${command}` }],
        },
        content: [
          {
            type: "text",
            text: `User answers:\n${JSON.stringify({ confirm: `Allow ${command}` })}`,
          },
        ],
      }),
    ).toBe(true);
  });
  it("blocks dangerous bash and eval calls through tool_call and allows valid ones", async () => {
    const { handlers } = await extensionRegistrations(join(EXTENSIONS_DIR, "hygiene.ts"));
    const toolCall = handlers.get("tool_call");
    expect(toolCall).toBeDefined();

    const blockedBash = await toolCall?.(
      { toolName: "bash", toolCallId: "b1", input: { command: "git push -f origin main" } },
      { cwd: CWD },
    );
    expect(blockedBash).toMatchObject({ block: true });

    const dataDir = process.env["XDG_DATA_HOME"]?.trim() || join(homedir(), ".local", "share");
    const allowedBash = await toolCall?.(
      {
        toolName: "bash",
        toolCallId: "b2",
        input: { command: `git worktree add '${join(dataDir, "agent-worktrees", "repo", "wt")}'` },
      },
      { cwd: CWD },
    );
    expect(allowedBash).toBeUndefined();

    const blockedEval = await toolCall?.(
      { toolName: "eval", toolCallId: "e1", input: { code: "shutil.rmtree('/tmp/x')" } },
      { cwd: CWD },
    );
    expect(blockedEval).toMatchObject({ block: true });

    const allowedEval = await toolCall?.(
      { toolName: "eval", toolCallId: "e2", input: { code: 'os.remove("/tmp/file.txt")' } },
      { cwd: CWD },
    );
    expect(allowedEval).toBeUndefined();
  });

  it("supports preparsed segments in guardBashSegments and detectResources", () => {
    const command = "docker run -d --rm img";
    const segments = scopedSegments(command, ROOT_SCOPE);
    expect(guardBashSegments(segments, CWD, HOME, BASE_ENV, false)).toBeUndefined();
    const id = "abcdef012345".repeat(5) + "abcd";
    const detected = detectResources(command, CWD, `${id}\n`, HOME, process.platform, segments);
    expect(detected.resources).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")(
    "batches docker ps queries once per target when checking multiple tracked containers",
    async () => {
      const bin = sandbox();
      const log = join(bin, "docker.log");
      const fakeDocker = join(bin, "docker");
      const id1 = "111111111111";
      const id2 = "222222222222";
      const id3 = "333333333333";
      writeFileSync(
        fakeDocker,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nprintf '%s\\n%s\\n' '${id1}' '${id3}'\n`,
      );
      chmodSync(fakeDocker, 0o755);

      const savedPath = process.env["PATH"];
      process.env["PATH"] = `${bin}:${savedPath ?? ""}`;
      try {
        const target: DockerTarget = { environment: {}, options: [] };
        const resources: Array<HygieneResource> = [
          { kind: "container", id: id1, down: `docker stop ${id1}`, docker: target },
          { kind: "container", id: id2, down: `docker stop ${id2}`, docker: target },
          { kind: "container", id: id3, down: `docker stop ${id3}`, docker: target },
        ];
        const cache = createDockerCheckCache(resources);
        const results = await Promise.all(
          resources.map((resource) => stillExists(resource, undefined, cache)),
        );
        expect(results).toEqual([true, false, true]);
        const calls = readFileSync(log, "utf8").trim().split("\n");
        expect(calls).toEqual(["ps -aq"]);
      } finally {
        process.env["PATH"] = savedPath;
      }
    },
  );
});
