import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // When the hub deleted the finished job's details: its input, Input files, events and artifacts. By
  // the hub's clock. Null while they are there. The previous release, while it still runs against
  // this schema, deletes none and reads such a job as one that had none.
  await schema.alterTable("job").addColumn("detailsDeletedAt", "timestamptz").execute();
  // Only a finished job has lost its details. The previous release can resume a job however long ago
  // it ended: this refuses that once the job has nothing left to run on.
  await schema
    .alterTable("job")
    .addCheckConstraint(
      "job_detailsDeletedAt_check",
      sql`"detailsDeletedAt" is null or ("status" in ('succeeded', 'failed', 'cancelled') and "input" is null)`,
    )
    .execute();
}
