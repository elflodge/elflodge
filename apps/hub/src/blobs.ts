import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";

import { Effect } from "effect";
import { type Expression, type ExpressionBuilder, expressionBuilder, type Kysely } from "kysely";

import { Db, greatest } from "./db/database.ts";
import { BlobSha256, type Database, type OrganizationId, UploadId } from "./db/types.ts";
import { type ByteRange, FileStore } from "./file-store.ts";
import { InvalidInput } from "./invalid-input.ts";

// Blobs, uploaded before the jobs that name them (ADR 0035): a check tells a caller which of its
// files the hub already holds for its Organization, an upload stores one file's bytes from one
// request, and jobs then name their files by digest. Each Blob's bytes are stored once however many
// Organizations upload them (ADR 0031), but an Organization is told a Blob is stored, and may name
// it, only while it holds it: while its upload is under seven days old, or while a job or Batch of
// its own uses it. A Blob nothing holds or uses is deleted by the sweep.

const DAY_MS = 24 * 60 * 60 * 1000;

/** Until when an upload made now holds its Blob for the Organization, though no job uses it. */
function holdUntil() {
  return new Date(Date.now() + 7 * DAY_MS);
}

/**
 * Until when an upload started now keeps its file if it is not published: one request writes it, so
 * an older one failed or was cut off.
 */
function unpublishedUntil() {
  return new Date(Date.now() + DAY_MS);
}

/** How many unused blobs the sweep deletes in each of its transactions. */
const SWEEP_BATCH = 1000;

/** The blob address a digest names: the SHA-256 after its `sha256:`. */
export function sha256Of(digest: string): BlobSha256 {
  return BlobSha256(Buffer.from(digest.slice("sha256:".length), "hex"));
}

/** The digest naming the blob at `sha256`. */
export function digestOf(sha256: Buffer): string {
  return `sha256:${sha256.toString("hex")}`;
}

/** `digestOf` in SQL, of a column. */
export function digestText(sha256: Expression<BlobSha256>) {
  const eb = expressionBuilder<Database>();
  return eb.fn<string>("concat", [
    // Typed, as `concat` takes any type and so cannot infer a parameter's.
    eb.cast(eb.val("sha256:"), "text"),
    eb.fn("encode", [sha256, eb.val("hex")]),
  ]);
}

/**
 * Whether the Organization `organizationId` holds the blob in the row `eb` selects from: its upload
 * of it has not expired, or a job or Batch of its own uses it as an Input file. An artifact alone
 * does not count, so deleting its job ends every use of its content.
 */
export function heldBy(eb: ExpressionBuilder<Database, "blob">, organizationId: OrganizationId) {
  return eb.or([
    eb.exists(
      eb
        .selectFrom("organizationBlob")
        .select("organizationBlob.sha256")
        .whereRef("organizationBlob.sha256", "=", "blob.sha256")
        .where("organizationBlob.organizationId", "=", organizationId)
        .where("organizationBlob.expiresAt", ">", new Date()),
    ),
    eb.exists(
      eb
        .selectFrom("inputFile")
        .innerJoin("job", "job.id", "inputFile.jobId")
        .select("inputFile.jobId")
        .whereRef("inputFile.sha256", "=", "blob.sha256")
        .where("job.organizationId", "=", organizationId),
    ),
    eb.exists(
      eb
        .selectFrom("batchInputFile")
        .innerJoin("batch", "batch.uid", "batchInputFile.batchUid")
        .select("batchInputFile.batchUid")
        .whereRef("batchInputFile.sha256", "=", "blob.sha256")
        .where("batch.organizationId", "=", organizationId),
    ),
  ]);
}

/**
 * Whether anything keeps the blob in the row `eb` selects from: an Input file of a job or of a
 * Batch's agent, a job's artifact or archive, or an Organization's upload that has not expired.
 */
