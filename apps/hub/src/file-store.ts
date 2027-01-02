import { AwsClient } from "aws4fetch";
import { Context, Data, Effect, Layer, Redacted, Schedule } from "effect";

import type { S3Settings } from "./settings.ts";

// Where files' bytes are, apart from the database that names them: a folder on the hub's disk in
// Docker (`node/folder-store.ts`), or an S3-compatible bucket on either platform (ADR 0031).

/** The bytes of a file from `start` up to, not including, `end`. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Keeps each file whole, under a key never used twice. Both stores name a file alike, so an operator
 * can move from one to the other by copying the files. Any failure is a defect, a missing file
 * included: the database names only files the store has taken.
 */
export class FileStore extends Context.Service<
  FileStore,
  {
    /**
     * Whether the store has room of its own, where the hub archives closed jobs (ADR 0059). A folder is
     * usually on the same disk as the database.
     */
    readonly archives: boolean;
    /**
     * Keeps the `sizeBytes` bytes that `body` carries under `key`, reading them no faster than the
     * store takes them. Once it succeeds, they outlast a crash of the hub. One that fails can leave
     * some of them, for `delete`.
     */
    readonly put: (
      key: string,
      sizeBytes: number,
      body: ReadableStream<Uint8Array>,
    ) => Effect.Effect<void>;
    /** The bytes kept under `key`, or those of `range`, read as they are asked for. */
    readonly get: (key: string, range?: ByteRange) => Effect.Effect<ReadableStream<Uint8Array>>;
    /** Deletes what is kept under `key`, if anything. */
    readonly delete: (key: string) => Effect.Effect<void>;
  }
>()("hub/FileStore") {}

class BucketRefusal extends Data.TaggedError("BucketRefusal")<{
  status: number;
  message: string;
}> {}

/**
 * Files in the bucket `settings` names. `fixedLengthStream` is the runtime's own, on Workers, where
 * `fetch` sends a stream's length only when the stream itself carries it, and S3 refuses an upload
 * without one.
 */
export function bucketStoreLayer(
  settings: S3Settings,
  fixedLengthStream?: (sizeBytes: number) => TransformStream<Uint8Array, Uint8Array>,
): Layer.Layer<FileStore> {
  const { bucket, region } = settings;
  const url = new URL(settings.endpoint ?? `https://s3.${region}.amazonaws.com`);
  if (!settings.forcePathStyle) url.hostname = `${bucket}.${url.hostname}`;
  // An endpoint may have a path of its own, as Supabase's does.
  const root = url.href.replace(/\/$/, "") + (settings.forcePathStyle ? `/${bucket}` : "");

  const client = new AwsClient({
    accessKeyId: Redacted.value(settings.accessKeyId),
    secretAccessKey: Redacted.value(settings.secretAccessKey),
    service: "s3",
    region,
    // Ours instead, as these leave out a dropped connection.
    retries: 0,
  });

  /** The store's answer. One that refuses is a failure, unless it `allows` the S3 error code. */
  const send = (key: string, init: RequestInit, allows?: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await client.fetch(`${root}/${key}`, { ...init, signal });
        if (response.ok) return response;
        const error = await response.text();
        if (allows !== undefined && error.includes(`<Code>${allows}</Code>`)) return response;
        const { status } = response;
        throw new BucketRefusal({
          status,
          message: `The bucket answered ${init.method} ${key} with ${status}: ${error}`,
        });
      },
      catch: (error) => error,
    });

  /** Sends again, as often as AWS's own clients do, when the store is busy, failing or cut off. */
  const sendAgain = (...request: Parameters<typeof send>) =>
    send(...request).pipe(
      Effect.retry({
        times: 2,
        schedule: Schedule.exponential("500 millis").pipe(Schedule.jittered),
        while: (error) =>
          !(error instanceof BucketRefusal) || error.status >= 500 || error.status === 429,
      }),
      Effect.orDie,
    );

  return Layer.succeed(FileStore, {
    archives: true,
    put: (key, sizeBytes, body) =>
      // Sent once, as that uses up the body.
      send(key, {
        method: "PUT",
        headers: { "content-length": String(sizeBytes) },
        body: fixedLengthStream ? body.pipeThrough(fixedLengthStream(sizeBytes)) : body,
      }).pipe(Effect.orDie, Effect.asVoid),
    get: (key, range) =>
      sendAgain(key, {
        method: "GET",
        headers: range ? { range: `bytes=${range.start}-${range.end - 1}` } : {},
      }).pipe(
        Effect.map(({ body }) => {
          if (!body) throw new Error(`The bucket answered without the file ${key}`);
          return body;
        }),
      ),
    // Google's store refuses to delete a file already deleted, where S3 answers as for any other.
    delete: (key) => sendAgain(key, { method: "DELETE" }, "NoSuchKey").pipe(Effect.asVoid),
  });
}
