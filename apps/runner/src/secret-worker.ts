import { parentPort, workerData } from "node:worker_threads";

import { createBirpc } from "birpc";

import type { NetworkSettings } from "./network.ts";
import {
  initializeSandboxRuntime,
  type JobDirs,
  releaseWrap,
  resetSandboxRuntime,
  wrapDaemon,
} from "./sandbox.ts";
import { type Grant, substituteSecrets } from "./secret-substitution.ts";

// The worker thread that holds the second copy of sandbox-runtime, whose proxy the jobs with
// Secrets reach the network through (ADR 0060). `secrets.ts` starts it and calls it.

const grants = new Map<string, Grant>();

const functions = {
  /** Wraps a job's daemon in a sandbox that reaches the network through this copy's proxy. */
  wrap: (dirs: JobDirs, readable: readonly string[]) => wrapDaemon(dirs, readable),
  release: () => releaseWrap(),
  /** Gives `placeholder` what it stands for from now on, or nothing. */
  grant(placeholder: string, grant: Grant | undefined) {
    if (grant) grants.set(placeholder, grant);
    else grants.delete(placeholder);
  },
  reset: () => resetSandboxRuntime(),
};
export type SecretWorkerFunctions = typeof functions;

if (!parentPort) throw new Error("secret-worker.ts runs only as a worker thread");
const port = parentPort;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what `secrets.ts` starts it with
const { network } = workerData as { network: NetworkSettings };
await initializeSandboxRuntime(network, substituteSecrets(grants));
createBirpc<Record<string, never>, SecretWorkerFunctions>(functions, {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker port, not a window
  post: (message) => port.postMessage(message),
  on: (handler) => port.on("message", handler),
});
// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker port, not a window
port.postMessage("ready");
