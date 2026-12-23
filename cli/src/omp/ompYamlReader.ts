import { Context, Effect, Layer, Schema } from "effect";

import { errorMessage } from "../runtime/errorText";

export class YamlReadFailure extends Schema.TaggedError<
  YamlReadFailure,
  { readonly brand: unique symbol }
>()("YamlReadFailure", { message: Schema.String }) {}

export class OmpYamlReader extends Context.Service<
  OmpYamlReader,
  { readonly read: (text: string) => Effect.Effect<unknown, YamlReadFailure> }
>()("docks-kit/engine-native/OmpYamlReader") {
  static readonly layer = Layer.succeed(
    OmpYamlReader,
    OmpYamlReader.of({
      read: (text) =>
        Effect.suspend(() => {
          try {
            return Effect.succeed(Bun.YAML.parse(text));
          } catch (cause) {
            return Effect.fail(new YamlReadFailure({ message: errorMessage(cause) }));
          }
        }),
    }),
  );
}
