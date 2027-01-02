import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");

  // Files' bytes leave the database for a folder or a bucket (ADR 0031). Those stored here are not
  // copied.
  await sql`truncate elflodge."inputFile", elflodge."batchInputFile", elflodge.artifact,
    elflodge."organizationBlob", elflodge."uploadChunk", elflodge.upload, elflodge.blob`.execute(
    db,
  );
  await schema.dropTable("uploadChunk").execute();
  // An upload's ID now names its file in the store. Its row outlasts its blob, as the sweep's record
  // of a file still to delete: without a blob, the file goes once `expiresAt` passes.
  await schema.alterTable("upload").dropColumn("chunkBytes").execute();
  await schema.alterTable("upload").dropConstraint("upload_sha256_fkey").execute();
  await schema
    .alterTable("upload")
    .addForeignKeyConstraint("upload_sha256_fkey", ["sha256"], "blob", ["sha256"], (constraint) =>
      constraint.onDelete("set null"),
    )
    .execute();

  await schema.createType("runnerFilesStatus").asEnum(["removing", "removed"]).execute();
  await schema
    .alterTable("job")
    // Where the removal of the job's files from its Runner stands: `removing` once the hub asks for
    // it, as the job can never be resumed, and `removed` once its Runner confirms it. Null until
    // then, and when no Runner has files of it. Jobs that ended before this, or that the previous
    // release ends while it still runs against this schema, are null too: the sweep asks for theirs.
    .addColumn("runnerFilesStatus", sql`elflodge."runnerFilesStatus"`)
    // When the hub pruned the finished job: deleted its input, Input files, events and artifacts. By
    // the hub's clock. Null while they are there. The previous release, while it still runs against
    // this schema, deletes none and reads such a job as one that had none.
    .addColumn("prunedAt", "timestamptz")
    // The blob that holds a closed job's input text and events, which then leave the database
    // (ADR 0059). Null while they are here: until the job is closed, and where files are in a folder.
    // Null again once the job is pruned.
    .addColumn("archiveSha256", "bytea", (column) =>
      column.references("elflodge.blob.sha256").onDelete("restrict"),
    )
    .execute();
  await schema
    .alterTable("job")
    .addCheckConstraint(
      "job_runnerFilesStatus_check",
      sql`"runnerFilesStatus" is null or ("runnerId" is not null and "status" in ('succeeded', 'failed', 'cancelled'))`,
    )
    .execute();
  // Only a finished job is pruned. The previous release can resume a job however long ago
  // it ended: this refuses that once the job has nothing left to run on.
  await schema
    .alterTable("job")
    .addCheckConstraint(
      "job_prunedAt_check",
      sql`"prunedAt" is null or ("status" in ('succeeded', 'failed', 'cancelled') and "input" is null)`,
    )
    .execute();
  // Every answer to a Runner reads the removals it owes.
  await schema
    .createIndex("job_runnerId_removing_idx")
    .on("job")
    .columns(["runnerId", "id"])
    .where(sql.ref("runnerFilesStatus"), "=", "removing")
    .execute();
  // Finds the job that uses a blob, for the sweep and for the foreign key.
  await schema
    .createIndex("job_archiveSha256_idx")
    .on("job")
    .column("archiveSha256")
    .where(sql.ref("archiveSha256"), "is not", null)
    .execute();

  // Events are in the row, or from `startByte` up to `endByte` of the job's archive.
  await schema
    .alterTable("jobEventChunk")
    .alterColumn("events", (column) => column.dropNotNull())
    .addColumn("startByte", "bigint")
    .addColumn("endByte", "bigint")
    .execute();
  await schema
    .alterTable("jobEventChunk")
    .addCheckConstraint(
      "jobEventChunk_place_check",
      sql`case when events is null then "startByte" < "endByte" and "startByte" is not null and "endByte" is not null
        else "startByte" is null and "endByte" is null end`,
    )
    .execute();
}