export function inUse(eb: ExpressionBuilder<Database, "blob">) {
  return eb.or([
    eb.exists(
      eb
        .selectFrom("inputFile")
        .select("inputFile.jobId")
        .whereRef("inputFile.sha256", "=", "blob.sha256"),
    ),
    eb.exists(
      eb
        .selectFrom("batchInputFile")
        .select("batchInputFile.batchUid")
        .whereRef("batchInputFile.sha256", "=", "blob.sha256"),
    ),
    eb.exists(
      eb
        .selectFrom("artifact")
        .select("artifact.jobId")
        .whereRef("artifact.sha256", "=", "blob.sha256"),
    ),
    eb.exists(
      eb.selectFrom("job").select("job.id").whereRef("job.archiveSha256", "=", "blob.sha256"),
    ),
    eb.exists(
      eb
        .selectFrom("organizationBlob")
        .select("organizationBlob.sha256")
        .whereRef("organizationBlob.sha256", "=", "blob.sha256")
        .where("organizationBlob.expiresAt", ">", new Date()),
    ),
  ]);
}

/**
 * Deletes the blobs at `addresses`, locked by the caller, that nothing uses any longer, and answers
 * how many it deleted. Their uploads stay for the sweep, which deletes the files. A statement of its
 * own after whatever stopped using them: it must see that done, and a statement sees only what
 * statements before it did.
 */
export async function deleteUnusedBlobs(
  trx: Kysely<Database>,
  addresses: readonly BlobSha256[],
): Promise<number> {
  if (addresses.length === 0) return 0;
  const result = await trx
    .deleteFrom("blob")
    .where("sha256", "=", (eb) => eb.fn.any(eb.val([...addresses])))
    .where((eb) => eb.not(inUse(eb)))
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/**
 * The blobs at the digests `digests` that the Organization `organizationId` holds, with their sizes.
 */
export function selectHeldBlobs(
  db: Kysely<Database>,
  organizationId: OrganizationId,
  digests: readonly string[],
) {
  return db
    .selectFrom("blob")
    .select(["sha256", "originalSizeBytes"])
    .where("sha256", "=", (eb) => eb.fn.any(eb.val([...new Set(digests)].map(sha256Of))))
    .where((eb) => heldBy(eb, organizationId));
}

/** The problem with a file of `sizeBytes` whose digest names a Blob of `held` bytes, if any. */
export function sizeProblem(held: number | undefined, sizeBytes: number) {
  return held === undefined || held === sizeBytes
    ? undefined
    : `Must be ${held}, the size of the Blob with this digest`;
}

/**
 * For each of `files`, in order, whether the caller's Organization holds its Blob, or where to
 * upload it; fails with a problem for each file whose size is not that of the Blob it holds.
 */
export function checkBlobs(
  organizationId: OrganizationId,
  files: readonly { digest: string; sizeBytes: number }[],
) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const held = yield* database.query((db) =>
      selectHeldBlobs(
        db,
        organizationId,
        files.map(({ digest }) => digest),
      ).execute(),
    );
    const sizes = new Map(held.map((row) => [digestOf(row.sha256), row.originalSizeBytes]));
    const problems = files.flatMap(({ digest, sizeBytes }, index) => {
      const message = sizeProblem(sizes.get(digest), sizeBytes);
      return message === undefined ? [] : [{ message, path: ["files", index, "sizeBytes"] }];
    });
    if (problems.length > 0) return yield* Effect.fail(new InvalidInput({ problems }));
    return files.map(({ digest, sizeBytes }) =>
      sizes.has(digest)
        ? { digest, sizeBytes, stored: true as const }
        : {
            digest,
            sizeBytes,
            stored: false as const,
            upload: { transfer: "put" as const, url: `/blobs/${digest}` },
          },
    );
  });
}

/**
 * Stores the file of `sizeBytes` bytes that `body` carries under `digest`, and holds it for the
 * caller's Organization; fails with a problem when its bytes' size or SHA-256 differ, storing
 * nothing.
 */
export function uploadBlob(
  organizationId: OrganizationId,
  digest: string,
  sizeBytes: number,
  body: ReadableStream<Uint8Array>,
) {
  return storeBlob(sizeBytes, body, {
    digest,
    publish: async (trx, sha256, publishBlob) => {
      await publishBlob();
      const until = holdUntil();
      await trx
        .insertInto("organizationBlob")
        .values({ organizationId, sha256, expiresAt: until })
        .onConflict((conflict) =>
          conflict.columns(["organizationId", "sha256"]).doUpdateSet((eb) => ({
            expiresAt: greatest(eb.ref("organizationBlob.expiresAt"), eb.val(until)),
          })),
        )
        .execute();
    },
  });
}

