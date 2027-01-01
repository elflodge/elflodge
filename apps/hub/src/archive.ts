import { FINAL_JOB_STATUSES } from "contract";
import { Array, Effect, Stream } from "effect";
import * as z from "zod/mini";

import { readUploadText, storeBlob } from "./blobs.ts";
import { Db } from "./db/database.ts";
import { EventId, type JobId, type UploadId } from "./db/types.ts";

// The archive of a closed job, one that has ended and can no longer be resumed: its input text and
// events, in one file in the bucket (ADR 0059). The file is JSON Lines: a line with the input, then
// one for each event. It is an ordinary Blob, so storing it, deleting it with its job and cleaning up
// after a failure work as for any file (ADR 0031).

const inputLineSchema = z.object({ input: z.optional(z.string()) });

/**
 * The most bytes of events that a row of `jobEventChunk` stands for in an archive, and that are read
 * and written at once, unless a single report had more. As much as a whole page of events, so a long
 * job leaves few rows.
 */
export const ARCHIVED_CHUNK_BYTES = 1024 * 1024;

/** Moves the closed job `jobId`'s input text and events from the database to its archive. */
export function archiveJob(jobId: JobId) {
  return Effect.gen(function* () {
    const database = yield* Db;
    // Read for its size, and again to be written: it can be as large as all else the sweep may hold.
    const inputLine = database
      .query((db) =>
        db.selectFrom("job").select(["input", "runId"]).where("id", "=", jobId).executeTakeFirst(),
      )
      .pipe(
        Effect.map((job) => {
          const line: z.infer<typeof inputLineSchema> = { input: job?.input ?? undefined };
          return {
            runId: job?.runId ?? null,
            bytes: new TextEncoder().encode(`${JSON.stringify(line)}\n`),
          };
        }),
      );
    const { runId, inputBytes } = yield* inputLine.pipe(
      Effect.map((line) => ({ runId: line.runId, inputBytes: line.bytes.byteLength })),
    );
    const rows = yield* database.query((db) =>
      db
        .selectFrom("jobEventChunk")
        .select((eb) => [
          "lastId",
          eb.fn<number>("octet_length", ["events"]).$notNull().as("sizeBytes"),
        ])
        .where("jobId", "=", jobId)
        .orderBy("lastId")
        .execute(),
    );
    const chunks = chunksOf(rows, inputBytes);
    const sizeBytes = chunks.at(-1)?.endByte ?? inputBytes;
    // A closed job's events never change, so they can be read a chunk at a time, without a lock.
    const events = Stream.fromIterable(chunks).pipe(
      Stream.mapEffect(({ afterId, lastId }) =>
        database.query((db) =>
          db
            .selectFrom("jobEventChunk")
            .select("events")
            .where("jobId", "=", jobId)
            .where("lastId", ">", afterId)
            .where("lastId", "<=", lastId)
            .orderBy("lastId")
            .execute(),
        ),
      ),
      Stream.map((read) => new TextEncoder().encode(read.map((row) => row.events).join(""))),
    );
    const input = Stream.fromEffect(inputLine).pipe(Stream.map(({ bytes }) => bytes));
    const body = Stream.toReadableStream(Stream.concat(input, events));
    yield* storeBlob(sizeBytes, body, {
      publish: async (trx, sha256, publishBlob) => {
        // The job first, as its deletion locks it before its blobs.
        const unchanged = await trx
          .selectFrom("job")
          .select("id")
          .where("id", "=", jobId)
          .where("archiveSha256", "is", null)
          // A resume, which starts a new run, may have been under way when the sweep chose the job.
          .where("status", "in", FINAL_JOB_STATUSES)
          .where("runId", "is not distinct from", runId)
          .forUpdate()
          .executeTakeFirst();
        // Deleted, resumed or archived by another sweep meanwhile: this file goes as an unpublished one.
        if (!unchanged) return;
        await publishBlob();
        await trx
          .updateTable("job")
          .set({ input: null, archiveSha256: sha256 })
          .where("id", "=", jobId)
          .execute();
        await trx.deleteFrom("jobEventChunk").where("jobId", "=", jobId).execute();
        if (chunks.length > 0) {
          await trx
            .insertInto("jobEventChunk")
            .values(
              chunks.map(({ lastId, startByte, endByte }) => ({
                jobId,
                lastId,
                startByte,
                endByte,
              })),
            )
            .execute();
        }
      },
    });
  });
}

/**
 * The rows `rows` of a job's events, in order, as chunks of its archive of at most
 * `ARCHIVED_CHUNK_BYTES` unless one row has more, the first beginning at the byte `offset`.
 */
function chunksOf(rows: readonly { lastId: EventId; sizeBytes: number }[], offset: number) {
  const chunks: { afterId: EventId; lastId: EventId; startByte: number; endByte: number }[] = [];
  for (const { lastId, sizeBytes } of rows) {
    const open = chunks.at(-1);
    if (open && open.endByte - open.startByte + sizeBytes <= ARCHIVED_CHUNK_BYTES) {
      open.lastId = lastId;
      open.endByte += sizeBytes;
    } else {
      const startByte = open?.endByte ?? offset;
      chunks.push({
        afterId: open?.lastId ?? EventId(0),
        lastId,
        startByte,
        endByte: startByte + sizeBytes,
      });
    }
  }
  return chunks;
}

/** The input text at the start of the archive `uploadId`, whose line takes `lineBytes` bytes. */
export function readArchivedInput(uploadId: UploadId, lineBytes: number) {
  return readUploadText(uploadId, { start: 0, end: lineBytes }).pipe(
    Effect.map((line) => z.parse(inputLineSchema, JSON.parse(line)).input),
  );
}

/**
 * Archives the closed jobs `jobIds` one after another. A job that fails does not stop the others; the
 * sweep then fails with the first failure.
 */
export function archiveEach(jobIds: readonly JobId[]) {
  return Effect.gen(function* () {
    const [, failures] = yield* Effect.partition(jobIds, (jobId) =>
      archiveJob(jobId).pipe(Effect.sandbox),
    );
    if (Array.isReadonlyArrayNonEmpty(failures)) {
      yield* Effect.logError(`${failures.length} of ${jobIds.length} jobs could not be archived`);
      yield* Effect.failCause(failures[0]);
    }
  });
}
