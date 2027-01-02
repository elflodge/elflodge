import type { FilterRequestCallback, RequestDecision } from "@anthropic-ai/sandbox-runtime";
import { format, parse } from "basic-auth";
import type { JobSecret } from "contract";

// What the proxy does with a placeholder in a job's request (ADR 0060). Kept apart from the worker
// that runs it, which loads only in a thread of its own.

/** What a job's placeholder stands for. */
export interface Grant extends Pick<JobSecret, "value" | "hosts" | "header"> {
  /** The variable the job finds it under, by which its agent knows it. */
  variable: string;
}

const PLACEHOLDERS = /elf_secret_[0-9a-f]{64}/g;

/** The placeholder for the keyed hash `digest`, in hex. */
export const placeholderOf = (digest: string) => `elf_secret_${digest}`;

const refuse = (reason: string): RequestDecision => ({ action: "deny", reason });

/**
 * Decides a request that came through the proxy of the jobs with Secrets: each placeholder in its
 * headers, also in the name or password of Basic sign-in's encoding, gives way to its Secret's value where the Secret may
 * go, in its own header, over HTTPS, to one of its hosts. Anywhere else the request is refused and
 * says why, as it could only fail with a sign-in error that names no cause. Bodies and addresses are
 * left as they are: a service may show those to others, as it does an issue's text.
 */
export function substituteSecrets(grants: ReadonlyMap<string, Grant>): FilterRequestCallback {
  const fill = (text: string) =>
    text.replace(PLACEHOLDERS, (each) => grants.get(each)?.value ?? each);
  return async (request, info) => {
    // Where the job's tunnel leads, whatever host the request then names.
    const host = new URL(request.url).hostname;
    const setHeaders: [string, string][] = [];
    for (const [name, header] of request.headers) {
      const basic = parse(header);
      const sent = basic ? `${basic.name}:${basic.pass}` : header;
      const placeholders = sent.match(PLACEHOLDERS);
      if (!placeholders) continue;
      for (const placeholder of placeholders) {
        const grant = grants.get(placeholder);
        if (!grant)
          return refuse("This Secret has been deleted or is being replaced, or is not this job's.");
        if (name !== grant.header) {
          return refuse(
            `The Secret in $${grant.variable} is sent in the ${grant.header} header, not ${name}.`,
          );
        }
        if (info?.scheme !== "https") {
          return refuse(`The Secret in $${grant.variable} is sent only over HTTPS.`);
        }
        if (!grant.hosts.includes(host)) {
          return refuse(
            `The Secret in $${grant.variable} may be sent to ${grant.hosts.join(", ")}, not to ${host}.`,
          );
        }
      }
      setHeaders.push([
        name,
        basic ? format({ name: fill(basic.name), pass: fill(basic.pass) }) : fill(header),
      ]);
    }
    return { action: "allow", setHeaders };
  };
}
