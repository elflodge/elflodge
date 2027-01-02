import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // Files' bytes leave the database for a folder or a bucket (ADR 0031). Those stored here are not
  // copied.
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
