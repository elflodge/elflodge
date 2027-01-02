import { Effect, Layer } from "effect";
import ensureError from "ensure-error";
import { HTTPException } from "hono/http-exception";

import { createApp } from "./app.ts";
import { databaseAndAuthLayer } from "./auth/auth.ts";
import { bucketStoreLayer } from "./file-store.ts";
import { RunnerConnections } from "./platform.ts";
import {
  authSettings,
  hubSettings,
  jobDataRetentionLayer,
  jobLimitSettingsLayer,
  readConfig,
} from "./settings.ts";
import { sweep } from "./sweep.ts";

export { RunnerConnection } from "./runner-connection.ts";

// The hub on Cloudflare Workers: each request opens its own database connection through Hyperdrive,
// and a Durable Object per Runner holds the Runner's WebSocket.

/** The hub's settings, read for each request from the Worker's variables and secrets. */
function readSettings() {
  try {
    const { fileStore, ...settings } = readConfig(hubSettings);
    if (fileStore.kind === "folder") {
      throw new Error("The hub is not configured: S3_BUCKET: Required, as Workers have no disk");
    }
    return { ...settings, fileStore };
  } catch (error) {
    // Without them Better Auth would guess the URL from each request, which its docs warn against,
    // and sign sessions with a development secret; a hub missing either answers no request that
    // needs them, though the dashboard's files and the redirect from `/` still answer. Wrangler
    // refuses to deploy without them, so this catches a secret removed from a live hub, or a setting
    // Wrangler cannot check, such as a limit's default above its maximum: its callers learn only
    // that it is unavailable, and the operator finds which setting in the logs.
    console.error(ensureError(error).message);
    throw new HTTPException(503);
  }
}

/** A stream that sends its length, `sizeBytes`, which Workers leave out of one made in JavaScript. */
function fixedLengthStream(sizeBytes: number) {
  return new FixedLengthStream(sizeBytes);
}

/** The Workers platform's services for one request. */
function workersLayer(env: Env) {
  const settings = readSettings();
  return Layer.mergeAll(
    // Hyperdrive pools by transaction, so the driver's processID cannot identify the backend to
    // cancel. Kysely uses 'ignore query' on interruption. At compatibility date 2026-10-06,
    // client disconnects do not abort request.signal without enable_request_signal.
    databaseAndAuthLayer(env.HYPERDRIVE.connectionString, authSettings(settings)),
    bucketStoreLayer(settings.fileStore, fixedLengthStream),
    jobLimitSettingsLayer(settings),
    jobDataRetentionLayer(settings),
    Layer.succeed(RunnerConnections, {
      drop: (runnerId) =>
        Effect.orDie(
          Effect.tryPromise(() => env.RUNNER_CONNECTION.getByName(runnerId).dropConnections()),
        ),
      hint: (runnerId) =>
        Effect.orDie(
          Effect.tryPromise(() => env.RUNNER_CONNECTION.getByName(runnerId).requestSync()),
        ),
    }),
  );
}

const app = createApp<Env>({
  run: (env, effect) => Effect.runPromise(Effect.provide(effect, workersLayer(env))),
  acceptRunner: (env, request, runnerId) =>
    env.RUNNER_CONNECTION.getByName(runnerId).fetch(request),
  fixedLengthStream,
  hubUrl: () => readSettings().hubUrl,
});

export default {
  fetch: app.fetch,
  // The hourly Cron Trigger sweeps what nothing uses any longer. Cloudflare
  // records a failure with this invocation and the next trigger tries again.
  scheduled: (_controller, env, context) => {
    context.waitUntil(
      Effect.runPromise(
        sweep.pipe(Effect.tapCause(Effect.logError), Effect.provide(workersLayer(env))),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
