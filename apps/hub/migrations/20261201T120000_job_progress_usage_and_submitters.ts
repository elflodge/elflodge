import { type Kysely, sql } from "kysely";

// The creator of a submission key may differ from the caller who used it. This migration drops
// the creator IDs on submissions. Restoring them requires a pre-upgrade backup.
export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  const emptyCalls = sql`'{}'::jsonb`;
  const emptyUsage = sql`'{"models": {}, "tools": {}}'::jsonb`;

  // Build the job indexes before changing any tables or dropping the old Runner index.
  // Altering job or dropping its index holds an exclusive lock on job until commit. Building
  // the new indexes first lets queries keep reading job during the builds.
  // Both Runner indexes page by job ID. Runner sync also needs paused jobs.
  await schema.createIndex("job_runnerId_id_idx").on("job").columns(["runnerId", "id"]).execute();
  await schema
    .createIndex("job_runnerId_unfinished_id_idx")
    .on("job")
    .columns(["runnerId", "id"])
    .where(sql.ref("status"), "in", ["queued", "running", "paused"])
    .execute();
  // Batch pages count jobs in every status. Both columns are in the index for index-only scans.
  await schema
    .createIndex("job_batchUid_status_idx")
    .on("job")
    .columns(["batchUid", "status"])
    .execute();
  // The global status counts read only unfinished jobs, excluding most of the history.
  await schema
    .createIndex("job_status_unfinished_idx")
    .on("job")
    .column("status")
    .where(sql.ref("status"), "in", ["queued", "running", "paused"])
    .execute();
  // A Batch counts unsent queued jobs waiting for its Canary. The flag covers that count.
  await schema
    .createIndex("job_batchUid_queued_unsent_idx")
    .on("job")
    .columns(["batchUid", "inCanary"])
    .where(sql.ref("status"), "=", "queued")
    .where(sql.ref("placedAt"), "is", null)
    .execute();
  // The global statusUnknown list pages by ID and checks placed jobs that are queued or running.
  // Keep the predicate in step with the eligibility check in jobs.ts.
  await schema
    .createIndex("job_placed_queued_running_id_idx")
    .on("job")
    .column("id")
    .where(sql.ref("placedAt"), "is not", null)
    .where(sql.ref("status"), "in", ["queued", "running"])
    .execute();

  await schema
    .alterTable("jobProgress")
    // Hub time of the current run's last report. Until its first report, placement time stands in.
    // Placement and resume clear it for the next run.
    .addColumn("lastReportedAt", "timestamptz")
    // Null until placement authorizes a run to report, including after resuming an unstarted job.
    .addColumn("runId", "uuid")
    .addColumn("toolCalls", "jsonb", (col) => col.notNull().defaultTo(emptyCalls))
    .execute();
  // Only a placed run can still report. Other jobs get a progress run ID on placement or resume.
  // A placement by v0.10.0 during the upgrade can leave the progress run ID missing or stale.
  // When the new Hub handles that run's reports, it records the status and outcome, but the
  // reports cannot refresh lastReportedAt. The job can show statusUnknown until it pauses or ends.
  await db
    .$extendTables<{
      job: { id: string; runId: string | null; status: string; placedAt: Date | null };
      jobProgress: { jobId: string; runId: string | null };
    }>()
    .withSchema("elflodge")
    .updateTable("jobProgress as p")
    .from("job as j")
    .set((eb) => ({ runId: eb.ref("j.runId") }))
    .whereRef("j.id", "=", "p.jobId")
    .where("j.status", "in", ["queued", "running"])
    .where("j.placedAt", "is not", null)
    .execute();

  // The stored job end time is the closest timestamp for earlier records. New records use the
  // database clock so a late report counts toward the UTC day when the hub recorded it.
  await schema
    .alterTable("usageRecord")
    .addColumn("recordedAt", "timestamptz", (col) => col.notNull().defaultTo(sql`now()`))
    .execute();
  await db
    .$extendTables<{ usageRecord: { recordedAt: Date; endedAt: Date } }>()
    .withSchema("elflodge")
    .updateTable("usageRecord")
    .set((eb) => ({ recordedAt: eb.ref("endedAt") }))
    .execute();

  await schema.dropIndex("job_runnerId_unfinished_idx").execute();

  // Every existing submission used an API key. Preserve its ID and name even for revoked keys,
  // and require future writers to supply the kind. Only unnamed keys may have a null name.
  await schema.createType("submitterKind").asEnum(["key", "member"]).execute();
  for (const table of ["batch", "job", "usageRecord"]) {
    await schema.alterTable(table).renameColumn("submitterKeyId", "submitterId").execute();
    await schema.alterTable(table).renameColumn("submitterKeyName", "submitterName").execute();
    await schema
      .alterTable(table)
      .dropColumn("submitterMemberId")
      .addColumn("submitterKind", sql`elflodge."submitterKind"`, (col) =>
        col.notNull().defaultTo("key"),
      )
      .execute();
    await schema
      .alterTable(table)
      .alterColumn("submitterKind", (col) => col.dropDefault())
      .execute();
    await schema
      .alterTable(table)
      .addCheckConstraint(
        `${table}_submitterName_check`,
        sql`"submitterKind" = 'key' or "submitterName" is not null`,
      )
      .execute();
  }

  // Old records cannot be split by model or tool, and tool calls are counted from upgrade.
  // Drop the record defaults after backfill so an old writer cannot advance a job's totals
  // without recording the corresponding breakdown.
  await schema
    .alterTable("usageRecord")
    .addColumn("usage", "jsonb", (col) => col.notNull().defaultTo(emptyUsage))
    .addColumn("toolCalls", "jsonb", (col) => col.notNull().defaultTo(emptyCalls))
    .execute();
  await schema
    .alterTable("usageRecord")
    .alterColumn("usage", (col) => col.dropDefault())
    .alterColumn("toolCalls", (col) => col.dropDefault())
    .execute();
  await schema
    .alterTable("job")
    .addColumn("recordedUsage", "jsonb", (col) => col.notNull().defaultTo(emptyUsage))
    .addColumn("recordedToolCalls", "jsonb", (col) => col.notNull().defaultTo(emptyCalls))
    .execute();
  // A job with a prior record takes its current counters as baseline to avoid counting them
  // twice. Use since its last end remains unattributed. Check for a record because an earlier
  // end could record zero tokens and cost. A job awaiting its first end starts at zero.
  await db
    .$extendTables<{
      job: { id: string; recordedUsage: unknown };
      jobProgress: { jobId: string; usage: unknown };
      usageRecord: { id: number; jobId: string };
    }>()
    .withSchema("elflodge")
    .updateTable("job")
    .from("jobProgress")
    .set((eb) => ({ recordedUsage: eb.ref("jobProgress.usage") }))
    .whereRef("jobProgress.jobId", "=", "job.id")
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("usageRecord")
          .select("usageRecord.id")
          .whereRef("usageRecord.jobId", "=", "job.id"),
      ),
    )
    .execute();

  // Keep the hub timestamps on stored chunks. New chunks take the database's transaction time.
  // Runners resend events an old hub could not write during the upgrade.
  await schema.alterTable("jobEventChunk").renameColumn("storedAt", "recordedAt").execute();
  await schema
    .alterTable("jobEventChunk")
    .alterColumn("recordedAt", (col) => col.setDefault(sql`now()`))
    .execute();

  await schema
    .createIndex("usageRecord_recordedAt_idx")
    .on("usageRecord")
    .column("recordedAt")
    .execute();
}
