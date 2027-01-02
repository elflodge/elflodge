import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { createBirpc } from "birpc";
import type { JobSecret, Run } from "contract";
import { Data, Duration, Effect, RcRef, type Scope } from "effect";
import ensureError from "ensure-error";

import type { HubHttpClient } from "./agent.ts";
import { requestHub } from "./hub-requests.ts";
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

/** A job cannot have its Secrets: why, and whether trying again may help. */
export class SecretsUnavailable extends Data.TaggedError("SecretsUnavailable")<{
  reason: string;
  transient: boolean;
  cause?: unknown;
}> {}

/** The running thread's calls. Once it has ended, `release` and `grant` do nothing. */
interface SecretWorker {
  wrap: JobSandbox["wrap"];
  release(): void;
  grant(...args: Parameters<SecretWorkerFunctions["grant"]>): void;
}

const couldNotStart = (cause: unknown) =>
  new SecretsUnavailable({
    reason: `The proxy for the job's Secrets could not start: ${ensureError(cause).message}`,
    transient: false,
    cause,
  });

/**
 * The worker thread with `network`'s policy, once its proxy is up. `ended` is called when the thread
 * ends by itself.
 */
function startWorker(network: NetworkSettings, ended: () => void) {
  return Effect.gen(function* () {
    // sandbox-runtime names a socket in the temp directory for the process's ID alone, so two copies
    // in one process would answer each other's requests. A short path: a socket's has about 100
    // characters.
    const temp = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(path.join(tmpdir(), "elflodge-secrets-"))),
      (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true })),
    );
    const worker = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new Worker(WORKER, {
            workerData: { network },
            env: { ...process.env, TMPDIR: temp },
          }),
      ),
      (thread) => Effect.promise(() => thread.terminate()),
    );
    // An uncaught error ends the thread; without a listener it would end the Runner instead.
    worker.on("error", (error) => console.error("The proxy of jobs with Secrets failed:", error));
    yield* Effect.tryPromise({
      try: () =>
        new Promise<void>((resolve, reject) => {
          worker.once("message", () => resolve());
          worker.once("error", reject);
          worker.once("exit", (code) => reject(new Error(`The thread exited with code ${code}`)));
        }),
      catch: couldNotStart,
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
    const exited = () => {
      rpc.$close(new Error("The proxy of jobs with Secrets ended"));
      ended();
    };
    worker.once("exit", exited);
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        worker.off("exit", exited);
        if (!rpc.$closed) await rpc.reset();
      }),
    );
    return {
      wrap: (dirs, readable) => rpc.wrap(dirs, readable),
      release() {
        if (!rpc.$closed) void rpc.release();
      },
      grant(placeholder, grant) {
        if (!rpc.$closed) void rpc.grant(placeholder, grant);
      },
    } satisfies SecretWorker;
  }).pipe(
    Effect.catchDefect((defect) => Effect.fail(couldNotStart(defect))),
    // Once begun it finishes, also for a job cancelled meanwhile: stopped halfway, sandbox-runtime
    // would leave a helper process behind.
    Effect.uninterruptible,
  );
}

/** What a run with Secrets is opened with. */
export interface RunSecrets {
  /** The job's variables, each holding a Secret's placeholder. */
  variables: Record<string, string>;
  /** What the agent is told of them; the same for every job of its Batch. */
  note: string;
  sandbox: JobSandbox;
}

/** A run with Secrets while it is open. */
interface OpenRun {
  /** Its Secrets as the hub's last answer names them. */
  named: Run["secrets"];
  /** When each one the proxy has the value of was set, by variable. */
  readonly given: Map<string, string>;
  readonly worker: SecretWorker;
  readonly scope: Scope.Scope;
  reading: boolean;
  /** Lets go of the run, which the Runner then starts anew. */
  readonly drop: () => void;
}

/** What a Runner gives its jobs Secrets with. */
interface JobSecretsOptions {
  network: NetworkSettings;
  hubHttp: HubHttpClient;
  /** The Runner's own key, which makes placeholders nobody else can guess. */
  key: string;
  /** Why this Runner cannot give jobs Secrets, if it cannot. */
  unsupported?: string | undefined;
}

/** The Secrets of this Runner's jobs, from the hub to the proxy that uses them. */
export class JobSecrets {
  readonly #options: JobSecretsOptions;
  readonly #worker: RcRef.RcRef<SecretWorker, SecretsUnavailable>;
  readonly #open: Map<string, OpenRun>;

  private constructor(
    options: JobSecretsOptions,
    worker: RcRef.RcRef<SecretWorker, SecretsUnavailable>,
    open: Map<string, OpenRun>,
  ) {
    this.#options = options;
    this.#worker = worker;
    this.#open = open;
  }

  /** For as long as its scope, which also keeps the worker once a job has started it. */
  static make(options: JobSecretsOptions): Effect.Effect<JobSecrets, never, Scope.Scope> {
    return Effect.gen(function* () {
      const open = new Map<string, OpenRun>();
      const worker: RcRef.RcRef<SecretWorker, SecretsUnavailable> = yield* RcRef.make({
        acquire: startWorker(options.network, () => {
          // The runs that start anew get another.
          Effect.runFork(RcRef.invalidate(worker));
          for (const { drop } of open.values()) drop();
        }),
        idleTimeToLive: Duration.infinity,
      });
      return new JobSecrets(options, worker, open);
    });
  }

