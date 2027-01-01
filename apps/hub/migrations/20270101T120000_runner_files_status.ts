import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  await schema.createType("runnerFilesStatus").asEnum(["removing", "removed"]).execute();
  // Where the removal of the job's files from its Runner stands: `removing` once the hub asks for it,
  // as the job can never be resumed, and `removed` once its Runner confirms it. Null until then, and
  // when no Runner has files of it. Jobs that ended before this, or that the previous release ends
  // while it still runs against this schema, are null too: the sweep asks for theirs.
  await schema
    .alterTable("job")
    .addColumn("runnerFilesStatus", sql`elflodge."runnerFilesStatus"`)
    .execute();
  await schema
    .alterTable("job")
    .addCheckConstraint(
      "job_runnerFilesStatus_check",
      sql`"runnerFilesStatus" is null or ("runnerId" is not null and "status" in ('succeeded', 'failed', 'cancelled'))`,
    )
    .execute();
  // Every answer to a Runner reads the removals it owes.
  await schema
    .createIndex("job_runnerId_removing_idx")
    .on("job")
    .columns(["runnerId", "id"])
    .where(sql.ref("runnerFilesStatus"), "=", "removing")
    .execute();
}
