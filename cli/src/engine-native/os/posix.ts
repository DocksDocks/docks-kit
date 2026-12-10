import { Result } from "effect";

import type { HintedTool, HostOs } from "./types";

type PackageManagerHints = Readonly<Record<HintedTool, string>>;

interface PosixHostInputs {
  readonly id: HostOs["id"];
  readonly toolchainOs: HostOs["toolchainOs"];
  readonly packageManagerHints: PackageManagerHints;
}

export function posixHost(inputs: PosixHostInputs): HostOs {
  return {
    id: inputs.id,
    toolchainOs: inputs.toolchainOs,
    executableSuffixes: [""],
    invoke: (executablePath, args) => Result.succeed({ command: executablePath, args }),
    bunExecutableName: "bun",

    bunSearch: [
      { base: "bunRoot", rest: ["bin", "bun"] },
      { base: "home", rest: [".bun", "bin", "bun"] },
      { base: "home", rest: [".local", "bin", "bun"] },
    ],
    bunInstaller: (pin, directory) => {
      const scriptPath = `${directory}/install.sh`;
      return {
        scriptPath,
        download: {
          command: "curl",
          args: ["-fsSL", "https://bun.sh/install", "-o", scriptPath],
        },
        run: {
          command: "bash",
          args: [scriptPath, `bun-v${pin}`],
        },
      };
    },
    installHint: (tool) => inputs.packageManagerHints[tool],
  };
}
