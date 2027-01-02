import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import type { TestProject } from "vite-plus/test/node";

import { migrateDatabase } from "../src/db/migrate.ts";

declare module "vite-plus/test" {
  interface ProvidedContext {
    databaseUrl: string;
    /** Where each project's hub keeps files, as its settings: a folder, or a bucket on Workers. */
    fileStores: Record<"node" | "workers", Record<string, string>>;
  }
}

/**
 * Builds the dashboard, which both hubs serve from its build, and starts one migrated Postgres and
 * one S3-compatible store for the test run; the Workers hub reaches the database through Hyperdrive's
 * local connection string. Vite Task replays
 * the dashboard's build when nothing it reads has changed.
 */
export default async function setup(project: TestProject) {
  // Without Vitest's `NODE_ENV`, `test`, with which Vite would build the libraries' development
  // builds: the build the hubs ship.
  const env = { ...process.env };
  delete env.NODE_ENV;
  // First, so a failed build leaves no container behind.
  await promisify(execFile)(
    path.join(import.meta.dirname, "../node_modules/.bin/vp"),
    ["run", "dashboard#build"],
    { env },
  );
  // Node 22, on which CI runs these tests too, has no `AsyncDisposableStack`.
  const stops: (() => Promise<unknown>)[] = [];
  const teardown = async () => {
    await Promise.all(stops.map((stop) => stop()));
  };
  try {
    const started = <T extends StartedTestContainer>(container: T) => {
      stops.push(() => container.stop());
      return container;
    };
    const [database, store] = await Promise.all([
      new PostgreSqlContainer("postgres:19-alpine").start().then(started),
      // An S3-compatible server in one small image that makes its bucket at start.
      new GenericContainer("ghcr.io/shyim/local-s3:0.2.0")
        .withEnvironment({ S3_BUCKETS: "files", S3_ACCOUNT_ADMIN: "test-key:test-secret" })
        .withExposedPorts(9000)
        .start()
        .then(started),
    ]);
    const databaseUrl = database.getConnectionUri();
    await migrateDatabase(databaseUrl);
    project.provide("databaseUrl", databaseUrl);
    const folder = await mkdtemp(path.join(tmpdir(), "hub-files-"));
    stops.push(() => rm(folder, { recursive: true }));
    project.provide("fileStores", {
      node: { DATA_DIR: folder },
      workers: {
        S3_BUCKET: "files",
        S3_ENDPOINT: `http://${store.getHost()}:${store.getMappedPort(9000)}`,
        S3_ACCESS_KEY_ID: "test-key",
        S3_SECRET_ACCESS_KEY: "test-secret",
      },
    });
  } catch (error) {
    // Setup failed before Vitest could register teardown. Keep both errors if stopping also fails.
    await using _ = { [Symbol.asyncDispose]: teardown };
    throw error;
  }
  return teardown;
}
