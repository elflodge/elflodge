import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer } from "testcontainers";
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
  const resources = new AsyncDisposableStack();
  try {
    const [database, store] = await Promise.all([
      new PostgreSqlContainer("postgres:19-alpine").start().then((it) => resources.use(it)),
      // An S3-compatible server in one small image that makes its bucket at start.
      new GenericContainer("ghcr.io/shyim/local-s3:0.2.0")
        .withEnvironment({ S3_BUCKETS: "files", S3_ACCOUNT_ADMIN: "test-key:test-secret" })
        .withExposedPorts(9000)
        .start()
        .then((it) => resources.use(it)),
    ]);
    const databaseUrl = database.getConnectionUri();
    await migrateDatabase(databaseUrl);
    project.provide("databaseUrl", databaseUrl);
    const folder = await mkdtemp(path.join(tmpdir(), "hub-files-"));
    resources.defer(() => rm(folder, { recursive: true }));
    project.provide("fileStores", {
      node: { FILE_STORE: folder },
      workers: {
        FILE_STORE: "s3://files",
        S3_ENDPOINT: `http://${store.getHost()}:${store.getMappedPort(9000)}`,
        S3_ACCESS_KEY_ID: "test-key",
        S3_SECRET_ACCESS_KEY: "test-secret",
      },
    });
  } catch (error) {
    // Setup failed before Vitest could register teardown. Keep both errors if stopping also fails.
    await using _ = resources;
    throw error;
  }
  return () => resources.disposeAsync();
}
