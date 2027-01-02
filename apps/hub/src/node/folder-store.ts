import { createWriteStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { Effect, Layer, Stream } from "effect";
import ensureError from "ensure-error";

import { FileStore } from "../file-store.ts";

/**
 * Files in the folder `root` on the hub's disk, made if it is missing. A key's `/` makes folders, as
 * a bucket's tools show it. Fails at start when the hub cannot write there, rather than at the first
 * upload.
 */
export function folderStoreLayer(root: string): Layer.Layer<FileStore, Error> {
  const fileAt = (key: string) => path.join(root, key);
  const store = {
    archives: false,
    put: (key, _sizeBytes, body) =>
      Effect.tryPromise(async (signal) => {
        const file = fileAt(key);
        await mkdir(path.dirname(file), { recursive: true });
        // Written in place, as nothing reads a key before its upload is done.
        // `flush` has the disk hold the bytes before the database names them.
        await pipeline(body, createWriteStream(file, { flags: "wx", flush: true }), { signal });
      }).pipe(Effect.orDie),
    get: (key, range) =>
      // Opened before answering, so a missing file fails the request rather than its body.
      Effect.promise(async () => {
        const handle = await open(fileAt(key));
        return Stream.toReadableStream(
          Stream.fromAsyncIterable<Uint8Array, Error>(
            handle.createReadStream(range && { start: range.start, end: range.end - 1 }),
            ensureError,
          ),
        );
      }),
    delete: (key) => Effect.promise(() => rm(fileAt(key), { force: true })),
  } satisfies FileStore["Service"];
  const checked = Effect.tryPromise({
    try: async () => {
      await mkdir(root, { recursive: true });
      const probe = path.join(root, ".writable");
      await (await open(probe, "w")).close();
      // Another hub starting on the same folder may have removed it already.
      await rm(probe, { force: true });
    },
    catch: (error) =>
      new Error(
        `The hub cannot write files in ${root}, which DATA_DIR names: ${ensureError(error).message}`,
      ),
  });
  return Layer.effect(FileStore, Effect.as(checked, store));
}
