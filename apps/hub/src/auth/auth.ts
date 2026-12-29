import { ORPCError } from "@orpc/server";
import { betterAuth } from "better-auth";
import { isAPIError } from "better-auth/api";
// The server's permission evaluator needs a Better Auth endpoint context. This export checks the
// same static roles using only the role and permissions available to the hub's guard.
import { clientSideHasPermission } from "better-auth/client/plugins";
import type { RoleStatements } from "better-auth/plugins/access";
import {
  type Access,
  errorCodeOf,
  Forbidden,
  HubNotSetUp,
  permissionNames,
  Unauthorized,
} from "contract";
import { Context, Effect, Layer, type Types } from "effect";
import { type InflightQueryAbortStrategy, type Kysely, sql } from "kysely";

import { attempt } from "../attempt.ts";
import { Db, openScopedDatabase } from "../db/database.ts";
import { ApikeyId, type Database, OrganizationId } from "../db/types.ts";
import { ac, roles } from "./access.ts";
import { authOptions, type AuthSettings } from "./options.ts";

/** A Better Auth instance with the hub's options. */
export type BetterAuth = ReturnType<typeof betterAuth<ReturnType<typeof authOptions>>>;

/** Better Auth on the hub's database. */
export class Auth extends Context.Service<
  Auth,
  {
    /**
     * Calls Better Auth. What it throws is a defect: its refusals too, as they can carry any status,
     * which no contract declares. A refusal becomes oRPC's error (`betterAuthRefusal`), so the call
     * still answers with its status.
     */
    readonly call: <A>(run: (betterAuth: BetterAuth) => Promise<A>) => Effect.Effect<A>;
  }
>()("hub/Auth", {
  /** Better Auth for the hub, on the database `db`. */
  make: (db: Kysely<Database>, settings: Omit<AuthSettings, "db">) =>
    Effect.sync(() => {
      const instance = betterAuth(authOptions({ ...settings, db }));
      return {
        call: (run) => attempt(() => run(instance), betterAuthRefusal).pipe(Effect.orDie),
      };
    }),
}) {}

/** A Better Auth refusal with its HTTP status and message, if that is what was `thrown`. */
export function betterAuthRefusal(thrown: unknown) {
  return isAPIError(thrown)
    ? new ORPCError(errorCodeOf(thrown.statusCode), {
        message: thrown.body?.message,
        cause: thrown,
      })
    : undefined;
}

/**
 * The hub's database and Better Auth on it, for the Layer's lifetime. On Workers the Layer is built
 * per request, as a connection may serve only the request that opened it, and Better Auth's lazy
 * initialization can wait forever after a cancelled request leaves its promise unsettled
 * (better-auth/better-auth#10315).
 */
export function databaseAndAuthLayer(
  connectionString: string,
  settings: Omit<AuthSettings, "db">,
  inflightQueryAbortStrategy?: InflightQueryAbortStrategy,
) {
  return Layer.effectContext(
    Effect.gen(function* () {
      const db = yield* openScopedDatabase(connectionString);
      return Context.make(Db, yield* Db.make(db, inflightQueryAbortStrategy)).pipe(
        Context.add(Auth, yield* Auth.make(db, settings)),
      );
    }),
  );
}

/**
 * The deployment's Organization (ADR 0007), which owns every member and key, or `undefined` before
 * the hub is set up. There is only one, so the first row is it.
 * Better Auth lists a signed-in user's Organizations. This lookup also runs without a session.
 */
export async function findOrganization(db: Kysely<Database>) {
  return await db.selectFrom("organization").select("id").executeTakeFirst();
}

/**
 * The signed-in user with their Organization and role. A missing session gets a 401, a hub
 * without an Organization gets a 503, and a signed-in account without membership gets a 403.
 */
function requireMember(headers: Headers) {
  return Effect.gen(function* () {
    const auth = yield* Auth;
    // Select the custom GET endpoint's return type, which preserves the database ID brands.
    const session = yield* auth.call((instance) =>
      instance.api.getSession({
        headers,
        method: "GET",
        // This guard does not forward renewal cookies. The dashboard renews through get-session.
        query: { disableRefresh: true },
      }),
    );
    if (!session) return yield* Effect.fail(new Unauthorized());
    // getSession joins session and user, then reads membership once for both the guard and caller.
    const { membership } = session;
    if (membership.status === "hubNotSetUp") return yield* Effect.fail(new HubNotSetUp());
    if (membership.status === "notMember") {
      return yield* Effect.fail(
        new Forbidden({ message: "This account is not a member of the Organization" }),
      );
    }
    return {
      ...session.user,
      organization: membership.organization,
      role: membership.role,
    };
  });
}

