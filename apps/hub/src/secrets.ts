import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { Forbidden, NotFound, type Secret, SecretUnreadable } from "contract";
import { Effect } from "effect";
import { type Expression, expressionBuilder, type Kysely, sql, type SqlBool } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/postgres";

import { Auth, type Caller, requireRolePermission } from "./auth/auth.ts";
import { Db } from "./db/database.ts";
import {
  type BatchRow,
  type Database,
  type JobId,
  type JobRow,
  type OrganizationId,
  type RunnerId,
  type RunnerRow,
  SecretName,
} from "./db/types.ts";
import { connectedOf } from "./runners.ts";

// The Organization's Secrets (ADR 0060). A value is encrypted as Better Auth encrypts what it
// stores, under its own key, `BETTER_AUTH_SECRET`.
// It is decrypted only for the Runner its job is placed on. A deployment serves one Organization, so
// the table's every row is its own.

const SECRET_COLUMNS = ["name", "hosts", "header", "setAt"] as const;

/** Refuses a member whose role may not set Secrets; a key's permission is checked before the call. */
export function requireSecretSetter(caller: Caller) {
  return caller.kind === "member"
    ? requireRolePermission(caller.member.role, { secret: ["set"] })
    : Effect.void;
}

/**
 * Refuses an API key that submits jobs which may use `secrets` without the `secret:use` permission.
 * A member may submit them, as they may any job (ADR 0045).
 */
export function requireSecretUse(caller: Caller, secrets: readonly string[]) {
  if (secrets.length === 0 || caller.kind !== "key") return Effect.void;
  if (caller.key.permissions?.secret?.includes("use")) return Effect.void;
  return Effect.fail(
    new Forbidden({ message: "The Batch's jobs use Secrets, and the key lacks secret:use" }),
  );
}

/** What is wrong with the Secrets a new Batch names: those that do not exist. */
export async function unknownSecretProblems(db: Kysely<Database>, names: readonly string[]) {
  if (names.length === 0) return [];
  const rows = await db.selectFrom("secret").select("name").execute();
  const known = new Set<string>(rows.map(({ name }) => name));
  return names.flatMap((name, index) =>
    known.has(name)
      ? []
      : [{ message: `There is no Secret ${name}`, path: ["agent", "secrets", index] }],
  );
}

/** The Secrets, by name, without their values. */
export const listSecrets = Db.use((database) =>
  database.query((db) => db.selectFrom("secret").select(SECRET_COLUMNS).orderBy("name").execute()),
);

/** Stores the Secret, in place of any with its name. */
export function setSecret(
  organizationId: OrganizationId,
  { value, ...secret }: Omit<Secret, "setAt"> & { value: string },
) {
  return Effect.gen(function* () {
    const auth = yield* Auth;
    const encryptedValue = yield* auth.call(async ({ $context }) =>
      symmetricEncrypt({ key: (await $context).secretConfig, data: value }),
    );
    const columns = {
      hosts: secret.hosts,
      header: secret.header,
      encryptedValue,
      setAt: new Date(),
    };
    return yield* Db.use((database) =>
      database.query((db) =>
        db
          .insertInto("secret")
          .values({ organizationId, name: SecretName(secret.name), ...columns })
          .onConflict((conflict) =>
            conflict.columns(["organizationId", "name"]).doUpdateSet(columns),
          )
          .returning(SECRET_COLUMNS)
          .executeTakeFirstOrThrow(),
      ),
    );
  });
}

export function deleteSecret(name: string) {
  return Effect.gen(function* () {
    const deleted = yield* Db.use((database) =>
      database.query((db) =>
        db
          .deleteFrom("secret")
          .where("name", "=", SecretName(name))
          .returning("name")
          .executeTakeFirst(),
      ),
    );
    if (!deleted) yield* Effect.fail(new NotFound());
  });
}

