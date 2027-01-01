import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // A closed job's input text and events leave the database for one file in the bucket (ADR 0059):
  // the blob `archiveSha256`, whose first `archivedInputBytes` bytes are the line with the input.
  await schema
    .alterTable("job")
    .addColumn("archiveSha256", "bytea", (column) => column.references("elflodge.blob.sha256"))
    .addColumn("archivedInputBytes", "integer")
    .execute();
  await schema
    .alterTable("job")
    .addCheckConstraint(
      "job_archive_check",
      sql`"archiveSha256" is not null or "archivedInputBytes" is null`,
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
