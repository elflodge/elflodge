import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // When the hub deleted the job's content: its input, Input files, events, failure message, output
  // and artifacts. By the hub's clock. Null while the content is there. The previous release, while
  // it still runs against this schema, deletes none and reads such a job as one that had none.
  await schema.alterTable("job").addColumn("contentExpiredAt", "timestamptz").execute();
  await schema
    .alterTable("job")
    .addCheckConstraint(
      "job_contentExpiredAt_check",
      sql`"contentExpiredAt" is null or ("status" in ('succeeded', 'failed', 'cancelled') and num_nonnulls("input", "output", "failureMessage") = 0)`,
    )
    .execute();
  // The hourly sweep finds the finished jobs old enough to have ended a while ago, without reading
  // those whose content is gone already, which only grow.
  await schema
    .createIndex("job_createdAt_content_idx")
    .on("job")
    .column("createdAt")
    .where(sql.ref("contentExpiredAt"), "is", null)
    .where(sql.ref("status"), "in", ["succeeded", "failed", "cancelled"])
    .execute();
}
