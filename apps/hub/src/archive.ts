import { Array, Clock, Data, Duration, Effect, Stream } from "effect";
import { z } from "zod";

import { readBlobText, storeBlob } from "./blobs.ts";
import { Db } from "./db/database.ts";
import { type BlobSha256, EventId, type JobId } from "./db/types.ts";

// The archive of a closed job, one that has ended and can no longer be resumed: its input text and
// events, in one file in the bucket (ADR 0059). The file is JSON Lines: a line with the input, where
// the job had one, then a line for each event. It is a Blob only its job uses, so storing it, deleting
// it with its job and cleaning up after a failure work as for any file (ADR 0031).

const inputLineSchema = z.object({ input: z.string() });

/**
 * The least that one read of an archive's events fetches, unless fewer are left: each row of
 * `jobEventChunk` then stands for that many bytes, as for a whole page of events, so a long job
 * leaves few rows.
 */
export const ARCHIVED_CHUNK_BYTES = 1024 * 1024;

/** The job was deleted, or archived by another sweep, while its archive was being stored. */
class AlreadySettled extends Data.TaggedError("AlreadySettled") {}

/** Moves the closed job `jobId`'s input text and events from the database to its archive. */
export function archiveJob(jobId: JobId) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const [job, rows] = yield* Effect.all([
      database.query((db) =>
        db.selectFrom("job").select("input").where("id", "=", jobId).executeTakeFirst(),
      ),
      database.query((db) =>
        db
          .selectFrom("jobEventChunk")
          .select((eb) => [
            "lastId",
            eb.fn<number>("octet_length", ["events"]).$notNull().as("sizeBytes"),
          ])
          .where("jobId", "=", jobId)
          .orderBy("lastId")
          .execute(),
      ),
    ]);
    if (!job) return;
    const inputLine =
      job.input === null
        ? undefined
        : new TextEncoder().encode(
            `${JSON.stringify({ input: job.input } satisfies z.infer<typeof inputLineSchema>)}\n`,
          );
    const chunks = chunksOf(rows, inputLine?.byteLength ?? 0);
    const sizeBytes = chunks.at(-1)?.endByte ?? inputLine?.byteLength;
    if (sizeBytes === undefined) return;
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
    const body = Stream.toReadableStream(
      inputLine ? Stream.concat(Stream.succeed(inputLine), events) : events,
    );
    yield* storeBlob(sizeBytes, body, {
      refusal: (thrown) => (thrown instanceof AlreadySettled ? thrown : undefined),
      publish: async (trx, sha256, publishBlob) => {
        // The job first, as its deletion locks it before its blobs.
        const unsettled = await trx
          .selectFrom("job")
          .select("id")
          .where("id", "=", jobId)
          .where("archiveSha256", "is", null)
          .forUpdate()
          .executeTakeFirst();
        if (!unsettled) throw new AlreadySettled();
        await publishBlob();
        await trx
          .updateTable("job")
          .set({
            input: null,
            archiveSha256: sha256,
            archivedInputBytes: inputLine?.byteLength ?? null,
          })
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
    }).pipe(Effect.catchTag("AlreadySettled", () => Effect.void));
  });
}

/**
 * The rows `rows` of a job's events, in order, as chunks of its archive of at least
 * `ARCHIVED_CHUNK_BYTES` but for the last, the first beginning at the byte `offset`.
 */
function chunksOf(rows: readonly { lastId: EventId; sizeBytes: number }[], offset: number) {
  const chunks: { afterId: EventId; lastId: EventId; startByte: number; endByte: number }[] = [];
  for (const { lastId, sizeBytes } of rows) {
    const open = chunks.at(-1);
    if (open && open.endByte - open.startByte < ARCHIVED_CHUNK_BYTES) {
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

/** The input text at the start of the archive `sha256`, whose line takes `lineBytes` bytes. */
export function readArchivedInput(sha256: BlobSha256, lineBytes: number) {
  return readBlobText(sha256, { start: 0, end: lineBytes }).pipe(
    Effect.map((line) => z.parse(inputLineSchema, JSON.parse(line)).input),
  );
}

/** How long a sweep archives jobs: Cloudflare stops an hourly Cron Trigger after 15 minutes. */
const ARCHIVING_TIME = Duration.minutes(10);

/**
 * Archives the closed jobs `jobIds` one after another, leaving to the next sweep those it has no time
 * for. A job that fails does not stop the others; the sweep then fails with the first failure.
 */
export function archiveEach(jobIds: readonly JobId[]) {
  return Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(ARCHIVING_TIME);
    const [, failures] = yield* Effect.partition(jobIds, (jobId) =>
      Effect.gen(function* () {
        if ((yield* Clock.currentTimeMillis) < until) yield* archiveJob(jobId);
      }).pipe(Effect.sandbox),
    );
    if (Array.isReadonlyArrayNonEmpty(failures)) {
      yield* Effect.logError(`${failures.length} of ${jobIds.length} jobs could not be archived`);
      yield* Effect.failCause(failures[0]);
    }
  });
}
