import { describe, expect, it } from "vitest";
import { gitEnv } from "../lib/gitFixture";

describe("gitEnv", () => {
  it("drops an inherited git variable in any letter case and keeps an explicit override", () => {
    const env = gitEnv(
      { GIT_DIR: "/explicit" },
      {
        GIT_INDEX_FILE: "/host/index",
        git_dir: "/host/repository",
        Git_Work_Tree: "/host/tree",
        GITHUB_TOKEN: "token",
        PATH: "/bin",
      },
    );
    expect(env["GIT_DIR"]).toBe("/explicit");
    expect(env).not.toHaveProperty("GIT_INDEX_FILE");
    expect(env).not.toHaveProperty("git_dir");
    expect(env).not.toHaveProperty("Git_Work_Tree");
    expect(env["GITHUB_TOKEN"]).toBe("token");
    expect(env["PATH"]).toBe("/bin");
  });
});
