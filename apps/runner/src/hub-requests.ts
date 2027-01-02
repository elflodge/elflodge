import { ORPCError } from "@orpc/client";
import { problemOf } from "contract";
import { Data, Duration, Effect, Schedule } from "effect";
import ensureError from "ensure-error";

// The Runner's requests for a job's files and Secrets, which wait out a hub that restarts or whose
// database is unreachable.

/** A request that failed: why, and whether asking again may help. */
export class HubRequestFailed extends Data.TaggedError("HubRequestFailed")<{
  reason: string;
  transient: boolean;
  cause?: unknown;
}> {}

/**
 * How a request is made again while the hub cannot answer: for five minutes after it first failed,
 * with waits of about 1 s growing to 30 s, each varied so Runners do not ask together.
 */
const RETRIES = Schedule.min([
  Schedule.exponential(Duration.seconds(1)),
  Schedule.spaced(Duration.seconds(30)),
]).pipe(Schedule.jittered, Schedule.upTo({ duration: "5 minutes" }));

/**
 * The slowest a transfer may go before it counts as stalled: a judgement, not a measurement, about
 * half a megabit a second. 100 MiB then takes 27 minutes, within what the Node hub allows a request.
 */
const SLOWEST_BYTES_PER_SECOND = 64 * 1024;

/** How long one transfer of a file of `sizeBytes` may take. */
export function transferTimeout(sizeBytes: number) {
  return Duration.sum(Duration.minutes(1), Duration.seconds(sizeBytes / SLOWEST_BYTES_PER_SECOND));
}

/**
 * Makes `request` until the hub answers it, each time for at most `timeout`, so a hub that stops
 * answering is asked again. `notFound` says what the hub's 404 means, which asking again cannot
 * change.
 */
export function requestHub<A>(
  request: (signal: AbortSignal) => Promise<A>,
  { timeout, notFound }: { timeout: Duration.Duration; notFound: string },
): Effect.Effect<A, HubRequestFailed> {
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
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new HubRequestFailed({
            reason: `the hub did not take or answer it within ${Duration.format(timeout)}`,
            transient: true,
          }),
        ),
    }),
    Effect.retry({ schedule: RETRIES, while: (failed) => failed.transient }),
  );
}
