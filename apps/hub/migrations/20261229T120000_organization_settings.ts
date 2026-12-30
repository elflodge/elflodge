import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // The Organization's settings, each a column of its own. The table is apart from Better Auth's
  // `organization`, whose row every new Batch's foreign key locks, while placement holds this one's
  // lock (ADR 0054). No row means every default. The previous release ignores the table: jobs it
  // places are not held to a limit, and count in what the next placement reads.
  await db.schema
    .withSchema("elflodge")
    .createTable("organizationSettings")
    // Deleting the Organization deletes its settings.
    .addColumn("organizationId", "text", (col) =>
      col.primaryKey().references("organization.id").onDelete("cascade"),
    )
    // Null when the Organization has no limit.
    .addColumn("monthlySpendLimitUsd", "numeric", (col) =>
      col.check(sql`"monthlySpendLimitUsd" > 0`),
    )
    .execute();
}
