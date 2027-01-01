import { ConfigProvider, Effect } from "effect";
import { describe, expect, inject, test } from "vite-plus/test";

import { FileStore } from "../src/file-store.ts";
import { fileStoreLayer } from "../src/node/layers.ts";
import { hubSettings, readConfig } from "../src/settings.ts";

// A Node hub keeps files in a folder or a bucket; the suite's Node hub uses a folder, and its Workers
// hub a bucket. Here both stores run on Node.

const ENV = { BETTER_AUTH_SECRET: "secret", HUB_URL: "http://localhost" };

function fileStoreSettings(env: Record<string, string>) {
  return readConfig(hubSettings, ConfigProvider.fromEnv({ env: { ...ENV, ...env } })).fileStore;
}

describe.skipIf(inject("hub") !== "node").each([
  ["a folder", "node"],
  ["a bucket", "workers"],
] as const)("%s", (_name, kind) => {
  function withStore<A>(use: (files: FileStore["Service"]) => Effect.Effect<A>) {
    return Effect.runPromise(
      FileStore.use(use).pipe(
        Effect.provide(fileStoreLayer(fileStoreSettings(inject("fileStores")[kind]))),
      ),
    );
  }

  test("keeps a file whole until it is deleted, and deletes one that is not there", async () => {
    const key = `blobs/${crypto.randomUUID()}`;
    const content = crypto.getRandomValues(new Uint8Array(65_536));
    await withStore((files) => files.put(key, content.length, new Blob([content]).stream()));
    const body = await withStore((files) => files.get(key));
    expect(await new Response(body).bytes()).toEqual(content);
    const part = await withStore((files) => files.get(key, { start: 100, end: 40_000 }));
    expect(await new Response(part).bytes()).toEqual(content.slice(100, 40_000));
    await withStore((files) => files.delete(key));
    await withStore((files) => files.delete(key));
    await expect(withStore((files) => files.get(key))).rejects.toThrow();
  });
});

test("the hub refuses a bucket without what it takes to reach it", () => {
  const keys = { S3_ACCESS_KEY_ID: "key", S3_SECRET_ACCESS_KEY: "secret" };
  const bucket = { S3_BUCKET: "files", ...keys };
  expect(() => fileStoreSettings({})).toThrow("DATA_DIR");
  expect(() => fileStoreSettings({ S3_BUCKET: "files" })).toThrow("S3_ACCESS_KEY_ID");
  expect(() => fileStoreSettings({ ...bucket, S3_SECRET_ACCESS_KEY: "" })).toThrow(
    "S3_SECRET_ACCESS_KEY",
  );
  expect(() => fileStoreSettings(bucket)).toThrow("S3_ENDPOINT");
  // As in Compose, which always names a folder, with the bucket's name forgotten.
  expect(() => fileStoreSettings({ DATA_DIR: "/data", ...keys })).toThrow("S3_BUCKET");
  // AWS's own needs no endpoint, and another store's no region.
  expect(fileStoreSettings({ ...bucket, S3_REGION: "eu-west-1" })).toMatchObject({
    region: "eu-west-1",
  });
  expect(
    fileStoreSettings({ DATA_DIR: "/data", ...bucket, S3_ENDPOINT: "http://localhost:9000" }),
  ).toMatchObject({
    bucket: "files",
    region: "auto",
  });
});