/**
 * The API key sent in `x-api-key`, verified to hold `permissions`, or a 401 error. Better Auth's
 * error codes tell a key lacking the permissions from an unknown key; both get the same 401 here, so
 * the answer reveals nothing about the key.
 */
export function requireKey(headers: Headers, permissions: Record<string, string[]>) {
  return Effect.gen(function* () {
    const key = headers.get("x-api-key");
    if (!key) return yield* Effect.fail(new Unauthorized());
    const auth = yield* Auth;
    const result = yield* auth.call((instance) =>
      instance.api.verifyApiKey({ body: { key, permissions } }),
    );
    if (!result.valid || !result.key) {
      // Better Auth answers a key it could not check, such as while the database is unreachable, as
      // it answers an unknown key. Only a hub that reaches its database calls a key unknown;
      // otherwise the call fails as one the hub could not serve, and its caller may retry. Drop
      // this probe once better-auth/better-auth#11665 ships, which makes such a check fail; the
      // Runner's upgrade (`authenticateRunner`) must then answer that failure, an
      // `INTERNAL_SERVER_ERROR` here, with its 503.
      yield* Db.use((database) => database.query((db) => sql`select 1`.execute(db)));
      return yield* Effect.fail(new Unauthorized());
    }
    // Both key configurations give Better Auth an Organization as the key's owner.
    return {
      ...result.key,
      id: ApikeyId(result.key.id),
      referenceId: OrganizationId(result.key.referenceId),
    };
  });
}

/** Check the role from this request's session against the Organization's static permissions. */
export function requireRolePermission(role: string, permissions: RolePermissions) {
  if (clientSideHasPermission({ role, permissions, options: { ac, roles } })) return Effect.void;
  const required = permissionNames(permissions).map((name) => `the ${name} permission`);
  return Effect.fail(
    new Forbidden({ message: `The ${role} role lacks ${required.join(" and ")}` }),
  );
}

/** Permissions a member's role may grant, as Better Auth's check of a role takes them. */
type RolePermissions = Types.DeepMutable<RoleStatements<typeof ac.statements>>;

/** A key's creator for the Organization's key list. Better Auth records the Organization itself. */
export type KeyMetadata = { createdBy: string };

/**
 * Who made a call: the API key it was sent with, as Better Auth verified it, the member, or anyone,
 * unidentified, for a call open to anyone.
 */
export type Caller =
  | { kind: "key"; key: Effect.Success<ReturnType<typeof requireKey>> }
  | { kind: "member"; member: Effect.Success<ReturnType<typeof requireMember>> }
  | { kind: "anyone" };

/**
 * The caller `headers` identify, as `access` allows: the API key sent in `x-api-key`, verified to
 * hold `access.key`, whenever a key is accepted and one is sent; else the signed-in member, where a
 * member is accepted; else anyone, where anyone is accepted; else a 401 error.
 */
export function authenticate(headers: Headers, access: Access) {
  if (access.key && headers.has("x-api-key")) {
    return requireKey(headers, access.key).pipe(
      Effect.map((key): Caller => ({ kind: "key", key })),
    );
  }
  if (access.member) {
    return requireMember(headers).pipe(
      Effect.map((member): Caller => ({ kind: "member", member })),
    );
  }
  if (access.anyone) return Effect.succeed<Caller>({ kind: "anyone" });
  return Effect.fail(new Unauthorized());
}

/** The Organization identified by the verified key or the signed-in member. */
export function callerOrganizationId(caller: Caller) {
  if (caller.kind === "key") return Effect.succeed(caller.key.referenceId);
  if (caller.kind === "member") return Effect.succeed(caller.member.organization.id);
  return Effect.die(new Error("A call requiring an Organization was made by anyone"));
}

/** The key that made a call the contract declares as by key; a member there is a hub defect. */
export function callerKey(caller: Caller) {
  return caller.kind === "key"
    ? Effect.succeed(caller.key)
    : Effect.die(new Error(`A call the contract declares as by key was made by ${caller.kind}`));
}

/** The member who made a call the contract declares as by member; a key there is a hub defect. */
export function callerMember(caller: Caller) {
  return caller.kind === "member"
    ? Effect.succeed(caller.member)
    : Effect.die(new Error(`A call the contract declares as by member was made by ${caller.kind}`));
}
