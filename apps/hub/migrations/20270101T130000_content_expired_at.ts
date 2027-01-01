import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // When the hub deleted the job's content: its input, Input files, events, failure message, output
  // and artifacts. By the hub's clock. Null while the content is there. The previous release, while
  // it still runs against this schema, deletes none and reads such a job as one that had none.
  await schema.alterTable("job").addColumn("contentExpiredAt", "timestamptz").execute();
  // Only a finished job has lost its content. The previous release can resume a job however long ago
  // it ended: this refuses that once the job has nothing left to run on.
  await schema
    .alterTable("job")
    .addCheckConstraint(
      "job_contentExpiredAt_check",
      sql`"contentExpiredAt" is null or ("status" in ('succeeded', 'failed', 'cancelled') and num_nonnulls("input", "output", "failureMessage") = 0)`,
    )
    .execute();
}
