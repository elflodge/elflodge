import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // The blob that holds a closed job's input text and events, which then leave the database
  // (ADR 0059). Null while they are here: until the job is closed, and where files are in a folder.
  await schema
    .alterTable("job")
    .addColumn("archiveSha256", "bytea", (column) =>
      column.references("elflodge.blob.sha256").onDelete("restrict"),
    )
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
