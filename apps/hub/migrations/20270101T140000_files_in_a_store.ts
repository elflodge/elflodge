import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // Files' bytes leave the database for a folder or a bucket (ADR 0031), and those stored here are
  // not copied. Locked first, so that no job is added or moves on between the check and the end.
  await sql`lock table elflodge.batch, elflodge.job, elflodge."inputFile", elflodge."batchInputFile",
    elflodge.artifact in access exclusive mode`.execute(db);
  // A job that has not ended would run without the files it was given, its Batch's agent's included,
  // or lose the artifacts it has delivered, so the upgrade stops while there is one.
  const { rows } = await sql<{ count: number }>`
    select count(*)::int as count from elflodge.job
    where status not in ('succeeded', 'failed', 'cancelled')
      and (exists (select from elflodge."inputFile" where "inputFile"."jobId" = job.id)
        or exists (select from elflodge."batchInputFile" as file where file."batchUid" = job."batchUid")
        or exists (select from elflodge.artifact where artifact."jobId" = job.id))
  `.execute(db);
  const unfinished = rows[0]?.count ?? 0;
  if (unfinished > 0) {
    throw new Error(
      `This release does not keep files uploaded before it, and jobs that have not ended have files (${unfinished}). Start the previous release again and let them end, or cancel them, before upgrading`,
    );
  }
  // A job added to one of these Batches would run without the files of the Batch's agent.
  await sql`
    update elflodge.batch
    set "cancelledAt" = now(), "pausedBy" = null, "pausedAt" = null, "breakerTrippedAt" = null
    where "cancelledAt" is null
      and exists (select from elflodge."batchInputFile" as file where file."batchUid" = batch.uid)
  `.execute(db);
  // An ended job that had files is pruned, as one is 30 days after it ends: it keeps its output, and
  // its files answer as gone. It cannot be resumed without them, so its Runner removes what it holds.
  await sql`
    with lost as (
      select id from elflodge.job
      where "prunedAt" is null
        and (exists (select from elflodge."inputFile" where "inputFile"."jobId" = job.id)
          or exists (select from elflodge.artifact where artifact."jobId" = job.id))
    ), events as (
      delete from elflodge."jobEventChunk" using lost where "jobEventChunk"."jobId" = lost.id
    ), activities as (
      update elflodge."jobProgress" set activity = null from lost where "jobProgress"."jobId" = lost.id
    )
    update elflodge.job
    set input = null, "prunedAt" = now(), "runnerFilesStatus" = case
      when "runnerFilesStatus" is null
        and exists (select from elflodge.runner where runner.id = job."runnerId")
      then 'removing' else "runnerFilesStatus" end
    from lost where job.id = lost.id
  `.execute(db);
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
}
