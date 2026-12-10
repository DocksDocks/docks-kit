import { Effect } from "effect";

export const processExited = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (cause) {
      return (
        typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ESRCH"
      );
    }
  });
