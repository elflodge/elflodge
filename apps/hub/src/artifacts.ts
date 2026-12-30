import { type Artifact, NotFound } from "contract";
import { Data, Effect, Stream } from "effect";
import { type Expression, expressionBuilder } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/postgres";

import { readChunk, storeBlob } from "./blobs.ts";
import { Db } from "./db/database.ts";
import {
  type ArtifactPath,
  type Database,
  type JobId,
  type JobStatus,
  type RunnerId,
  UploadChunkIndex,
} from "./db/types.ts";

// Jobs' artifacts: the files a job's agent leaves for the caller. Its Runner uploads them before it
// accepts the job's output, so a job that succeeds has them all at the hub (ADR 0055).

/** The job does not run on the Runner uploading its artifact, as once it was dropped or ended. */
class NotRunning extends Data.TaggedError("NotRunning") {}

/**
 * Stores the file of `sizeBytes` bytes that `body` carries as the job `jobId`'s artifact at `path`,
 * and answers with its digest; fails with `NOT_FOUND` when the job does not run on the Runner
 * `runnerId`. A file uploaded again changes nothing.
 */
export function uploadArtifact(
  runnerId: RunnerId,
  jobId: JobId,
  path: ArtifactPath,
  sizeBytes: number,
  body: ReadableStream<Uint8Array>,
) {
  return storeBlob(sizeBytes, body, {
    publish: async (trx, sha256, publishBlob) => {
      // Before the blob, as a deletion locks them. Shared, so a report that ends the job waits.
      const running = await trx
        .selectFrom("job")
        .select("id")
        .where("id", "=", jobId)
        .where("runnerId", "=", runnerId)
        // Its start may not have reached the hub yet.
        .where("status", "in", ["queued", "running"])
        .forShare()
        .executeTakeFirst();
      if (!running) throw new NotRunning();
      await publishBlob();
      await trx
        .insertInto("artifact")
        .values({ jobId, path, sha256 })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    },
    refusal: (thrown) => (thrown instanceof NotRunning ? new NotFound() : undefined),
  });
}

/** The artifacts of the job `jobId`, none unless its `status` is succeeded. */
export function artifactsOf(jobId: Expression<JobId>, status: Expression<JobStatus>) {
  const eb = expressionBuilder<Database>();
  return jsonArrayFrom(
    eb
      .selectFrom("artifact")
      .innerJoin("blob", "blob.sha256", "artifact.sha256")
      .select((select) => [
        select.cast<string>("artifact.path", "text").as("path"),
        select
          .fn<string>("concat", [
            // Typed, as `concat` takes any type and so cannot infer a parameter's.
            select.cast(select.val("sha256:"), "text"),
            select.fn("encode", ["artifact.sha256", select.val("hex")]),
          ])
          .as("digest"),
        "blob.originalSizeBytes as sizeBytes",
      ])
      .where((where) => where("artifact.jobId", "=", jobId))
      .where((where) => where(status, "=", "succeeded")),
  ).$castTo<Artifact[]>();
}

/**
 * The succeeded job `jobId`'s artifact at `path`: its size, and its bytes, read a chunk at a time as
 * they are asked for; fails with `NOT_FOUND` when there is none.
 */
export function readArtifact(jobId: JobId, path: ArtifactPath) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const file = yield* database.query((db) =>
      db
        .selectFrom("artifact")
        .innerJoin("job", "job.id", "artifact.jobId")
        .innerJoin("blob", "blob.sha256", "artifact.sha256")
        .innerJoin("upload", "upload.sha256", "artifact.sha256")
        .select([
          "blob.originalSizeBytes as sizeBytes",
          "upload.id as uploadId",
          "upload.chunkBytes",
        ])
        .where("artifact.jobId", "=", jobId)
        .where("artifact.path", "=", path)
        .where("job.status", "=", "succeeded")
        .limit(1)
        .executeTakeFirst(),
    );
    if (!file) return yield* Effect.fail(new NotFound());
    const chunks = Math.ceil(file.sizeBytes / file.chunkBytes);
    return {
      sizeBytes: file.sizeBytes,
      body: Stream.range(0, chunks - 1).pipe(
        Stream.mapEffect((index) => readChunk(file.uploadId, UploadChunkIndex(index))),
        Stream.provideService(Db, database),
      ),
    };
  });
}
