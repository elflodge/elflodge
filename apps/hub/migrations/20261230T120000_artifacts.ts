import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // The files a job's agent leaves for the caller, written as its Runner uploads them, before the
  // job succeeds. The previous release has no route to upload one, and cannot delete a blob a row
  // here uses.
  await schema
    .createTable("artifact")
    // Deleting the job deletes its artifacts.
    .addColumn("jobId", "uuid", (col) => col.notNull().references("job.id").onDelete("cascade"))
    // The file's path in the job's `artifacts` folder, relative, with folders. At most 1,024 bytes,
    // as an index entry holds at most about 2,700.
    .addColumn("path", "text", (col) => col.notNull().check(sql`octet_length(path) <= 1024`))
    .addColumn("sha256", "bytea", (col) =>
      col.notNull().references("blob.sha256").onDelete("restrict"),
    )
    // With the content, so an upload of a file the agent has since corrected, arriving late, adds a
    // row rather than replacing the corrected one's. The job's success keeps the ones it lists.
    .addPrimaryKeyConstraint("artifact_pkey", ["jobId", "path", "sha256"])
    .execute();
  // For the reference check of deleting a blob, and for finding whether any job still uses one.
  await schema.createIndex("artifact_sha256_idx").on("artifact").column("sha256").execute();
}
