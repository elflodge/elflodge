import { Buffer } from "node:buffer";

import { DetailsDeleted, type JobSubmission, NotFound } from "contract";
import { Array, Effect, Order, Stream } from "effect";
import { getMimeType } from "hono/utils/mime";
import type { Kysely } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/postgres";

import {
  digestOf,
  digestText,
  readStoredFile,
  selectHeldBlobs,
  sha256Of,
  sizeProblem,
} from "./blobs.ts";
import { Db, jsonRows } from "./db/database.ts";
import {
  type BlobSha256,
  type Database,
  InputFilePath,
  type JobId,
  type OrganizationId,
  type RunnerId,
  type UploadChunkIndex,
} from "./db/types.ts";

// Jobs' Input files: each a path in the job's `inputs` folder and the blob it holds, uploaded
// before the job (ADR 0035) and stored once however many jobs use it (ADR 0031). A Runner reads a
// file a chunk at a time, so serving a file holds no more than a chunk on either side, and a sync's
// answer names the files without their bytes.
//
// A submission and a deletion lock their blobs in the same order, so whichever comes second sees
// what the first did: a submission that waits for a deletion finds the blob gone and refuses the
// file, and a deletion that waits for a submission finds the blob used and keeps it.

/**
 * Locks, in the transaction `trx`, the blobs of `files` that the Organization `organizationId`
 * holds, against deletion until the transaction ends, and answers each one's size by digest. Its
 * key-share lock, taken in the order of the blobs' addresses as a deletion takes its own, lets
 * submissions that share a blob go on together.
 */
export async function lockHeldBlobs(
  trx: Kysely<Database>,
  organizationId: OrganizationId,
  files: readonly { digest: string }[],
): Promise<Map<string, number>> {
  if (files.length === 0) return new Map();
  const rows = await selectHeldBlobs(
    trx,
    organizationId,
    files.map(({ digest }) => digest),
  )
    .orderBy("sha256")
    .forKeyShare()
    .execute();
  return new Map(rows.map((row) => [digestOf(row.sha256), row.originalSizeBytes]));
}

/**
 * What is wrong with the files of `jobs`, each with its place in the request, given the sizes of the
 * blobs their Organization holds, `held`, from `lockHeldBlobs`: a Blob it does not hold, and a size
 * other than its Blob's.
 */
export function unheldFileProblems(
  jobs: readonly (Pick<JobSubmission, "files"> & { index: number })[],
  held: ReadonlyMap<string, number>,
) {
  return jobs.flatMap(({ index, files }) =>
    files.flatMap(({ digest, sizeBytes }, fileIndex) => {
      const size = held.get(digest);
      if (size === undefined) {
        return [
          {
            message:
              "Must be a Blob the Organization uploaded in the last seven days, or that one of its jobs uses",
            path: ["jobs", index, "files", fileIndex, "digest"],
          },
        ];
      }
      const message = sizeProblem(size, sizeBytes);
      return message === undefined
        ? []
        : [{ message, path: ["jobs", index, "files", fileIndex, "sizeBytes"] }];
    }),
  );
}

/**
 * Records, in the transaction `trx`, each Input file of each job in `jobs`, as a reference to the
 * blob it names, which `lockHeldBlobs` locked.
 */
export async function storeInputFiles(
  trx: Kysely<Database>,
  jobs: readonly { jobId: JobId; files: JobSubmission["files"] }[],
): Promise<void> {
  const rows = jobs.flatMap(({ jobId, files }) =>
    files.map(({ path, digest }) => ({
      jobId,
      path: InputFilePath(path),
      sha256: sha256Of(digest).toString("hex"),
    })),
  );
  if (rows.length === 0) return;
  await trx
    .insertInto("inputFile")
    .columns(["jobId", "path", "sha256"])
    .expression(
      trx
        .selectFrom((eb) => jsonRows(eb, rows))
        .select((eb) => [
          eb.cast<JobId>(eb.ref("row.value", "->>").key("jobId"), "uuid").as("jobId"),
          eb.cast<InputFilePath>(eb.ref("row.value", "->>").key("path"), "text").as("path"),
          eb
            .fn<BlobSha256>("decode", [eb.ref("row.value", "->>").key("sha256"), eb.val("hex")])
            .as("sha256"),
        ]),
    )
    .execute();
}

/**
 * Locks the blobs of the job `jobId`'s Input files and artifacts in the transaction `trx`, before
 * the job is deleted, so nothing can start using them unseen; returns their addresses, for
 * `deleteUnusedBlobs` once the job is gone.
 */
export async function lockJobBlobs(trx: Kysely<Database>, jobId: JobId): Promise<BlobSha256[]> {
  const rows = await trx
    .selectFrom("blob")
    .select("sha256")
    .where("sha256", "in", (eb) =>
      eb
        .selectFrom("inputFile")
        .select("inputFile.sha256")
        .where("inputFile.jobId", "=", jobId)
        .union(
          eb.selectFrom("artifact").select("artifact.sha256").where("artifact.jobId", "=", jobId),
        ),
    )
    .orderBy("sha256")
    .forUpdate()
    .execute();
  return rows.map((row) => row.sha256);
}

/** Why the job `jobId` has no file asked for: its details are deleted, or it never had it. */
export function missingFile(jobId: JobId) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const job = yield* database.query((db) =>
      db.selectFrom("job").select("detailsDeletedAt").where("id", "=", jobId).executeTakeFirst(),
    );
    return yield* Effect.fail(job?.detailsDeletedAt ? new DetailsDeleted() : new NotFound());
  });
}