/**
 * Stores the file of `sizeBytes` bytes that `body` carries, and answers with its digest; fails with
 * a problem when its size, or its digest where `digest` gives it, differs, storing nothing. The
 * bytes are hashed as they pass to the file store, so the hub never holds a file, and no transaction
 * waits on the caller. One transaction at the end, `publish`, calls `publishBlob`, which publishes
 * them as the blob, or keeps the blob when it is stored already, and records what uses it, without
 * which the sweep deletes it. What `publish` throws is a defect, except what `refusal` picks out.
 *
 * The upload's row is written first, so that the sweep finds the file of one that fails later.
 */
export function storeBlob<E = never>(
  sizeBytes: number,
  body: ReadableStream<Uint8Array>,
  {
    digest,
    publish,
    refusal,
  }: {
    digest?: string;
    publish: (
      trx: Kysely<Database>,
      sha256: BlobSha256,
      publishBlob: () => Promise<void>,
    ) => Promise<void>;
    refusal?: (thrown: unknown) => E | undefined;
  },
) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const files = yield* FileStore;
    const uploadId = UploadId(randomUUID());
    yield* database.query((db) =>
      db
        .insertInto("upload")
        .values({
          id: uploadId,
          sha256: null,
          expiresAt: unpublishedUntil(),
        })
        .execute(),
    );
    const hash = createHash("sha256");
    let received = 0;
    const hashing = new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        hash.update(bytes);
        received += bytes.byteLength;
        controller.enqueue(bytes);
      },
    });
    const sha256 = yield* Effect.gen(function* () {
      yield* files.put(fileKey(uploadId), sizeBytes, body.pipeThrough(hashing));
      const actual = BlobSha256(hash.digest());
      const problems = [
        ...(received === sizeBytes
          ? []
          : [{ message: `Must be ${sizeBytes} bytes, as given`, path: ["body"] }]),
        ...(digest === undefined || digestOf(actual) === digest
          ? []
          : [
              {
                message: `Must be the digest of the bytes, which is ${digestOf(actual)}`,
                path: ["params", "digest"],
              },
            ]),
      ];
      if (problems.length > 0) return yield* Effect.fail(new InvalidInput({ problems }));
      return actual;
    }).pipe(
      // Now, not at the sweep: a full disk must not stay full of the uploads it refused. Not once
      // publishing began: a commit may have succeeded though its answer was lost.
      Effect.onError(() => Effect.ignoreCause(files.delete(fileKey(uploadId)))),
    );
    yield* database.query(
      (db) =>
        db.transaction().execute(async (trx) => {
          await publish(trx, sha256, () => publishUpload(trx, uploadId, sha256, sizeBytes));
        }),
      refusal,
    );
    return { digest: digestOf(sha256), sizeBytes };
  });
}

/** Where the file store keeps the bytes of the upload `uploadId`. */
function fileKey(uploadId: UploadId) {
  return `blobs/${uploadId}`;
}

/**
 * Publishes the upload `uploadId` as the blob at `sha256`, or leaves it to the next sweep when that is
 * stored already. Nothing writes its file any longer, so once without a blob it has expired.
 */
async function publishUpload(
  trx: Kysely<Database>,
  uploadId: UploadId,
  sha256: BlobSha256,
  sizeBytes: number,
): Promise<void> {
  // Inserts the blob, or locks the one stored with an update's lock, which waits for a deletion's:
  // a blob whose deletion this waited for is gone once that commits, and is inserted afresh
  // (ADR 0031).
  const inserted = await trx
    .insertInto("blob")
    .values({ sha256, originalSizeBytes: sizeBytes })
    .onConflict((conflict) =>
      conflict
        .column("sha256")
        .doUpdateSet((eb) => ({ originalSizeBytes: eb.ref("excluded.originalSizeBytes") }))
        .where((eb) => eb.lit(false)),
    )
    .returning("sha256")
    .executeTakeFirst();
  await trx
    .updateTable("upload")
    .set({ sha256: inserted ? sha256 : null, expiresAt: new Date() })
    .where("id", "=", uploadId)
    // Fails for an upload that lasted almost a day. With an hour left, no sweep can find it expired,
    // and delete its file, before this commits.
    .where("expiresAt", ">", new Date(Date.now() + DAY_MS / 24))
    .returning("id")
    .executeTakeFirstOrThrow();
}

