import type {
  FilterRequestCallback,
  RequestDecision,
  RequestInfo,
} from "@anthropic-ai/sandbox-runtime";
import type { JobSecret } from "contract";

// What the proxy does with a placeholder in a job's request (ADR 0060). Kept apart from the worker
// that runs it, which starts a proxy as it loads.

/** What a job's placeholder stands for. */
export interface Grant extends Pick<JobSecret, "value" | "hosts" | "header"> {
  /** The variable the job finds it under, by which its agent knows it. */
  variable: string;
}

const PLACEHOLDERS = /elf_secret_[0-9a-f]{64}/g;
const BASIC = /^Basic +([A-Za-z0-9+/]+={0,2})$/i;

/** The placeholder for the keyed hash `digest`, in hex. */
export const placeholderOf = (digest: string) => `elf_secret_${digest}`;

/** `target` as a Secret's hosts are written: with its port only when that is not HTTPS's own. */
function hostOf({ host, port }: NonNullable<RequestInfo["target"]>) {
  const name = host.includes(":") ? `[${host}]` : host;
  return port === 443 ? name : `${name}:${port}`;
}

const refuse = (reason: string): RequestDecision => ({ action: "deny", reason });

/**
 * Decides a request that came through the proxy of the jobs with Secrets: each placeholder in its
 * headers, also inside Basic sign-in's encoding, gives way to its Secret's value where the Secret may
 * go, in its own header, over HTTPS, to one of its hosts. Anywhere else the request is refused and
 * says why, as it could only fail with a sign-in error that names no cause. Bodies and addresses are
 * left as they are: a service may show those to others, as it does an issue's text.
 */
export function substituteSecrets(grants: ReadonlyMap<string, Grant>): FilterRequestCallback {
  return async (request, info) => {
    const setHeaders: [string, string][] = [];
    for (const [name, header] of request.headers) {
      const basic = BASIC.exec(header)?.[1];
      const sent = basic === undefined ? header : Buffer.from(basic, "base64").toString("latin1");
      for (const [placeholder] of sent.matchAll(PLACEHOLDERS)) {
        const grant = grants.get(placeholder);
        if (!grant)
          return refuse("This Secret has been deleted or is being replaced, or is not this job's.");
        if (name !== grant.header) {
          return refuse(
            `The Secret in $${grant.variable} is sent in the ${grant.header} header, not ${name}.`,
          );
        }
        if (info?.scheme !== "https" || info.target === undefined) {
          return refuse(`The Secret in $${grant.variable} is sent only over HTTPS.`);
        }
        const host = hostOf(info.target);
        if (!grant.hosts.includes(host)) {
          return refuse(
            `The Secret in $${grant.variable} may be sent to ${grant.hosts.join(", ")}, not to ${host}.`,
          );
        }
      }
      const value = sent.replace(PLACEHOLDERS, (each) => grants.get(each)?.value ?? each);
      if (value === sent) continue;
      // sandbox-runtime sends `x-api-key` and `x_api_key` as one header, with both values.
      const merged = setHeaders.find(
        ([set]) => set.replaceAll("_", "-") === name.replaceAll("_", "-"),
      );
      if (merged) return refuse(`Secrets cannot be sent in both ${merged[0]} and ${name}.`);
      setHeaders.push([
        name,
        basic === undefined ? value : `Basic ${Buffer.from(value, "latin1").toString("base64")}`,
      ]);
    }
    return { action: "allow", setHeaders };
  };
}