const PLAIN_TEXT = "text/plain; charset=utf-8";

/**
 * The media type of each file a browser may show, by the extension of its name. A browser opens the
 * file on the origin where members' sessions are, and any key that may add jobs can upload it, so
 * only types that cannot act there are named, and markup is served as the text it is. SVG is left
 * out, as it can carry a script. The name alone decides (ADR 0056).
 */
const SHOWN_MEDIA_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  avif: "image/avif",
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  csv: PLAIN_TEXT,
  htm: PLAIN_TEXT,
  html: PLAIN_TEXT,
  json: PLAIN_TEXT,
  jsonl: PLAIN_TEXT,
  log: PLAIN_TEXT,
  md: PLAIN_TEXT,
  tsv: PLAIN_TEXT,
  txt: PLAIN_TEXT,
  xml: PLAIN_TEXT,
  yaml: PLAIN_TEXT,
  yml: PLAIN_TEXT,
};

/**
 * What the job `jobId` gave its Batch's agent; fails with `NOT_FOUND` when there is no such job, and
 * with `GONE` once its details are deleted.
 */
export function readJobInputs(jobId: JobId) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const inputs = yield* database.query((db) =>
      db
        .selectFrom("job")
        .select((eb) => [
          "job.input",
          "job.detailsDeletedAt",
          jsonArrayFrom(
            eb
              .selectFrom("inputFile")
              .innerJoin("blob", "blob.sha256", "inputFile.sha256")
              .select((file) => [
                file.cast<string>("inputFile.path", "text").as("path"),
                digestText(file.ref("inputFile.sha256")).as("digest"),
                "blob.originalSizeBytes as sizeBytes",
              ])
              .whereRef("inputFile.jobId", "=", "job.id"),
          ).as("files"),
        ])
        .where("job.id", "=", jobId)
        .executeTakeFirst(),
    );
    if (!inputs) return yield* Effect.fail(new NotFound());
    if (inputs.detailsDeletedAt !== null) return yield* Effect.fail(new DetailsDeleted());
    return {
      input: inputs.input ?? undefined,
      files: Array.sortWith(inputs.files, ({ path }) => path, Order.String).map((file) => ({
        ...file,
        inlineMediaType: getMimeType(file.path, SHOWN_MEDIA_TYPES),
      })),
    };
  });
}

/**
 * The job `jobId`'s Input file at `path`: its size, the media type a browser may show it as, and its
 * bytes, read a chunk at a time as they are asked for; fails with `NOT_FOUND` when there is none, and
 * with `GONE` once the job's details are deleted.
 */
export function readInputFile(jobId: JobId, path: InputFilePath) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const file = yield* database.query((db) =>
      db
        .selectFrom("inputFile")
        .innerJoin("blob", "blob.sha256", "inputFile.sha256")
        .innerJoin("upload", "upload.sha256", "inputFile.sha256")
        .select([
          "blob.originalSizeBytes as sizeBytes",
          "upload.id as uploadId",
          "upload.chunkBytes",
        ])
        .where("inputFile.jobId", "=", jobId)
        .where("inputFile.path", "=", path)
        .limit(1)
        .executeTakeFirst(),
    );
    if (!file) return yield* missingFile(jobId);
    return {
      sizeBytes: file.sizeBytes,
      inlineMediaType: getMimeType(path, SHOWN_MEDIA_TYPES),
      body: readStoredFile(file).pipe(Stream.provideService(Db, database)),
    };
  });
}

/**
 * Chunk `index` of the job `jobId`'s Input file at `path`, its own or its Batch's agent's, one zstd
 * frame, for the Runner `runnerId` the job is placed on; nothing when there is no such chunk, file
 * or job, or the job is not placed on that Runner.
 */
export function readInputFileChunk(
  runnerId: RunnerId,
  jobId: JobId,
  path: InputFilePath,
  index: UploadChunkIndex,
) {
  return Db.use((database) =>
    database.query((db) =>
      db
        .selectFrom("job")
        // A Batch's agent has no Input files yet, so a job's paths cannot collide with its Batch's;
        // when it has, adding a job must refuse a path its Batch has.
        .innerJoinLateral(
          (eb) =>
            eb
              .selectFrom("inputFile")
              .select("inputFile.sha256")
              .whereRef("inputFile.jobId", "=", "job.id")
              .where("inputFile.path", "=", path)
              .unionAll(
                eb
                  .selectFrom("batchInputFile")
                  .select("batchInputFile.sha256")
                  .whereRef("batchInputFile.batchUid", "=", "job.batchUid")
                  .where("batchInputFile.path", "=", path),
              )
              .as("file"),
          (join) => join.onTrue(),
        )
        .innerJoin("upload", "upload.sha256", "file.sha256")
        .innerJoin("uploadChunk", "uploadChunk.uploadId", "upload.id")
        // A bytea crosses from Postgres as hex text, twice its size; base64 is a third larger.
        .select((eb) =>
          eb.fn<string>("encode", ["uploadChunk.bytes", eb.val("base64")]).as("bytes"),
        )
        .where("job.id", "=", jobId)
        .where("job.runnerId", "=", runnerId)
        .where("uploadChunk.index", "=", index)
        .executeTakeFirst(),
    ),
  ).pipe(Effect.map((row) => (row ? Buffer.from(row.bytes, "base64") : undefined)));
}
