import { promises as fs } from "node:fs";
import path from "node:path";

import { Kysely, PostgresDialect, sql } from "kysely";
import { FileMigrationProvider, Migrator } from "kysely/migration";

import { DB_SCHEMA, openPool } from "./database.ts";

/**
 * Applies all pending migrations to the database at `connectionString`, from `migrationFolder`,
 * and turns off JIT for the hub's connections. Runs in Node, not in the Worker.
 */
export async function migrateDatabase(
  connectionString: string,
  migrationFolder = path.join(import.meta.dirname, "../../migrations"),
) {
  await using db = new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: openPool(connectionString) }),
  });
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder,
    }),
    // Kysely's own tables, which record the applied migrations, live with the hub's.
    migrationTableSchema: DB_SCHEMA,
  });
  const { error } = await migrator.migrateToLatest();
  if (error) throw error;
  await turnOffJit(db);
}

/**
 * Turns off JIT for the role `db` signs in with, in this database only, on connections opened from
 * now on. With a long queue, Postgres would compile the placement statement at every Runner's sync,
 * which takes far longer than running it; from Postgres 19, JIT is off by default. A connection
 * option would leave out Workers, whose connections Hyperdrive opens. Not a migration: a dump
 * leaves out a role's settings, so a restored database needs it again.
 */
async function turnOffJit(db: Kysely<unknown>) {
  const { rows } = await sql<{ database: string }>`
    select current_database() as database where current_setting('jit')::boolean
  `.execute(db);
  for (const { database } of rows) {
    await sql`alter role current_user in database ${sql.id(database)} set jit = off`.execute(db);
  }
}
