import * as z from "zod/mini";

import { ENVIRONMENT_VARIABLE_NAME } from "./patterns.ts";

// Secrets: credentials the Organization stores for jobs to use without holding them (ADR 0060).

/** As many as GitHub gives a repository. The hub repeats the list for every job it tells a Runner of. */
export const MAX_BATCH_SECRETS = 100;

/** The environment variable a job finds a Secret under. */
export const secretVariableSchema = z
  .string()
  .check(
    z.regex(
      ENVIRONMENT_VARIABLE_NAME,
      "Expected a variable's name: letters, digits and `_`, not beginning with a digit",
    ),
  );

/** A Secret's name, which can always be its variable too, as it mostly is. */
export const secretNameSchema = secretVariableSchema.check(
  z.describe(
    "The Secret's name, such as `GITHUB_TOKEN`: letters, digits and `_`, not beginning with a digit, as jobs mostly find it under an environment variable of the same name.",
  ),
);

/** No wildcards: a Secret goes only where someone named. */
export const secretHostsSchema = z
  .array(
    z
      .hostname("Expected a host, such as `api.github.com`, without `https://`, a port or a path")
      .check(z.toLowerCase()),
  )
  .check(
    z.minLength(1),
    z.describe(
      "The hosts the Secret may be sent to, over HTTPS on any port: exact names, such as `api.github.com`. `github.com` does not include `api.github.com`.",
    ),
  );

/** The header most services take a credential in, and git over HTTPS and package registries all do. */
export const DEFAULT_SECRET_HEADER = "authorization";

/** Whether a request can carry a header of this name and value, as the platform's own `Headers` says. */
function fitsHeader(name: string, value = "") {
  try {
    return new Headers([[name, value]]).has(name);
  } catch {
    return false;
  }
}

/**
 * The one header a Secret is sent in. Services repeat other headers in their answers, such as a
 * request's ID or its origin, where a job would read the value.
 */
export const secretHeaderSchema = z.string().check(
  z.toLowerCase(),
  // The `Headers` of Workers take an empty name.
  z.minLength(1),
  z.refine((name) => fitsHeader(name), "Expected a header's name, such as `x-api-key`"),
  z.describe(
    "The one request header the Secret is sent in: `authorization`, in whatever form the service takes it, Basic sign-in included, or a header of the service's own, such as `x-api-key`. A job's request with the placeholder in another header is refused.",
  ),
);

/** A Secret's value, which goes into a request's header. */
export const secretValueSchema = z.string().check(
  // A file or `echo` ends it with a line break, which no credential has.
  z.trim(),
  z.minLength(1),
  z.refine(
    (value) => fitsHeader(DEFAULT_SECRET_HEADER, value),
    "Expected text a request's header can carry, on one line",
  ),
  z.describe("The credential itself, without the spaces around it. No call returns it."),
);

/** A Secret as the hub lists it: never its value. */
export const secretSchema = z
  .object({
    name: secretNameSchema,
    hosts: secretHostsSchema,
    header: secretHeaderSchema,
    /** When it was last set. */
    setAt: z.date(),
  })
  .register(z.globalRegistry, { id: "Secret" });
export type Secret = z.infer<typeof secretSchema>;

/** A Secret as it is set. Without a header, one it replaces keeps its own. */
export const secretSettingSchema = z.strictObject({
  ...z.pick(secretSchema, { name: true, hosts: true }).shape,
  value: secretValueSchema,
  header: z.optional(secretHeaderSchema),
});

/**
 * The Secrets a Batch's jobs may use: each one's name, by the variable jobs find it under. The two
 * are apart so that one of several credentials for a tool can have the variable the tool reads. The
 * limit is a refinement, which JSON Schema cannot carry, so `maxProperties` states it there.
 */
export const batchSecretsSchema = z
  .record(secretVariableSchema, secretNameSchema, {
    // What is wrong with the variable, in place of "Invalid key in record".
    error: (issue) => (issue.code === "invalid_key" ? issue.issues[0]?.message : undefined),
  })
  .check(
    z.refine(
      (secrets) => Object.keys(secrets).length <= MAX_BATCH_SECRETS,
      `At most ${MAX_BATCH_SECRETS} Secrets`,
    ),
    z.meta({ maxProperties: MAX_BATCH_SECRETS }),
  );
export type BatchSecrets = z.infer<typeof batchSecretsSchema>;

/** A Secret as the Runner that runs a job gets it. */
export const jobSecretSchema = z.extend(secretSchema, {
  value: secretValueSchema,
  /** When it was last set, as `Run["secrets"]` gives it. */
  setAt: z.string(),
});
export type JobSecret = z.infer<typeof jobSecretSchema>;
