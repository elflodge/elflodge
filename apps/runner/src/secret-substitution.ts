import type {
  FilterRequestCallback,
  RequestDecision,
  RequestInfo,
} from "@anthropic-ai/sandbox-runtime";
import type { JobSecret } from "contract";

// What the proxy does with a placeholder in a job's request (ADR 0060). Kept apart from the worker
// that runs it, so it can be read and tested alone.

/** What a job's placeholder stands for. */
export type Grant = Pick<JobSecret, "name" | "value" | "hosts" | "header">;

const PLACEHOLDER = /elf_secret_[0-9a-f]{64}/;
const WHOLE_PLACEHOLDER = new RegExp(`^${PLACEHOLDER.source}$`);
const BASIC = /^Basic +([A-Za-z0-9+/]+={0,2})$/i;

const basicOf = (pair: string) => `Basic ${Buffer.from(pair).toString("base64")}`;

/** The placeholder for the keyed hash `digest`, in hex. */
export const placeholderOf = (digest: string) => `elf_secret_${digest}`;

/** `target` as a Secret's hosts are written: with its port only when that is not HTTPS's own. */
function hostOf({ host, port }: NonNullable<RequestInfo["target"]>) {
  const name = host.includes(":") ? `[${host}]` : host;
  return port === 443 ? name : `${name}:${port}`;
}

/**
 * Where `header`'s value holds a placeholder as its whole credential, and how to write the value
 * with another in its place: the header's whole value, one after a scheme such as `Bearer`, or the
 * password of Basic sign-in. Some services, GitHub and Stripe among them, take the credential as
 * Basic's user name with nothing, or `x-oauth-basic`, as its password.
 */
function credentialIn(
  header: string,
): { placeholder: string; write(value: string): string } | undefined {
  const basic = BASIC.exec(header)?.[1];
  if (basic !== undefined) {
    const decoded = Buffer.from(basic, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    const [user, password] = [decoded.slice(0, colon), decoded.slice(colon + 1)];
    if (WHOLE_PLACEHOLDER.test(password))
      return { placeholder: password, write: (value) => basicOf(`${user}:${value}`) };
    if (WHOLE_PLACEHOLDER.test(user) && (password === "" || password === "x-oauth-basic"))
      return { placeholder: user, write: (value) => basicOf(`${value}:${password}`) };
    return undefined;
  }
  const [, scheme = "", credential = ""] = /^([A-Za-z][\w-]* +)?(\S+)$/.exec(header) ?? [];
  return WHOLE_PLACEHOLDER.test(credential)
    ? { placeholder: credential, write: (value) => `${scheme}${value}` }
    : undefined;
}

/** Whether `header`'s value holds a placeholder anywhere, also inside Basic's encoding. */
function holdsPlaceholder(header: string) {
  const basic = BASIC.exec(header)?.[1];
  return PLACEHOLDER.test(
    basic === undefined ? header : Buffer.from(basic, "base64").toString("utf8"),
  );
}

const refuse = (reason: string): RequestDecision => ({ action: "deny", reason });

/**
 * Decides a request that came through the proxy of the jobs with Secrets: each placeholder in its
 * headers gives way to its Secret's value where the Secret may go, in its own header, over HTTPS,
 * to one of its hosts. Anywhere else the request is refused and says why, as it could only fail
 * with a sign-in error that names no cause. Bodies and addresses are left as they are: a service may
 * show those to others, as it does an issue's text.
 */
export function substituteSecrets(grants: ReadonlyMap<string, Grant>): FilterRequestCallback {
  return async (request, info) => {
    const setHeaders: [string, string][] = [];
    for (const [name, header] of request.headers) {
      if (!holdsPlaceholder(header)) continue;
      const credential = credentialIn(header);
      const grant = credential && grants.get(credential.placeholder);
      if (!credential) {
        return refuse(
          `A Secret's placeholder is only part of the ${name} header. It must be the whole credential.`,
        );
      }
      if (!grant) return refuse("This Secret has been deleted, or is not this job's.");
      if (name !== grant.header) {
        return refuse(
          `The Secret ${grant.name} is sent in the ${grant.header} header, not ${name}.`,
        );
      }
      if (info?.scheme !== "https" || info.target === undefined) {
        return refuse(`The Secret ${grant.name} is sent only over HTTPS.`);
      }
      const host = hostOf(info.target);
      if (!grant.hosts.includes(host)) {
        return refuse(
          `The Secret ${grant.name} may be sent to ${grant.hosts.join(", ")}, not to ${host}.`,
        );
      }
      setHeaders.push([name, credential.write(grant.value)]);
    }
    return { action: "allow", setHeaders };
  };
}
