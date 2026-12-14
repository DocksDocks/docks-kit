import { Effect } from "effect";

import { errnoCode } from "./errorText";

export const processExited = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (cause) {
      return errnoCode(cause) === "ESRCH";
    }
  });
