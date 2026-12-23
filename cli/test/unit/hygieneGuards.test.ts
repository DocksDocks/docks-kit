import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  guardBashCommand,
  guardBashSegments,
  guardEvalCode,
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
    "git push origin :master",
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
    "docker volume prune",
    "docker network prune",
    "docker builder prune",
    "docker buildx prune",
    "docker image prune -a",
    "docker image prune --all",
    "podman system prune",
    "podman volume prune",
    "podman network prune",
    "podman image prune -a",
    "DOCKER_HOST=ssh://prod docker rm c",
    "DOCKER_HOST=tcp://10.0.0.5:2376 docker compose down",
    "docker -H ssh://prod stop c",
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
    "helm uninstall app",
    "wrangler delete",
    "terraform destroy",
    "pulumi destroy",
    "aws s3 rb s3://prod-bucket",
    "gcloud compute instances delete vm-1",
    "az group delete --name prod",
    "fly apps destroy my-app",
    "rclone purge prod:bucket",
    "rclone sync ./dist prod:bucket",
    "gh repo delete org/repo",
    "gh release delete v1.0.0",
    "gh api -X DELETE repos/org/repo",
    "gh api --method=DELETE repos/org/repo",
    'psql -h prod.db.internal -c "DROP TABLE users"',
    'mysql --host=prod.db -e "DROP DATABASE app"',
    'psql postgres://user:pw@prod.db/app -c "TRUNCATE TABLE sessions"',
    'mongosh "mongodb+srv://prod.cluster/app" --eval "db.dropDatabase()"',
    "redis-cli -h prod.redis FLUSHALL",
    "ssh prod rm -rf /srv/app",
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
    "rm /workspace/repo/temp.log",
    "rm -f /dev/null",
    "shred --random-source /dev/urandom /tmp/artifact.bin",
    "rm x < /dev/sda",
    "git worktree add /home/tester/.local/share/agent-worktrees/docks-kit/feat-1 -b feat-1",
    "git -C /workspace/repo worktree add -b feat-2 /var/data/agent-worktrees/repo/wt main",
    "git push",
    "git push -u origin HEAD",
    'git commit -m "feat: add guard" && git push',
    "git push && gh pr create --draft",
    'git push -u origin "$branch"',
    "git push origin HEAD && echo $?",
    "git push --force-with-lease origin feat/autonomy",
    "git push --follow-tags origin main",
    "git push -v origin main",
    "git push origin --delete feat/old",
    "git branch -D feat/old",
    "git branch -df feat/old",
    "git config --get core.hooksPath",
    "git config get core.hooksPath",
    "git config core.hooksPath",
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
    "podman rm c1",
    "podman volume rm v1",
    "podman compose down --volumes",
    "podman --connection staging rm c1",
    'sqlite3 app.db "DROP TABLE users"',
    'psql -c "DROP TABLE users"',
    'psql -h localhost -c "DROP TABLE users"',
    'psql -h 127.0.0.1 -c "DROP TABLE users"',
    'psql -h /var/run/postgresql -c "DROP TABLE users"',
    'psql -h staging-db.internal -c "DROP TABLE users"',
    'mysql -h 127.0.0.1 -e "DROP DATABASE test"',
    'mongosh --eval "db.dropDatabase()"',
    "redis-cli FLUSHDB",
    "redis-cli -h 127.0.0.1 FLUSHALL",
    "gh run delete 12345",
    "gh cache delete 67890",
    "gh pr create --draft",
    "gh api repos/org/repo",
    "gh api repos/org/repo -- -X DELETE",
    "kubectl -n staging delete pod web-1",
    "kubectl --context my-app-dev delete deployment api",
    "helm uninstall app --namespace preview-pr-4",
    "wrangler delete --env dev",
    "fly apps destroy --app my-app-staging",
    "supabase branches delete dev",
    "neonctl branches delete preview-1",
    "pscale branch delete mydb test",
    "aws s3 rb s3://my-app-staging-bucket",
    "gcloud compute instances delete vm-1 --project my-dev-proj",
    "terraform destroy -var env=staging",
    "pulumi destroy --stack dev",
    "rclone purge staging:bucket",
    "rclone sync a b",
    "ssh staging rm -rf /tmp/cache",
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

  it("respects inherited DOCKER_HOST env when checking docker commands", () => {
    expect(checkBash("docker rm c1", { DOCKER_HOST: "ssh://prod" })?.block).toBe(true);
    expect(
      checkBash("docker rm c1", { DOCKER_HOST: "unix:///var/run/docker.sock" }),
    ).toBeUndefined();
    expect(
      checkBash("env -u DOCKER_HOST docker rm c1", { DOCKER_HOST: "ssh://prod" }),
    ).toBeUndefined();
  });
});

describe("guardEvalCode", () => {
  it.each([
    'sh("rm -rf /tmp/dir")',
    "sh('git push -f origin main')",
    "await sh`git reset --hard`",
    'sh("git worktree add ../bad")',
    "shutil.rmtree('/tmp/dir')",
    "os.removedirs('/tmp/a/b')",
    'fs.rmSync("/tmp/dir", { recursive: true })',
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
    'push("git reset --hard")',
  ])("allows safe single-file and routine eval code: %s", (code) => {
    expect(checkEval(code)).toBeUndefined();
  });
});

describe("hygiene.ts tool_call integration, caching, and Docker stop batching", () => {
  it("blocks dangerous bash and eval calls through tool_call and allows valid ones", async () => {
    const { handlers } = await extensionRegistrations(join(EXTENSIONS_DIR, "hygiene.ts"));
    const toolCall = handlers.get("tool_call");
    expect(toolCall).toBeDefined();

    const blockedBash = await toolCall?.(
      { toolName: "bash", toolCallId: "b1", input: { command: "git push -f origin main" } },
      { cwd: CWD },
    );
    expect(blockedBash).toMatchObject({ block: true });

    const allowedBash = await toolCall?.(
      {
        toolName: "bash",
        toolCallId: "b2",
        input: { command: "git worktree add /home/tester/.local/share/agent-worktrees/repo/wt" },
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

  it("batches docker ps queries once per target when checking multiple tracked containers", async () => {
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
  });
});
