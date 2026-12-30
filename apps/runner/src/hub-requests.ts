import { ORPCError } from "@orpc/client";
import { problemOf } from "contract";
import { Data, Duration, Effect, Schedule } from "effect";
import ensureError from "ensure-error";

// The Runner's requests for a job's files, which wait out a hub that restarts or whose database is
// unreachable.

/** A request that failed: why, and whether asking again may help. */
export class HubRequestFailed extends Data.TaggedError("HubRequestFailed")<{
  reason: string;
  transient: boolean;
  cause?: unknown;
}> {}

/** How long a request is made again while the hub cannot answer, beside the time one may take. */
const RETRY_DEADLINE = Duration.minutes(5);

/**
 * How a request is made again while the hub cannot answer: waits of about 1 s growing to 30 s, each
 * varied so Runners do not ask together.
 */
const RETRIES = Schedule.min([
  Schedule.exponential(Duration.seconds(1)),
  Schedule.spaced(Duration.seconds(30)),
]).pipe(Schedule.jittered);

/**
 * Makes `request` until the hub answers it, each time for at most `timeout`, so a hub that stops
 * answering is asked again. `notFound` says what the hub's 404 means, which asking again cannot
 * change.
 */
export function requestHub<A>(
  request: (signal: AbortSignal) => Promise<A>,
  { timeout, notFound }: { timeout: Duration.Duration; notFound: string },
): Effect.Effect<A, HubRequestFailed> {
  const unanswered = (after: Duration.Duration, transient: boolean) => () =>
    Effect.fail(
      new HubRequestFailed({
        reason: `the hub did not take or answer it within ${Duration.format(after)}`,
        transient,
      }),
    );
  // One attempt that takes all its time is still made again.
  const limit = Duration.sum(timeout, RETRY_DEADLINE);
  return Effect.tryPromise({
    try: request,
    catch: (cause) => {
      // What `request` itself found wrong.
      if (cause instanceof HubRequestFailed) return cause;
      // The status of an answer from the hub's side, a proxy's included, from the Problem Details
      // the contract's link keeps; an error oRPC raises itself, such as an answer the contract does
      // not allow, has none. Any other failure is the hub not reached, or its answer broken off.
      const status = cause instanceof ORPCError ? (problemOf(cause)?.status ?? 0) : 503;
      if (status === 404)
        return new HubRequestFailed({ reason: notFound, transient: false, cause });
      return new HubRequestFailed({
        reason: ensureError(cause).message,
        transient: status === 429 || status >= 500,
        cause,
      });
    },
  }).pipe(
    // Interrupting the request aborts it through its signal.
    Effect.timeoutOrElse({ duration: timeout, orElse: unanswered(timeout, true) }),
    Effect.retry({ schedule: RETRIES, while: (failed) => failed.transient }),
    // The schedule's limit is checked between attempts, so the last attempt could run past it.
    Effect.timeoutOrElse({ duration: limit, orElse: unanswered(limit, false) }),
  );
}
