import { Context, Effect, Layer } from "effect";

import { errorMessage } from "./errorText";
import type {
  OmpYamlReader as OmpYamlReaderService,
  YamlReadFailure as OmpYamlReadFailure,
} from "./ompFastMode";

const OmpYamlReaderTag = Context.Service<
  OmpYamlReaderService,
  { readonly read: (text: string) => Effect.Effect<unknown, OmpYamlReadFailure> }
>("docks-kit/engine-native/OmpYamlReader");

export const OmpYamlReader = {
  layer: Layer.succeed(OmpYamlReaderTag, {
    read: (text) =>
      Effect.suspend(() => {
        try {
          return Effect.succeed(Bun.YAML.parse(text));
        } catch (cause) {
          const message = errorMessage(cause);
          return Effect.promise(() => import("./ompFastMode")).pipe(
            Effect.flatMap(({ YamlReadFailure }) => Effect.fail(new YamlReadFailure({ message }))),
          );
        }
      }),
  }),
};
