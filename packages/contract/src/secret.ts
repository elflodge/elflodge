import * as z from "zod/mini";

// Secrets: credentials the Organization stores for jobs to use without holding them (ADR 0060).

export const MAX_SECRET_NAME_LENGTH = 128;
/** Servers commonly take 8 KiB of headers, and a signed token fits well within it. */
export const MAX_SECRET_VALUE_LENGTH = 8192;
/** Both a judgement: more than one service, or one Batch's work, should need. */
export const MAX_SECRET_HOSTS = 20;
export const MAX_BATCH_SECRETS = 50;

/**
 * Variables a job's sandbox sets itself, among them those that name its certificate and its proxy,
 * so the job would not find the Secret, and those that change how its programs load.
 */
const RESERVED_NAMES =
  /^(?:PATH|(?:OLD)?PWD|SHLVL|IFS|HOME|SHELL|USER|LOGNAME|LANG|LANGUAGE|TZ|TMPDIR|SANDBOX_RUNTIME|LC_.*|LD_.*|DYLD_.*|NODE_OPTIONS|(?:.*_)?CA_(?:BUNDLE|CERTS|FILE)|(?:.*_)?SSL_CERT_(?:FILE|DIR)|GIT_CONFIG_.*|PIP_CERT|DENO_CERT|(?:GIT_SSL|CARGO_HTTP)_CAINFO|CLOUDSDK_(?:PROXY_.*|CORE_CUSTOM_CA_CERTS_FILE)|GIT_SSH_COMMAND|JAVA_TOOL_OPTIONS|(?:.*_)?PROXY|ELFLODGE_.*|PI_ENV_.*)$/;

export const SECRET_VARIABLE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** The environment variable a job finds a Secret under. */
export const secretVariableSchema = z.string().check(
  z.regex(SECRET_VARIABLE_PATTERN, "Expected capital letters, digits and `_`, a letter first"),
  z.maxLength(MAX_SECRET_NAME_LENGTH),
  z.refine((name) => !RESERVED_NAMES.test(name), "This variable is the sandbox's own"),
);

/** A Secret's name, which can always be its variable too, as it mostly is. */
export const secretNameSchema = secretVariableSchema.check(
  z.describe(
    "The Secret's name, such as `GITHUB_TOKEN`: capital letters, digits and `_`, a letter first, as jobs mostly find it under an environment variable of the same name.",
  ),
);

/**
 * A host a Secret may be sent to, as URLs name it in lower case, with its port when that is not
 * HTTPS's own. No wildcards: a Secret goes only where someone named.
 */
export const secretHostSchema = z.string().check(
  z.maxLength(260),
  z.refine((host) => {
    const url = URL.parse(`https://${host}`);
    // `URL` lowers the case, drops `:443` and reads a path or a user apart from the host, so only
    // a host written the one way requests are compared by comes back unchanged. It keeps a final
    // dot, which requests lose.
    return url !== null && url.host === host && !/\*|\.(?::|$)/.test(host);
  }, "Expected a host in lower case, such as `api.github.com` or `git.example.com:8443`, without `https://`, a path or a wildcard"),
);

export const secretHostsSchema = z.array(secretHostSchema).check(
  z.minLength(1),
  z.maxLength(MAX_SECRET_HOSTS),
  z.refine((hosts) => new Set(hosts).size === hosts.length, "Each host appears once"),
  z.describe(
    "The hosts the Secret may be sent to, over HTTPS: exact names, each with its port when that is not 443, such as `api.github.com`. `github.com` does not include `api.github.com`.",
  ),
);

/** The header most services take a credential in, and git over HTTPS and package registries all do. */
export const DEFAULT_SECRET_HEADER = "authorization";

/** Headers that frame or route a request, so none carries a credential. */
const FRAMING_HEADERS =
  /^(?:host|connection|content-.*|expect|keep-alive|te|trailer|transfer-encoding|upgrade|proxy-.*)$/;

/**
 * The one header a Secret is sent in. Services repeat other headers in their answers, such as a
 * request's ID or its origin, where a job would read the value.
 */
export const secretHeaderSchema = z.string().check(
  z.maxLength(128),
  z.regex(/^[a-z0-9][a-z0-9_-]*$/, "Expected a header's name in lower case, such as `x-api-key`"),
  z.refine(
    (header) => !FRAMING_HEADERS.test(header.replaceAll("_", "-")),
    "This header does not carry credentials",
  ),
  z.describe(
    "The one request header the Secret is sent in, in lower case: `authorization`, in whatever form the service takes it, Basic sign-in included, or a header of the service's own, such as `x-api-key`. A job's request with the placeholder in another header is refused.",
  ),
);

/** A Secret's value, which goes into a request's header, so it has no line breaks or spaces around it. */
export const secretValueSchema = z
  .string()
  .check(
    z.minLength(1),
    z.maxLength(MAX_SECRET_VALUE_LENGTH),
    z.regex(
      /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/,
      "Expected one line of ASCII text, without spaces around it",
    ),
    z.describe("The credential itself. No call returns it."),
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
