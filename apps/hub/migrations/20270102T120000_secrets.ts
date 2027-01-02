import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  await schema
    .createTable("secret")
    // Deleting the Organization deletes its Secrets.
    .addColumn("organizationId", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("name", "text", (col) => col.notNull())
    // Encrypted under the key Better Auth signs sessions with (ADR 0060).
    .addColumn("encryptedValue", "text", (col) => col.notNull())
    // The hosts it may be sent to, without a port.
    .addColumn("hosts", sql`text[]`, (col) => col.notNull().check(sql`cardinality("hosts") > 0`))
    // The one request header it is sent in, in lower case.
    .addColumn("header", "text", (col) => col.notNull())
    // When it was last set.
    .addColumn("setAt", "timestamptz", (col) => col.notNull())
    .addPrimaryKeyConstraint("secret_pkey", ["organizationId", "name"])
    .execute();
  // The Secrets the Batch's jobs may use, fixed as it is created: each one's name, by the environment
  // variable jobs find it under. Names, not references: a Secret deleted and set again serves the
  // Batches that name it.
  // During a Workers upgrade the previous release can run such a Batch's job without its Secrets, so
  // it cannot sign in. Acceptable: only Batches created during the upgrade are affected.
  await schema
    .alterTable("batch")
    .addColumn("secrets", "jsonb", (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .execute();
}
