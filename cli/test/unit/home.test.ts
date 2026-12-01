import { homedir } from "node:os";
import { describe, expect, it } from "vitest";

import { engineHome } from "../../src/engine-native/home";

describe("engineHome", () => {
  it("resolves the engine home from HOME with a homedir fallback", () => {
    expect(engineHome({ HOME: "/fixture/home" }, "linux")).toBe("/fixture/home");
    expect(engineHome({}, "linux")).toBe(homedir());
    expect(engineHome({ HOME: "" }, "darwin")).toBe(homedir());
  });

  it("resolves the engine home from USERPROFILE on Windows and ignores HOME", () => {
    expect(engineHome({ HOME: "C:\\msys64\\home\\u", USERPROFILE: "C:\\Users\\u" }, "win32")).toBe(
      "C:\\Users\\u",
    );
    expect(engineHome({ HOME: "C:\\msys64\\home\\u" }, "win32")).toBe(homedir());
    expect(engineHome({ HOME: "C:\\msys64\\home\\u", USERPROFILE: "" }, "win32")).toBe(homedir());
  });
});
