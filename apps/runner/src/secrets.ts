import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { createBirpc, type BirpcReturn } from "birpc";
import type { JobSecret, Run } from "contract";
import { Duration, Effect } from "effect";

import type { HubHttpClient } from "./agent.ts";
import { HubRequestFailed, requestHub } from "./hub-requests.ts";
import { type NetworkSettings, parentProxy } from "./network.ts";
import type { JobSandbox } from "./sandbox.ts";
import { placeholderOf } from "./secret-substitution.ts";
import type { SecretWorkerFunctions } from "./secret-worker.ts";

// The Secrets of this Runner's jobs (ADR 0060). A job finds a placeholder in the variable a Secret
// is named for, and the proxy the job reaches the network through puts the value in its place on the
// way out. sandbox-runtime opens HTTPS for every job its proxy serves or for none, and opened HTTPS
// carries no WebSocket or HTTP/2, so the jobs with Secrets get a copy of it of their own, in a
// worker thread started for the first of them.

const WORKER = fileURLToPath(
  new URL(`./secret-worker${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);

/** Why this Runner cannot give jobs Secrets, or `undefined` when it can. */
export function secretsUnsupportedBecause(
  network: NetworkSettings,
  sandboxed: boolean,
): string | undefined {
  if (!sandboxed) return "jobs run without a sandbox, whose proxy puts a Secret's value in";
  if (network.mode === "none") return "jobs have no network (RUNNER_NETWORK=none)";
  // sandbox-runtime opens the HTTPS it puts a value into, and dials on past the operator's proxy
  // (anthropics/sandbox-runtime#744).
  const parent = parentProxy();
  if (parent !== undefined && !parent.noProxy.all)
    return "the Runner is behind a proxy (HTTPS_PROXY or HTTP_PROXY)";
  // Not tried on macOS yet.
  if (process.platform !== "linux") return `it is not supported on ${process.platform} yet`;
  return undefined;
}

interface SecretWorker {
  readonly rpc: BirpcReturn<SecretWorkerFunctions, Record<string, never>>;
  stop(): Promise<void>;
}

/**
 * Starts the worker thread with `network`'s policy, and resolves once its proxy is up. `ended` is
 * called when the thread ends after that, by itself or stopped.
 */
async function startWorker(network: NetworkSettings, ended: () => void): Promise<SecretWorker> {
  // sandbox-runtime names a socket in the temp directory for the process's ID alone, so two copies
  // in one process would answer each other's requests. A short path: a socket's has about 100
  // characters.
  const temp = mkdtempSync(path.join(tmpdir(), "elflodge-secrets-"));
  const worker = new Worker(WORKER, {
    workerData: { network },
    env: { ...process.env, TMPDIR: temp },
  });
  // An uncaught error ends the thread; without a listener it would end the Runner instead.
  worker.on("error", (error) => console.error("The proxy of jobs with Secrets failed:", error));
  worker.once("exit", () => rmSync(temp, { recursive: true, force: true }));
  await new Promise<void>((resolve, reject) => {
    worker.once("message", () => resolve());
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`The thread exited with code ${code}`)));
  });
  // The Runner's jobs keep the process, not this.
  worker.unref();
  const rpc = createBirpc<SecretWorkerFunctions, Record<string, never>>(
    {},
    {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker, not a window
      post: (message) => worker.postMessage(message),
      on: (handler) => worker.on("message", handler),
      // Sent in order and not answered.
      eventNames: ["release", "grant"],
    },
  );
  worker.once("exit", () => {
    rpc.$close(new Error("The proxy of jobs with Secrets ended"));
    ended();
  });
  return {
    rpc,
    async stop() {
      await rpc.reset();
      await worker.terminate();
    },
  };
}

/** What a run with Secrets is opened with. */
export interface RunSecrets {
  /** The job's variables, each holding a Secret's placeholder. */
  variables: Record<string, string>;
  /** What the agent is told of them; the same for every job of its Batch. */
  note: string;
  sandbox: JobSandbox;
}

/** The Secrets of this Runner's jobs, from the hub to the proxy that uses them. */
export class JobSecrets {
  readonly #network: NetworkSettings;
  readonly #hubHttp: HubHttpClient;
  /** The Runner's own key, which makes placeholders nobody else can guess. */
  readonly #key: string;
  #worker: Promise<SecretWorker> | undefined;
  /**
   * Each open run's Secrets: as the hub's last answer `named` them, and when each one the proxy has
   * the value of was set. `drop` lets go of the run, which the Runner then starts anew.
   */
  readonly #open = new Map<
    string,
    { named: Run["secrets"]; given: Map<string, string>; drop: () => void }
  >();
  readonly #reading = new Set<string>();
  /** Why this Runner cannot give jobs Secrets, if it cannot. */
  readonly #unsupported: string | undefined;

  constructor(network: NetworkSettings, hubHttp: HubHttpClient, key: string, unsupported?: string) {
    this.#unsupported = unsupported;
    this.#network = network;
    this.#hubHttp = hubHttp;
    this.#key = key;
  }

  /**
   * The placeholder a job finds under `name`: the same whenever it runs on this Runner, as a
   * program may have saved it in the Workspace, such as in an `.npmrc`.
   */
  #placeholder(jobId: string, name: string) {
    return placeholderOf(createHmac("sha256", this.#key).update(`${jobId}:${name}`).digest("hex"));
  }

  /**
   * Reads the values of `run`'s Secrets and opens the way for them; nothing for a run with none. A
   * deleted one has its variable too, which serves once it is set again. `drop` is called if the proxy
   * ends under the run.
   */
  open(run: Run, drop: () => void): Effect.Effect<RunSecrets | undefined, HubRequestFailed> {
    if (run.secrets.length === 0) return Effect.succeed(undefined);
    // The hub sends such a Runner none, but it may hold one from before it was started anew with
    // other settings.
    if (this.#unsupported !== undefined) {
      return Effect.fail(
        new HubRequestFailed({
          reason: `This Runner can no longer give the job its Secrets: ${this.#unsupported}`,
          transient: false,
        }),
      );
    }
    this.#open.set(run.runId, { named: run.secrets, given: new Map(), drop });
    return this.#give(run).pipe(
      Effect.map((secrets) => ({
        variables: Object.fromEntries(
          run.secrets.map(({ name }) => [name, this.#placeholder(run.jobId, name)]),
        ),
        note: noteOn(run.secrets, secrets),
        sandbox: {
          wrap: async (dirs, readable) => (await this.#started()).rpc.wrap(dirs, readable),
          release: () => void this.#worker?.then(({ rpc }) => rpc.release()),
        },
      })),
    );
  }

  /**
   * Brings a held run's Secrets to what the hub's answer says: one deleted is forgotten at once, and
   * one set again is read again. A read that fails is tried again at the next answer, and the value
   * before it serves until then.
   */
  update(run: Run): void {
    const open = this.#open.get(run.runId);
    if (!open) return;
    open.named = run.secrets;
    for (const { name, setAt } of run.secrets) {
      if (setAt === null && open.given.delete(name)) this.#forget(run.jobId, name);
    }
    const changed = run.secrets.some(
      ({ name, setAt }) => setAt !== null && open.given.get(name) !== setAt,
    );
    if (!changed || this.#reading.has(run.runId)) return;
    this.#reading.add(run.runId);
    Effect.runFork(
      this.#give(run).pipe(
        Effect.catchTag("HubRequestFailed", ({ reason }) =>
          Effect.logWarning("A job's changed Secrets could not be read", reason),
        ),
        Effect.ensuring(Effect.sync(() => this.#reading.delete(run.runId))),
      ),
    );
  }

  /** Forgets the Secrets of a run that has closed. */
  close(run: { jobId: string; runId: string }): void {
    for (const name of this.#open.get(run.runId)?.given.keys() ?? []) this.#forget(run.jobId, name);
    this.#open.delete(run.runId);
  }

  /** Stops the worker, once the jobs have closed. */
  readonly stop = Effect.promise(async () => {
    const worker = this.#worker;
    this.#worker = undefined;
    await (await worker)?.stop();
  });

  #started() {
    // After either, the next job with Secrets starts another.
    this.#worker ??= startWorker(this.#network, () => {
      this.#worker = undefined;
      for (const { drop } of this.#open.values()) drop();
    }).catch((error: unknown) => {
      this.#worker = undefined;
      throw error;
    });
    return this.#worker;
  }

  #forget(jobId: string, name: string) {
    void this.#worker?.then(({ rpc }) => rpc.grant(this.#placeholder(jobId, name), undefined));
  }

  /**
   * Reads the run's Secrets from the hub and gives the proxy their values, in place of those it had.
   * A run that closed during the read is given nothing, and none a Secret deleted during it.
   */
  #give({ jobId, runId }: Run): Effect.Effect<readonly JobSecret[], HubRequestFailed> {
    return requestHub((signal) => this.#hubHttp.readJobSecrets({ id: jobId }, { signal }), {
      timeout: Duration.seconds(30),
      notFound: "the job is no longer placed on this Runner",
    }).pipe(
      Effect.tap((secrets) =>
        Effect.promise(async () => {
          if (!this.#open.has(runId)) return;
          const { rpc } = await this.#started();
          // From here on nothing waits, so no close or update comes between.
          const open = this.#open.get(runId);
          if (!open) return;
          open.given.clear();
          for (const { name, setAt } of open.named) {
            const secret = setAt === null ? undefined : secrets.find((read) => read.name === name);
            void rpc.grant(this.#placeholder(jobId, name), secret);
            if (secret) open.given.set(name, secret.setAt);
          }
        }),
      ),
    );
  }
}

/** What the agent is told of its Secrets: how each is used, and never its placeholder. */
function noteOn(named: Run["secrets"], secrets: readonly JobSecret[]) {
  const each = named.map(({ name }) => {
    const secret = secrets.find((read) => read.name === name);
    return secret
      ? `\`$${name}\` for ${secret.hosts.join(" and ")}, in the \`${secret.header}\` header`
      : `\`$${name}\`, which is deleted and serves nowhere`;
  });
  return `You have credentials, each in an environment variable that holds a placeholder: ${each.join("; ")}. Use the variable as you would the credential itself, in a command or a tool's own settings. The real one takes its place on the way out, only over HTTPS, only to those hosts and only in that header. In another header, or sent to another host, the request is refused; in an address or a body the placeholder stays as it is.`;
}
