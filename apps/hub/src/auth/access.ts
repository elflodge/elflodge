import { createAccessControl } from "better-auth/plugins/access";
import {
  adminAc,
  defaultStatements,
  memberAc,
  ownerAc,
} from "better-auth/plugins/organization/access";
import { KEY_PERMISSIONS } from "contract";

/** What an API key or a member's role may do, in Better Auth's `{ resource: actions }` shape. */
const statements = {
  ...defaultStatements,
  // The key routes require a member's session so an API key cannot manage other keys.
  // The hub lists API keys for members whose role grants apiKey:read. Better Auth checks the
  // signed-in member's permissions when it creates or deletes a key on their behalf.
  apiKey: ["create", "read", "update", "delete"],
  ...KEY_PERMISSIONS,
  // Reading the Organization's usage and setting its spend limit, which a member's role grants. No
  // key may be granted them: a script that could raise the limit would not be held to it.
  usage: ["read", "limit"],
  // Setting the Organization's default model, which a member's role grants, as it decides what the
  // Batches that name none cost.
  model: ["setDefault"],
} as const;

export const ac = createAccessControl(statements);

/**
 * Better Auth's default organization roles, with key management granted to owners and admins, as in
 * Better Auth's API key docs. Its key routes let owners do everything anyway; granting it in the role
 * makes a check of the role's permissions, as the hub makes before removing a Runner, decide as they
 * do. Members have none, so keys stay with admins and owners, as Buildkite's agent tokens do. Owners
 * and admins also read the Organization's usage, which shows what every member's work cost, and set
 * its spend limit and default model. They also set its Secrets, which every member's jobs may use.
 */
export const roles = {
  owner: ac.newRole({
    ...ownerAc.statements,
    apiKey: ["create", "read", "update", "delete"],
    usage: ["read", "limit"],
    model: ["setDefault"],
    secret: ["use", "set"],
  }),
  admin: ac.newRole({
    ...adminAc.statements,
    apiKey: ["create", "read", "update", "delete"],
    usage: ["read", "limit"],
    model: ["setDefault"],
    secret: ["use", "set"],
  }),
  member: memberAc,
};
