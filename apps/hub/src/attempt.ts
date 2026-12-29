import { Effect } from "effect";

/**
 * Runs `run`, whose rejections nobody can act on, such as a query's while the database is
 * unreachable: they become defects, wrapped in `UnknownError`, so a call's failures are only the
 * refusals its contract declares. `refusal` picks out what `run` throws as a refusal, which stays a
 * failure.
 */
export function attempt<A, E = never>(
  run: (signal: AbortSignal) => Promise<A>,
  refusal?: (thrown: unknown) => E | undefined,
): Effect.Effect<A, E> {
  return Effect.tryPromise(run).pipe(
    Effect.catch((error) => {
      const refused = refusal?.(error.cause);
      return refused === undefined ? Effect.die(error) : Effect.fail(refused);
    }),
  );
}
