import { win32 } from "node:path";
import { Result } from "effect";

import { p } from "../pathJoin";
import { HostArgumentRefused, type HostOs, type Invocation } from "./types";

const metaCharsRegExp = /([()\][%!^"`<>&|;, *?])/g;

function escapeCommand(arg: string): string {
  return arg.replace(metaCharsRegExp, "^$1");
}

function escapeArgument(arg: string): string {
  let out = "";
  let run = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      run++;
      continue;
    }
    out += ch === '"' ? `${"\\".repeat(2 * run + 1)}"` : `${"\\".repeat(run)}${ch}`;
    run = 0;
  }
  arg = out + "\\".repeat(2 * run);
  arg = `"${arg}"`;

  arg = arg.replace(metaCharsRegExp, "^$1");
  arg = arg.replace(metaCharsRegExp, "^$1");
  return arg;
}

function commandLineRefusal(
  value: string,
  kind: "executable path" | "argument",
): HostArgumentRefused | undefined {
  const unsupported = value.includes("%")
    ? "percent sign (%)"
    : value.includes("\r")
      ? "carriage return (CR)"
      : value.includes("\n")
        ? "line feed (LF)"
        : undefined;
  if (unsupported === undefined) return undefined;

  const executablePercentHint =
    kind === "executable path" && unsupported === "percent sign (%)"
      ? " The tool must be reached through its .exe or moved out of a directory whose name contains a percent sign."
      : "";
  return new HostArgumentRefused({
    message: `${kind} ${JSON.stringify(value)} contains a ${unsupported}, which cannot be escaped on a cmd command line; the caller must pass the value another way.${executablePercentHint}`,
  });
}

function commandInterpreter(environment: NodeJS.ProcessEnv = process.env): string {
  const comSpec = environment["ComSpec"] ?? "";
  if (win32.isAbsolute(comSpec)) return comSpec;
  const systemRoot = environment["SystemRoot"] ?? "";
  const root = win32.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows";
  return win32.join(root, "System32", "cmd.exe");
}

function commandShimInvocation(
  executablePath: string,
  args: ReadonlyArray<string>,
): Result.Result<Invocation, HostArgumentRefused> {
  const refused =
    commandLineRefusal(executablePath, "executable path") ??
    args.reduce<HostArgumentRefused | undefined>(
      (found, arg) => found ?? commandLineRefusal(arg, "argument"),
      undefined,
    );
  if (refused !== undefined) return Result.fail(refused);

  const normalizedPath = win32.normalize(executablePath);
  const commandLine = [escapeCommand(normalizedPath), ...args.map(escapeArgument)].join(" ");
  return Result.succeed({
    command: commandInterpreter(),
    args: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`],
    windowsVerbatimArguments: true,
  });
}

export const windows: HostOs = {
  id: "windows",
  executableSuffixes: [".exe", ".cmd", ".bat", ""],
  invoke: (executablePath, args) =>
    /\.(?:cmd|bat)$/i.test(executablePath)
      ? commandShimInvocation(executablePath, args)
      : Result.succeed({ command: executablePath, args }),
  bunExecutableName: "bun.exe",
  bunSearch: [
    { base: "bunRoot", rest: ["bin", "bun.exe"] },
    { base: "home", rest: [".bun", "bin", "bun.exe"] },
  ],
  bunInstaller: (pin, directory) => {
    const scriptPath = p(directory, "install.ps1");
    return {
      scriptPath,
      download: {
        command: "curl",
        args: ["-fsSL", "https://bun.sh/install.ps1", "-o", scriptPath],
      },
      run: {
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
          "-Version",
          pin,
        ],
      },
    };
  },
  installHint: (tool) => {
    let hint: string;
    switch (tool) {
      case "git":
        hint = "winget install --id Git.Git -e";
        break;
      case "jq":
        hint = "winget install --id jqlang.jq -e";
        break;
      case "curl":
        hint = "winget install --id cURL.cURL -e";
        break;
    }
    return hint;
  },
};
