import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  await schema.createType("runnerFilesStatus").asEnum(["removing", "removed"]).execute();
  // Where the removal of the job's files from its Runner stands: `removing` from when the job can
  // never be resumed, `removed` once its Runner confirms it. Null while the job may still run or be
  // resumed, and when no Runner has files of it. A Runner removed first confirms nothing, so its
  // jobs keep `removing`. The previous release, while it still runs against this schema, leaves null
  // for the jobs it ends: their files stay until the job is deleted, as they did before.
  await schema
    .alterTable("job")
    .addColumn("runnerFilesStatus", sql`elflodge."runnerFilesStatus"`)
    .execute();
  // Jobs that ended before this follow the same rule.
  await sql`
    update elflodge."job" set "runnerFilesStatus" = 'removing'
    from elflodge."batch"
    where "batch"."uid" = "job"."batchUid"
      and "job"."runnerId" is not null
      and (
        "job"."status" = 'succeeded'
        or ("job"."status" in ('failed', 'cancelled') and "batch"."cancelledAt" is not null)
      )
  `.execute(db);
  await schema
    .alterTable("job")
    .addCheckConstraint(
      "job_runnerFilesStatus_check",
      sql`"runnerFilesStatus" is null or ("runnerId" is not null and "status" in ('succeeded', 'failed', 'cancelled'))`,
    )
    .execute();
  // Every answer to a Runner reads the removals it owes, oldest job first.
  await schema
    .createIndex("job_runnerId_removing_idx")
    .on("job")
    .columns(["runnerId", "id"])
    .where(sql.ref("runnerFilesStatus"), "=", "removing")
    .execute();
}