/** The Secrets a Batch with `names` may use now of those it names. */
function secretsNamed(names: Expression<BatchRow["secrets"]>) {
  return expressionBuilder<Database>()
    .selectFrom("secret")
    .where((eb) => eb("secret.name", "=", eb.fn.any(eb.cast<SecretName[]>(names, sql`text[]`))))
    .orderBy("secret.name");
}

/** What a run tells its Runner of its Secrets (`Run["secrets"]`): which, and when each was set. */
export function runSecretsOf(names: Expression<BatchRow["secrets"]>) {
  return jsonArrayFrom(secretsNamed(names).select(["secret.name", "secret.setAt"]));
}

/** Whether one of the Secrets a Batch names has been deleted. */
export function secretMissing(names: Expression<BatchRow["secrets"]>): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  // A subquery of no outer column: Postgres reads the table once for a whole queue.
  return eb.not(
    eb(
      names,
      "<@",
      eb
        .selectFrom("secret")
        .select((all) =>
          all.fn
            .coalesce(
              all.fn.agg<string[]>("array_agg", [all.cast<string>("secret.name", "text")]),
              sql<string[]>`'{}'::text[]`,
            )
            .as("names"),
        ),
    ),
  );
}

/** Whether the Runner that reported `capabilities` can give jobs Secrets. */
export function givesSecrets(
  capabilities: Expression<RunnerRow["capabilities"]>,
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  return eb(
    capabilities,
    "@>",
    eb.cast<RunnerRow["capabilities"]>(eb.val('{"secrets":true}'), "jsonb"),
  );
}

/** Whether no Runner connected at `now` that may take the job can give jobs Secrets. */
export function secretsUnsupported(
  runnerId: Expression<JobRow["runnerId"]>,
  now: Date,
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  return eb.not(
    eb.exists(
      eb
        .selectFrom("runner as r")
        .select("r.id")
        .where((where) => connectedOf(where.ref("r.lastSeenAt"), now))
        .where((where) => where.or([where(runnerId, "is", null), where("r.id", "=", runnerId)]))
        .where((where) => givesSecrets(where.ref("r.capabilities"))),
    ),
  );
}

/**
 * The Secrets the job `jobId` may use, with their values, for the Runner it is placed on. Refused
 * when one cannot be decrypted, as once `BETTER_AUTH_SECRET` was replaced.
 */
export function readJobSecrets(runnerId: RunnerId, jobId: JobId) {
  return Effect.gen(function* () {
    const auth = yield* Auth;
    const job = yield* Db.use((database) =>
      database.query((db) =>
        db
          .selectFrom("job")
          .innerJoin("batch", "batch.uid", "job.batchUid")
          .select((eb) =>
            jsonArrayFrom(
              secretsNamed(eb.ref("batch.secrets")).select([
                "secret.name",
                "secret.hosts",
                "secret.header",
                "secret.setAt",
                "secret.encryptedValue",
              ]),
            ).as("secrets"),
          )
          .where("job.id", "=", jobId)
          .where("job.runnerId", "=", runnerId)
          .where("job.placedAt", "is not", null)
          .where("job.status", "in", ["queued", "running"])
          .executeTakeFirst(),
      ),
    );
    if (!job) return yield* Effect.fail(new NotFound());
    return yield* Effect.forEach(job.secrets, ({ encryptedValue, ...secret }) =>
      auth
        .call(async ({ $context }) => {
          const key = (await $context).secretConfig;
          return symmetricDecrypt({ key, data: encryptedValue }).catch(() => undefined);
        })
        .pipe(
          Effect.flatMap((value) =>
            value === undefined
              ? Effect.fail(
                  new SecretUnreadable({
                    message: `The Secret ${secret.name} cannot be decrypted, as the hub's BETTER_AUTH_SECRET was replaced since it was set. Set it again, then resume the job.`,
                  }),
                )
              : Effect.succeed({ ...secret, value }),
          ),
        ),
    );
  });
}
