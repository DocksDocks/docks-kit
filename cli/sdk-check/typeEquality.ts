/**
 * The type equality helpers of the witness. A plain two-way assignability check accepts `any`
 * against an ordinary field type such as `string`, so an SDK field that turned into `any` would
 * pass it; `Same` rejects `any` on either side first. `HelperChecks` holds the helpers to that rule,
 * so the SDK type check fails when they lose it. The file imports nothing.
 */

/** `true` only when `T` is `any`: only `any` makes `1 & T` accept `0`. */
type IsAny<T> = 0 extends 1 & T ? true : false;

/** `true` only when neither side is `any` and `Actual` and `Expected` are assignable to each other. */
export type Same<Actual, Expected> =
  IsAny<Actual> extends true
    ? false
    : IsAny<Expected> extends true
      ? false
      : [Actual] extends [Expected]
        ? [Expected] extends [Actual]
          ? true
          : false
        : false;

export type StandsIn<Actual, Declared> =
  IsAny<Actual> extends true
    ? false
    : IsAny<Declared> extends true
      ? false
      : [Actual] extends [Declared]
        ? true
        : false;

/** Compiles only when `Condition` is `true`. */
export type Holds<Condition extends true> = Condition;

/** `any` on either side never counts as the same type. */
export type HelperChecks = [
  Holds<Same<Same<any, string>, false>>,
  Holds<Same<Same<string, any>, false>>,
  Holds<Same<Same<any, any>, false>>,
  Holds<Same<StandsIn<any, string>, false>>,
  Holds<Same<StandsIn<string, any>, false>>,
];
