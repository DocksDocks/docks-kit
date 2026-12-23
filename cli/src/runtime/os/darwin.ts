import { posixHost } from "./posix";
import type { HostOs } from "./types";

export const darwin: HostOs = posixHost({
  id: "darwin",
  packageManagerHints: {
    git: "brew install git",
    jq: "brew install jq",
    curl: "brew install curl",
  },
});
