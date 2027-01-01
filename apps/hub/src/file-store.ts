import { S3 } from "@effect-aws/client-s3";
import { FetchHttpHandler } from "@smithy/fetch-http-handler";
import { Context, Effect, Layer, Redacted } from "effect";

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
     * Whether files have room of their own, as in a bucket, rather than the hub's disk: finished jobs
     * are then archived there for good (ADR 0059), and otherwise pruned after a while (ADR 0058).
     */
    readonly unbounded: boolean;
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

/**
 * Files in the bucket `settings` names. `fixedLengthStream` is the runtime's own, on Workers, where
 * `fetch` sends a stream's length only when the stream itself carries it, and S3 refuses an upload
 * without one.
 */
export function bucketStoreLayer(
  settings: S3Settings,
  fixedLengthStream?: (sizeBytes: number) => TransformStream<Uint8Array, Uint8Array>,
): Layer.Layer<FileStore> {
  const { bucket: Bucket } = settings;
  return Layer.effect(
    FileStore,
    Effect.gen(function* () {
      const s3 = yield* S3;
      return {
        unbounded: true,
        put: (Key, sizeBytes, body) =>
          s3
            .putObject({
              Bucket,
              Key,
              Body: fixedLengthStream ? body.pipeThrough(fixedLengthStream(sizeBytes)) : body,
              ContentLength: sizeBytes,
            })
            .pipe(Effect.asVoid, Effect.orDie),
        get: (Key, range) =>
          s3
            .getObject({ Bucket, Key, Range: range && `bytes=${range.start}-${range.end - 1}` })
            .pipe(
              Effect.map(({ Body }) => {
                if (!Body) throw new Error(`The bucket answered without the file ${Key}`);
                const body: ReadableStream<Uint8Array> = Body.transformToWebStream();
                return body;
              }),
              Effect.orDie,
            ),
        // Google's store answers 404 for a file already deleted, where S3 answers as for any other,
        // so the client's types leave that error out.
        delete: (Key) =>
          s3.deleteObject({ Bucket, Key }).pipe(
            Effect.catchIf(
              ({ _tag }: { _tag: string }) => _tag === "NoSuchKey",
              () => Effect.void,
            ),
            Effect.asVoid,
            Effect.orDie,
          ),
      };
    }),
  ).pipe(
    Layer.provide(
      S3.layer({
        region: settings.region,
        endpoint: settings.endpoint,
        forcePathStyle: settings.forcePathStyle,
        credentials: {
          accessKeyId: Redacted.value(settings.accessKeyId),
          secretAccessKey: Redacted.value(settings.secretAccessKey),
        },
        // The same on both platforms: Node's default handler takes no web stream.
        requestHandler: new FetchHttpHandler(),
        // Not every S3-compatible store knows the checksums the client adds by default. The hub
        // checks the SHA-256 of what it stores, and a Runner of what it downloads.
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      }),
    ),
  );
}