/**
 * The ID of the upload that holds the archive `sha256`, to select beside what else is read of its
 * job: the file outlasts a deletion of the job until the next sweep, so a read under way still ends.
 */
export function archiveUploadOf(sha256: Expression<BlobSha256 | null>) {
  return expressionBuilder<Database>()
    .selectFrom("upload")
    .select("upload.id")
    .whereRef("upload.sha256", "=", sha256)
    .$asScalar();
}

/** The text in `range` of the published upload `uploadId`. */
export function readUploadText(uploadId: UploadId, range: ByteRange) {
  return readUpload(uploadId, range).pipe(
    Effect.flatMap((body) => Effect.promise(() => new Response(body).text())),
  );
}

/** The bytes of the published upload `uploadId`, or those of `range`, read as they are asked for. */
export function readUpload(uploadId: UploadId, range?: ByteRange) {
  return FileStore.use((files) => files.get(fileKey(uploadId), range));
}

/**
 * Deletes the rows that no longer need keeping: Organizations' expired holds of Blobs, the artifacts
 * of jobs the hub ended itself, as when it cancels a paused one, where a Runner's report of an end
 * deletes them at once, and blobs nothing uses, a few at a time, skipping any a submission or
 * deletion holds.
 */
const sweepBlobRows = Db.use((database) =>
  database.query(async (db) => {
    const now = new Date();
    await db.deleteFrom("organizationBlob").where("expiresAt", "<=", now).execute();
    await db
      // Locked first, so a job resumed meanwhile is either left out, or waits and then uploads anew.
      .with("ended", (qb) =>
        qb
          .selectFrom("job")
          .select("job.id")
          .where("job.status", "in", ["failed", "cancelled"])
          .where((eb) =>
            eb.exists(
              eb.selectFrom("artifact").select("jobId").whereRef("artifact.jobId", "=", "job.id"),
            ),
          )
          .forUpdate()
          .skipLocked(),
      )
      .deleteFrom("artifact")
      .using("ended")
      .whereRef("artifact.jobId", "=", "ended.id")
      .execute();
    for (;;) {
      const deleted = await db.transaction().execute(async (trx) => {
        const unused = await trx
          .selectFrom("blob")
          .select("sha256")
          .where((eb) => eb.not(inUse(eb)))
          .orderBy("sha256")
          .limit(SWEEP_BATCH)
          .forUpdate()
          .skipLocked()
          .execute();
        return await deleteUnusedBlobs(
          trx,
          unused.map((row) => row.sha256),
        );
      });
      if (deleted < SWEEP_BATCH) return;
    }
  }),
);

/**
 * How many files a sweep deletes at most. Each takes one of the 10,000 requests Cloudflare allows a
 * run of the Cron Trigger.
 */
const SWEPT_FILES = 4000;

/**
 * Deletes the files of uploads without a blob that have expired: those never published, and those
 * whose blob was deleted. Each row goes after its file, so a file that cannot be deleted is left for
 * the next sweep, and holds up no other.
 */
const sweepFiles = Effect.gen(function* () {
  const database = yield* Db;
  const files = yield* FileStore;
  const expired = yield* database.query((db) =>
    db
      .selectFrom("upload")
      .select("id")
      .where("sha256", "is", null)
      .where("expiresAt", "<=", new Date())
      .limit(SWEPT_FILES)
      .execute(),
  );
  // Six at a time, as Workers hold any further connection of an invocation back.
  const [deleted, failures] = yield* Effect.partition(
    expired,
    ({ id }) => files.delete(fileKey(id)).pipe(Effect.sandbox, Effect.as(id)),
    { concurrency: 6 },
  );
  yield* database.query((db) =>
    db
      .deleteFrom("upload")
      .where("id", "=", (eb) => eb.fn.any(eb.val(deleted)))
      .execute(),
  );
  const [failure] = failures;
  if (failure) yield* Effect.failCause(failure);
});

/** Deletes the blobs nothing uses, and then files without one. Run every hour by the platform's scheduler. */
export const sweepUnusedBlobs = Effect.andThen(sweepBlobRows, sweepFiles);
