import { ConfigProvider, Effect, type Layer } from "effect";
import { describe, expect, inject, test } from "vite-plus/test";

import { bucketStoreLayer, FileStore } from "../src/file-store.ts";
import { folderStoreLayer } from "../src/node/folder-store.ts";
import { hubSettings, readConfig } from "../src/settings.ts";

// A Node hub keeps files in a folder or a bucket; the suite's Node hub uses a folder, and its Workers
// hub a bucket. Here both stores run on Node.

const ENV = { BETTER_AUTH_SECRET: "secret", HUB_URL: "http://localhost" };

function fileStoreSettings(env: Record<string, string>) {
  return readConfig(hubSettings, ConfigProvider.fromEnv({ env: { ...ENV, ...env } })).fileStore;
}

function layerOf(kind: "node" | "workers"): Layer.Layer<FileStore, Error> {
  const settings = fileStoreSettings(inject("fileStores")[kind]);
  return settings.kind === "bucket" ? bucketStoreLayer(settings) : folderStoreLayer(settings.path);
}

describe.skipIf(inject("hub") !== "node").each([
  ["a folder", "node"],
  ["a bucket", "workers"],
] as const)("%s", (_name, kind) => {
  function withStore<A>(use: (files: FileStore["Service"]) => Effect.Effect<A>) {
    return Effect.runPromise(FileStore.use(use).pipe(Effect.provide(layerOf(kind))));
  }

  test("keeps a file whole until it is deleted, and deletes one that is not there", async () => {
    const key = `blobs/${crypto.randomUUID()}`;
    const content = crypto.getRandomValues(new Uint8Array(65_536));
    await withStore((files) => files.put(key, content.length, new Blob([content]).stream()));
    const body = await withStore((files) => files.get(key));
    expect(await new Response(body).bytes()).toEqual(content);
    await withStore((files) => files.delete(key));
    await withStore((files) => files.delete(key));
    await expect(withStore((files) => files.get(key))).rejects.toThrow();
  });

  test("keeps nothing of an upload that breaks off", async () => {
    const key = `blobs/${crypto.randomUUID()}`;
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1000));
      },
      pull(controller) {
        controller.error(new Error("The caller went away"));
      },
    });
    await expect(withStore((files) => files.put(key, 2000, broken))).rejects.toThrow();
    await expect(withStore((files) => files.get(key))).rejects.toThrow();
  });
});

test("the hub refuses a bucket without what it takes to reach it", () => {
  const keys = { S3_ACCESS_KEY_ID: "key", S3_SECRET_ACCESS_KEY: "secret" };
  const bucket = { FILE_STORE: "s3://files", ...keys };
  expect(() => fileStoreSettings({})).toThrow("FILE_STORE");
  expect(() => fileStoreSettings({ FILE_STORE: "s3://files" })).toThrow("S3_ACCESS_KEY_ID");
  expect(() => fileStoreSettings({ ...bucket, S3_SECRET_ACCESS_KEY: "" })).toThrow(
    "S3_SECRET_ACCESS_KEY",
  );
  expect(() => fileStoreSettings(bucket)).toThrow("S3_ENDPOINT");
  expect(() => fileStoreSettings({ ...bucket, FILE_STORE: "s3://files/folder" })).toThrow(
    "s3://<name>",
  );
  // AWS's own needs no endpoint, and another store's no region.
  expect(fileStoreSettings({ ...bucket, S3_REGION: "eu-west-1" })).toMatchObject({
    region: "eu-west-1",
  });
  expect(fileStoreSettings({ ...bucket, S3_ENDPOINT: "http://localhost:9000" })).toMatchObject({
    bucket: "files",
    region: "auto",
  });
});