  /**
   * The placeholder a job finds in `variable`: the same whenever it runs on this Runner, as a
   * program may have saved it in the Workspace, such as in an `.npmrc`.
   */
  #placeholder(jobId: string, variable: string) {
    const hash = createHmac("sha256", this.#options.key).update(`${jobId}:${variable}`);
    return placeholderOf(hash.digest("hex"));
  }

  /**
   * Reads the values of `run`'s Secrets and lets the proxy use them until the scope closes; nothing
   * for a run with none. A deleted one has its variable too, which serves once it is set again.
   * `drop` is called if the proxy ends under the run.
   */
  open(
    run: Run,
    drop: () => void,
  ): Effect.Effect<RunSecrets | undefined, SecretsUnavailable, Scope.Scope> {
    if (run.secrets.length === 0) return Effect.succeed(undefined);
    // The hub sends such a Runner none, but it may hold one from before it was started anew with
    // other settings.
    if (this.#options.unsupported !== undefined) {
      return Effect.fail(
        new SecretsUnavailable({
          reason: `This Runner can no longer give the job its Secrets: ${this.#options.unsupported}`,
          transient: false,
        }),
      );
    }
    return Effect.gen({ self: this }, function* () {
      const worker = yield* RcRef.get(this.#worker);
      const scope = yield* Effect.scope;
      const open = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const opened = { named: run.secrets, given: new Map(), worker, scope, drop };
          const held: OpenRun = { ...opened, reading: false };
          this.#open.set(run.runId, held);
          return held;
        }),
        ({ given }) =>
          Effect.sync(() => {
            this.#open.delete(run.runId);
            for (const variable of given.keys()) {
              worker.grant(this.#placeholder(run.jobId, variable), undefined);
            }
          }),
      );
      const secrets = yield* this.#give(run.jobId, open);
      return {
        variables: Object.fromEntries(
          run.secrets.map(({ variable }) => [variable, this.#placeholder(run.jobId, variable)]),
        ),
        note: noteOn(run.secrets, secrets),
        sandbox: worker,
      };
    });
  }

  /**
   * Brings a held run's Secrets to what the hub's answer says. One deleted or set again is forgotten
   * at once, as it may no longer go where it did, and one set again is then read. A read that fails
   * is tried again at the next answer.
   */
  update(run: Run): void {
    const open = this.#open.get(run.runId);
    if (!open) return;
    open.named = run.secrets;
    const changed = run.secrets.filter(
      ({ variable, setAt }) => (open.given.get(variable) ?? null) !== setAt,
    );
    for (const { variable } of changed) {
      open.given.delete(variable);
      open.worker.grant(this.#placeholder(run.jobId, variable), undefined);
    }
    if (open.reading || changed.every(({ setAt }) => setAt === null)) return;
    const reading = this.#give(run.jobId, open).pipe(
      Effect.catchTag("SecretsUnavailable", ({ reason }) =>
        Effect.logWarning("A job's changed Secrets could not be read", reason),
      ),
    );
    Effect.runSync(Effect.forkIn(reading, open.scope));
  }

  /**
   * Reads the job's Secrets from the hub and gives the proxy the values of those there still are,
   * except for one set again since the read, which the hub's latest answer shows and which is then
   * read anew.
   */
  #give(jobId: string, open: OpenRun): Effect.Effect<readonly JobSecret[], SecretsUnavailable> {
    const { hubHttp } = this.#options;
    const { named } = open;
    // One read at a time, so that an older answer never comes after a newer one.
    open.reading = true;
    return requestHub((signal) => hubHttp.readJobSecrets({ id: jobId }, { signal }), {
      timeout: Duration.seconds(30),
      notFound: "the job is no longer placed on this Runner",
    }).pipe(
      Effect.mapError(
        (failed) =>
          new SecretsUnavailable({
            reason: `The job's Secrets could not be read: ${failed.reason}`,
            transient: failed.transient,
            cause: failed,
          }),
      ),
      Effect.tap((secrets) =>
        Effect.sync(() => {
          for (const { variable, name, setAt } of open.named) {
            const read = secrets.find((secret) => secret.name === name);
            const current = read && setAt && Date.parse(read.setAt) >= Date.parse(setAt);
            open.worker.grant(
              this.#placeholder(jobId, variable),
              current ? { ...read, variable } : undefined,
            );
            if (current) open.given.set(variable, read.setAt);
            else open.given.delete(variable);
          }
        }),
      ),
      Effect.flatMap((secrets) =>
        open.named !== named &&
        open.named.some(({ variable, setAt }) => setAt !== null && !open.given.has(variable))
          ? this.#give(jobId, open)
          : Effect.succeed(secrets),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          open.reading = false;
        }),
      ),
    );
  }
}

/** What the agent is told of its Secrets: how each is used, and never its placeholder. */
function noteOn(named: Run["secrets"], secrets: readonly JobSecret[]) {
  const each = named.map(({ variable, name }) => {
    const secret = secrets.find((read) => read.name === name);
    return secret
      ? `\`$${variable}\` for ${secret.hosts.join(" and ")}, in the \`${secret.header}\` header`
      : `\`$${variable}\`, which was deleted, so it serves nowhere until it is set again`;
  });
  return `You have credentials, each in an environment variable that holds a placeholder: ${each.join("; ")}. Use the variable as you would the credential itself, in a command or a tool's own settings. The real one takes its place on the way out, only over HTTPS, only to those hosts and only in that header. In another header, or sent to another host, the request is refused; in an address or a body the placeholder stays as it is.`;
}
