import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";

import type { JobSecret, Run } from "contract";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import type { HubHttpClient } from "../src/agent.ts";
import type { NetworkSettings } from "../src/network.ts";
import type { JobEnvironments } from "../src/sandbox.ts";
import { JobSecrets } from "../src/secrets.ts";
import { prepareTestEnvironments, run } from "./job-environments.ts";

// What a job can do with its Secrets (ADR 0060), through the sandbox and the proxy a Runner gives
// it, against an HTTPS service on the host that answers with the headers it was sent.

const onLinux = process.platform === "linux";
const VALUE = "the-real-value";
const SET_AT = "2027-01-01T00:00:00Z";

/** The header a service gets from Basic sign-in with `pair`, a name and a password. */
const basic = (pair: string) => ({
  authorization: `Basic ${Buffer.from(pair).toString("base64")}`,
});

describe.runIf(onLinux)("a job's Secrets", () => {
  let dir: string;
  let host: string;
  let otherPort: string;
  let environments: JobEnvironments;
  let secrets: JobSecrets;
  /** What the hub answers a read of any job's Secrets with. */
  let stored: JobSecret[];
  const closing: (() => unknown)[] = [];

  const serve = async () => {
    const server = createServer(
      {
        key: await readFile(path.join(dir, "key.pem")),
        cert: await readFile(path.join(dir, "cert.pem")),
      },
      ({ headers }, response) => response.end(JSON.stringify(headers)),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closing.push(() => server.close());
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    return address.port;
  };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(await realpath(tmpdir()), "secrets-"));
    const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
    const request = "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2";
    const names = ["-subj", "/CN=service", "-addext", "subjectAltName=IP:127.0.0.1"];
    execFileSync("openssl", [...request.split(" "), ...names, "-keyout", key, "-out", cert], {
      stdio: "ignore",
    });
    const [port, other] = [await serve(), await serve()];
    host = `127.0.0.1:${port}`;
    otherPort = `127.0.0.1:${other}`;
    // The proxy reads it for each connection: it is to trust the service's own certificate.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    const network: NetworkSettings = {
      mode: "open",
      exceptions: [port, other].map((each) => ({ range: "127.0.0.1/32", port: each })),
    };
    environments = await prepareTestEnvironments(network);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the one call the Secrets make
    const hubHttp = { readJobSecrets: async () => stored } as unknown as HubHttpClient;
    secrets = new JobSecrets(network, hubHttp, "the Runner's key");
  }, 60_000);

  afterAll(async () => {
    await Effect.runPromise(secrets.stop);
    for (const close of closing) close();
    await rm(dir, { recursive: true, force: true });
  });

  const secret = (given: Partial<JobSecret> = {}): JobSecret => ({
    name: "API_TOKEN",
    value: VALUE,
    hosts: [host],
    header: "authorization",
    setAt: SET_AT,
    ...given,
  });
  const runOf = (jobId: string): Run => ({
    jobId,
    runId: `run of ${jobId}`,
    intent: "run",
    position: 0,
    runTimeoutSeconds: 60,
    modelBudgetUsd: 1,
    secrets: stored.map(({ name, setAt }) => ({ name, setAt })),
  });

  /** Runs `use` with a job's shell, for a job with the `stored` Secrets. */
  async function withSecrets(
    jobId: string,
    use: (sh: (command: string) => Promise<string>, held: Run) => Promise<void>,
  ) {
    const held = runOf(jobId);
    const given = await Effect.runPromise(secrets.open(held));
    const dirs = { workspace: path.join(dir, jobId), temp: path.join(dir, `${jobId}-tmp`) };
    await mkdir(dirs.workspace);
    const job = environments.open(jobId, dirs, given);
    try {
      await use(
        async (command) =>
          // The service is on loopback, which jobs otherwise reach past the proxy.
          (await run(job, `export NO_PROXY= no_proxy=; ${command}`)).output.trim(),
        held,
      );
    } finally {
      await job.close();
      secrets.close(held);
    }
  }
  const send = (header: string, to = host) => `curl -sS -H "${header}" https://${to}/`;

  it("reach the service as its credential, while the job sees only a placeholder", async () => {
    stored = [secret(), secret({ name: "OTHER_KEY", value: "other-value", header: "x-api-key" })];
    await withSecrets("signs-in", async (sh) => {
      expect(await sh("env")).not.toContain(VALUE);
      expect(await sh("echo $API_TOKEN")).toMatch(/^elf_secret_[0-9a-f]{64}$/);
      const sent = async (command: string): Promise<Record<string, string>> =>
        JSON.parse(await sh(command));
      expect(await sent(send("Authorization: Bearer $API_TOKEN"))).toMatchObject({
        authorization: `Bearer ${VALUE}`,
      });
      expect(await sent(send("X-API-Key: $OTHER_KEY"))).toMatchObject({
        "x-api-key": "other-value",
      });
      expect(await sent(`curl -sS -u "x-access-token:$API_TOKEN" https://${host}/`)).toMatchObject(
        basic(`x-access-token:${VALUE}`),
      );
      expect(await sent(`curl -sS -u "$API_TOKEN:" https://${host}/`)).toMatchObject(
        basic(`${VALUE}:`),
      );
    });
  });

  it("go nowhere else: not to another port or in another header, which a service may repeat", async () => {
    stored = [secret()];
    await withSecrets("misplaces", async (sh) => {
      const refusals = {
        [send("Authorization: Bearer $API_TOKEN", otherPort)]: `not to ${otherPort}`,
        [send("X-Request-Id: $API_TOKEN")]: "in the authorization header",
        [send("Authorization: Bearer prefix-$API_TOKEN")]: "the whole credential",
        [`curl -sS -u "$API_TOKEN:password" https://${host}/`]: "the whole credential",
      };
      for (const [command, reason] of Object.entries(refusals)) {
        const answer = await sh(command);
        expect(answer).toContain(reason);
        expect(answer).not.toContain(VALUE);
      }
      // Neither a body nor an address is looked into.
      expect(await sh(`curl -sS -d "$API_TOKEN" "https://${host}/?key=$API_TOKEN"`)).toContain(
        "host",
      );
    });
  });

  it("are each job's own, and a job without any reaches the network as before", async () => {
    stored = [secret()];
    await withSecrets("first", async (first) => {
      stored = [secret({ value: "second-value" })];
      await withSecrets("second", async (second) => {
        const command = send("Authorization: Bearer $API_TOKEN");
        const [one, two] = await Promise.all([first(command), second(command)]);
        expect(one).toContain(`Bearer ${VALUE}`);
        expect(two).toContain("Bearer second-value");
      });
      const placeholder = await first("echo $API_TOKEN");
      stored = [];
      await withSecrets("plain", async (plain) => {
        // Its HTTPS is not opened, so it meets the service's own certificate.
        const command = `curl -sSk -H "Authorization: Bearer ${placeholder}" https://${host}/`;
        expect(await plain(command)).toContain(placeholder);
      });
    });
  });

  it("follow a change while the job runs, under the same placeholder", async () => {
    stored = [secret()];
    await withSecrets("rotates", async (sh, held) => {
      const command = send("Authorization: Bearer $API_TOKEN");
      expect(await sh(command)).toContain(VALUE);
      stored = [secret({ value: "rotated-value", setAt: "2027-01-02T00:00:00Z" })];
      secrets.update(runOf(held.jobId));
      await expect.poll(() => sh(command)).toContain("Bearer rotated-value");
      stored = [];
      secrets.update(runOf(held.jobId));
      await expect.poll(() => sh(command)).toContain("has been deleted");
    });
  });
});
