import { Context, Effect, Layer } from "effect";

import { databaseAndAuthLayer } from "../auth/auth.ts";
import type { Db } from "../db/database.ts";
import { bucketStoreLayer } from "../file-store.ts";
import { RunnerConnections } from "../platform.ts";
import {
  authSettings,
  type HubSettings,
  jobDataRetentionLayer,
  jobLimitSettingsLayer,
} from "../settings.ts";
import { folderStoreLayer } from "./folder-store.ts";
import { RunnerSockets } from "./runner-sockets.ts";

// The hub in Docker: one process, with one database pool for every request and every Runner's
// WebSocket. Each is acquired in a Layer and released when the runtime is disposed.

/** The process's Runner sockets, which only the Node hub's server reaches. */
export class NodeRunnerSockets extends Context.Service<NodeRunnerSockets, RunnerSockets>()(
  "hub/NodeRunnerSockets",
) {}

/** The folder or the bucket that `settings` name. */
export function fileStoreLayer(settings: HubSettings["fileStore"]) {
  return settings.kind === "bucket" ? bucketStoreLayer(settings) : folderStoreLayer(settings.path);
}

/** The Node platform's services: one database pool, a folder or a bucket for files, and the process's Runner sockets. */
export function nodeServices(settings: HubSettings, connectionString: string) {
  // One Better Auth instance serves every request: unlike on Workers, connections and promises may
  // outlive the request that made them.
  const databaseAndAuth = databaseAndAuthLayer(
    connectionString,
    authSettings(settings),
    // Postgres can cancel a usage SELECT and keep the session, saving a reconnect.
    "cancel query",
  );
  const socketsLayer = Layer.effect(
    NodeRunnerSockets,
    Effect.gen(function* () {
      const services = yield* Effect.context<Db>();
      return yield* Effect.acquireRelease(
        Effect.sync(() => new RunnerSockets(services, settings.reportIntervalMs)),
        (opened) => Effect.sync(() => opened.closeAll()),
      );
    }),
  ).pipe(Layer.provide(databaseAndAuth));
  const connections = Layer.effect(
    RunnerConnections,
    NodeRunnerSockets.use((sockets) =>
      Effect.succeed({
        drop: (runnerId) => Effect.sync(() => sockets.drop(runnerId)),
        hint: (runnerId) => Effect.sync(() => sockets.requestSync(runnerId)),
      }),
    ),
  ).pipe(Layer.provide(socketsLayer));
  return Layer.mergeAll(
    databaseAndAuth,
    socketsLayer,
    connections,
    fileStoreLayer(settings.fileStore),
    jobLimitSettingsLayer(settings),
    jobDataRetentionLayer(settings),
  );
}
