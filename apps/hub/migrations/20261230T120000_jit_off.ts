import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // With a long queue, Postgres would compile the placement statement at every Runner's sync, which
  // takes far longer than running it. Postgres 19 has JIT off by default for such misjudged costs.
  // Set for the hub's role in the hub's database only, which needs no privilege and leaves other
  // databases alone. A connection option would not do on Workers, where Hyperdrive opens the
  // connections. It applies to connections opened from now on.
  await sql`
    do $$ begin
      execute format('alter role current_user in database %I set jit = off', current_database());
    end $$
  `.execute(db);
}
