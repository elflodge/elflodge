import * as z from "zod/mini";

// Secrets: credentials the Organization stores for jobs to use without seeing them (ADR 0060).

export const MAX_SECRET_NAME_LENGTH = 128;
/** The most a job's environment should carry, and more than any token sent in a header needs. */
export const MAX_SECRET_VALUE_LENGTH = 8192;
export const MAX_SECRET_HOSTS = 20;
/** How many Secrets one Batch's jobs may use. */
export const MAX_BATCH_SECRETS = 50;

/**
 * Variables a job's sandbox sets or its programs need, which a Secret of that name would replace
 * with a placeholder.
 */
const RESERVED_NAMES =
  /^(?:PATH|HOME|SHELL|USER|LOGNAME|LANG|LANGUAGE|TZ|TMPDIR|SANDBOX_RUNTIME|LC_.*|LD_.*|DYLD_.*|NODE_OPTIONS|(?:.*_)?CA_(?:BUNDLE|CERTS|FILE)|SSL_CERT_(?:FILE|DIR)|(?:.*_)?PROXY|ELFLODGE_.*|PI_ENV_.*)$/;

/** A Secret's name: the environment variable jobs find it under. */
export const secretNameSchema = z.string().check(
  z.regex(/^[A-Z][A-Z0-9_]*$/, "Expected capital letters, digits and `_`, a letter first"),
  z.maxLength(MAX_SECRET_NAME_LENGTH),
  z.refine((name) => !RESERVED_NAMES.test(name), "This variable is the sandbox's own"),
  z.describe(
    "The Secret's name, which is the environment variable jobs find it under, such as `GITHUB_TOKEN`: capital letters, digits and `_`, a letter first.",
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
  z.refine((header) => !FRAMING_HEADERS.test(header), "This header does not carry credentials"),
  z.describe(
    "The one request header the Secret is sent in, in lower case: `authorization`, as a token or as the password of Basic sign-in, or a header of the service's own, such as `x-api-key`. In any other place the placeholder stays a placeholder.",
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

/** A Secret as it is set. */
export const secretSettingSchema = z.strictObject({
  name: secretNameSchema,
  value: secretValueSchema,
  hosts: secretHostsSchema,
  header: z._default(secretHeaderSchema, DEFAULT_SECRET_HEADER),
});

/** The names of the Secrets a Batch's jobs may use. */
export const secretNamesSchema = z.array(secretNameSchema).check(
  z.maxLength(MAX_BATCH_SECRETS),
  z.refine((names) => new Set(names).size === names.length, "Each Secret appears once"),
);

/** A Secret as the Runner that runs a job gets it. */
export const jobSecretSchema = z.object({
  name: secretNameSchema,
  value: secretValueSchema,
  hosts: secretHostsSchema,
  header: secretHeaderSchema,
  /** When it was last set, as `Run["secrets"]` gives it. */
  setAt: z.string(),
});
export type JobSecret = z.infer<typeof jobSecretSchema>;
