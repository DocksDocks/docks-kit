import { Effect, Schema } from "effect";

import { errnoCode, errorMessage } from "./engine-native/errorText";

export class FileError extends Schema.TaggedError<FileError, { readonly brand: unique symbol }>()(
  "FileError",
  {
    message: Schema.String,
    code: Schema.optional(Schema.String),
  },
) {}

export const fileOperation = <A>(operation: () => A): Effect.Effect<A, FileError> =>
  Effect.try({
    try: operation,
    catch: (error) => new FileError({ message: errorMessage(error), code: errnoCode(error) }),
  });
