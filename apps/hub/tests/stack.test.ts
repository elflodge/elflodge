/**
 * @module-tag container
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { createAuthClient } from "better-auth/client";
import { setCookieToHeader } from "better-auth/cookies";
import getPort from "get-port";
import { afterAll, describe, expect, inject, test } from "vite-plus/test";
import * as z from "zod/mini";

import { buildRepositoryImage } from "./docker-images.ts";

// `elflodge stack` as a user runs it: the hub, a Runner and Postgres from the images, here built
// from the repository and tagged as a release's, through Docker Compose, in a Compose project and a
// data folder of its own, apart from a contributor's own stack. It needs Docker and image builds,
// so it is tagged and the default run skips it (ADR 0003).

const run = promisify(execFile);
const CLI = path.join(import.meta.dirname, "../node_modules/.bin/elflodge");
const PROJECT = "elflodge-stack-test";
const PROJECT_LABEL = `label=com.docker.compose.project=${PROJECT}`;
const VERSION = "test";

const stateHome = await mkdtemp(path.join(tmpdir(), "elflodge-stack-"));
const stateFile = path.join(stateHome, "elflodge-nodejs/stack/state.json");
const composeFile = path.join(stateHome, "elflodge-nodejs/stack/compose.json");
/** The environment of every command here: the state in a folder of its own, the images built here. */
const { ELFLODGE_URL: _url, ELFLODGE_API_KEY: _key, ...inherited } = process.env;
const env: NodeJS.ProcessEnv = {
  ...inherited,
  XDG_DATA_HOME: stateHome,
  ELFLODGE_STACK_PROJECT: PROJECT,
  ELFLODGE_VERSION: VERSION,
  // The Runner offers a provider's models only with a key for it; the job's paused Batch keeps it
  // from running.
  RUNNER_MODEL_PROVIDERS: "openrouter",
  OPENROUTER_API_KEY: "not-a-key",
  // Nothing listens there, so no key reaches a provider.
  RUNNER_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
};

async function dockerIds(kind: "ps" | "volume", ...args: string[]) {
  const command = kind === "ps" ? ["ps", "--all"] : ["volume", "ls"];
  const { stdout } = await run("docker", [
    ...command,
    "--quiet",
    "--filter",
    PROJECT_LABEL,
    ...args,
  ]);
  return stdout.split("\n").filter((id) => id !== "");
}

/** Calls the CLI with no selected hub; stack commands use this machine and job commands find its saved hub. */
function elflodge(...args: string[]) {
  return run(CLI, args, { env, timeout: 120_000 });
}

// The data folder follows `XDG_DATA_HOME` on Linux only; elsewhere the test would use the user's own.
describe.skipIf(inject("hub") !== "node" || process.platform !== "linux")("elflodge stack", () => {
  afterAll(async () => {
    await elflodge("stack", "delete");
    await rm(stateHome, { recursive: true, force: true });
  });

  test("keeps a usable stack running after start exits, preserves jobs on stop, and removes data on delete", async () => {
    await Promise.all(
      (["hub", "runner"] as const).map(async (target) => {
        const built = await buildRepositoryImage(target);
        await run("docker", ["tag", built, `ghcr.io/elflodge/elflodge-${target}:${VERSION}`]);
      }),
    );
    const port = await getPort();
    const url = `http://localhost:${port}`;

    // An ambient provider key is not permission to forward it, even on the first start.
    await expect(elflodge("stack", "start", "--port", String(port))).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("login"),
    });
    // Nor is a forwarded key without its provider named, which may be there for something else.
    await expect(
      elflodge("stack", "start", "--port", String(port), "--env", "OPENROUTER_API_KEY"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("name openrouter in RUNNER_MODEL_PROVIDERS"),
    });
    expect(await dockerIds("ps")).toEqual([]);

    // Login works before a hub exists and leaves only the shared data volume behind.
    const login = elflodge("stack", "login", "--provider", "openrouter", "--with-api-key");
    login.child.stdin?.end("stored-provider-key\n");
    await login;
    expect(await dockerIds("ps")).toEqual([]);
    expect(await dockerIds("volume")).toHaveLength(1);

    await elflodge("stack", "delete");
    expect(await dockerIds("volume")).toEqual([]);
    await expect(stat(stateFile)).rejects.toMatchObject({ code: "ENOENT" });
    // A refused start leaves none of its flags behind: the start after the login needs no `ONCE`.
    await expect(
      run(CLI, ["stack", "start", "--env", "ONCE"], {
        env: { ...env, ONCE: "1" },
        timeout: 120_000,
      }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("login") });
    const loginAgain = elflodge("stack", "login", "--provider", "openrouter", "--with-api-key");
    loginAgain.child.stdin?.end("stored-provider-key\n");
    await loginAgain;

    const started = await elflodge("stack", "start", "--port", String(port));
    expect(started.stderr).toContain(`The hub is at ${url}`);
    expect((await fetch(`${url}/healthz`)).ok).toBe(true);
    expect(await dockerIds("ps", "--filter", "status=running")).toHaveLength(3);

    const password = (await elflodge("stack", "initial-password")).stdout.trim();
    expect(started.stderr).toContain(`dashboard at ${url}/dashboard/ as owner@example.com`);
    expect((started.stdout + started.stderr).includes(password)).toBe(false);
    const headers = new Headers({ origin: url });
    const auth = createAuthClient({ baseURL: url, fetchOptions: { headers, throw: true } });
    await auth.signIn.email(
      { email: "owner@example.com", password },
      { onSuccess: setCookieToHeader(headers) },
    );
    await auth.changePassword(
      { currentPassword: password, newPassword: crypto.randomUUID(), revokeOtherSessions: true },
      { headers },
    );

    const listed = await elflodge("runners", "list");
    expect(JSON.parse(listed.stdout)).toMatchObject([{ connected: true }]);

    // The first start made its model the default. Another needs the owner, whose password changed.
    const first = { provider: "openrouter", modelId: "openrouter/free" };
    const models = async () => {
      const { stdout } = await elflodge("models", "list");
      return z.parse(
        z.object({
          models: z.array(z.looseObject({ connected: z.boolean() })),
          defaultModel: z.unknown(),
        }),
        JSON.parse(stdout),
      );
    };
    expect(await models()).toMatchObject({
      models: expect.arrayContaining([expect.objectContaining({ ...first, connected: true })]),
      defaultModel: { ...first, thinkingLevel: "medium" },
    });
    const firstContainers = await dockerIds("ps", "--filter", "status=running");
    await expect(
      elflodge("stack", "start", "--provider", "openrouter", "--model", "openrouter/auto"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`${url}/dashboard/organization`),
    });
    expect((await models()).defaultModel).toMatchObject(first);
    // The default is no setting of the Runner's, whose jobs would stop with it.
    expect(await dockerIds("ps", "--filter", "status=running")).toEqual(firstContainers);

    // Jobs search the web only through providers named here, which reach the settings the
    // Runner's extensions read; by default only a ChatGPT subscription's jobs do, through it.
    const webSearch = async () => {
      const { stdout } = await run("docker", [
        "compose",
        "--project-name",
        PROJECT,
        "--file",
        composeFile,
        "exec",
        "-T",
        "runner",
        "cat",
        "/data/pi-agent/web-search.json",
      ]);
      const settings = z.parse(
        z.object({ tools: z.unknown(), webSearch: z.optional(z.unknown()) }),
        JSON.parse(stdout),
      );
      return { tools: settings.tools, webSearch: settings.webSearch };
    };
    const byDefault = {
      tools: { webSearch: { enabled: true }, sourceCheck: { enabled: true } },
      webSearch: { allowedProviders: ["openai"] },
    };
    expect(started.stderr).toContain("only for jobs on a model of openai-codex");
    expect(await webSearch()).toEqual(byDefault);
    const searching = await elflodge("stack", "start", "--search", "brave");
    expect(searching.stderr).toContain("Web search is on through brave.");
    expect(await webSearch()).toEqual({
      tools: { webSearch: { enabled: true }, sourceCheck: { enabled: true } },
      webSearch: { allowedProviders: ["brave"] },
    });
    await elflodge("stack", "start", "--reset-search");
    expect(await webSearch()).toEqual(byDefault);

    await elflodge("stack", "logout", "--provider", "openrouter");
    const forwarding = ["RUNNER_MODEL_PROVIDERS", "OPENROUTER_API_KEY", "RUNNER_MODEL_BASE_URL"];
    const start = ["stack", "start", ...forwarding.flatMap((name) => ["--env", name])];
    await elflodge(...start);
    const containers = await dockerIds("ps", "--filter", "status=running");
    // Neither replaces the Runner: one would leave its running jobs without their provider, and
    // the other has settings no Runner starts with.
    env.BRAVE_API_KEY = "not-a-key";
    await expect(
      elflodge("stack", "start", "--search", "brave", "--env", "BRAVE_API_KEY"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("no longer offer the models of openrouter"),
    });
    await expect(
      run(CLI, start, {
        env: { ...env, RUNNER_MODEL_PROVIDERS: "openrouter,groq" },
        timeout: 120_000,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("RUNNER_MODEL_BASE_URL is for one provider's models"),
    });
    expect(await dockerIds("ps", "--filter", "status=running")).toEqual(containers);
    // Forwarding saves only names; stopping and starting will use Docker's retained values.
    delete env.OPENROUTER_API_KEY;
    for (const file of [stateFile, composeFile]) {
      const content = await readFile(file, "utf8");
      expect(content).not.toContain("not-a-key");
      expect(content).not.toContain("stored-provider-key");
    }
    await expect(elflodge("stack", "start", "--env", "OPENROUTER_API_KEY")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("OPENROUTER_API_KEY"),
    });
    expect(await dockerIds("ps", "--filter", "status=running")).toEqual(containers);

    const { stdout: exports } = await elflodge("stack", "env");
    expect(exports).toContain(`export ELFLODGE_URL=${url}`);
    // While the hub cannot say what the running Runner offers, replacing it could fail its jobs.
    const [hub] = await dockerIds("ps", "--filter", "label=com.docker.compose.service=hub");
    await run("docker", ["stop", hub]);
    await expect(elflodge("stack", "start", "--clear-env")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("run elflodge stack stop first"),
    });
    await elflodge("stack", "start");
    expect(await dockerIds("ps", "--filter", "status=running")).toEqual(containers);
    expect((await elflodge("stack", "env")).stdout).toBe(exports);

    // A failed replacement must leave commands pointed at the hub that is still serving them.
    const replacementPort = await getPort();
    await expect(
      run(CLI, ["stack", "start", "--port", String(replacementPort)], {
        env: { ...env, ELFLODGE_VERSION: "test-missing-version" },
        timeout: 120_000,
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect((await fetch(`${url}/healthz`)).ok).toBe(true);
    expect((await elflodge("stack", "env")).stdout).toBe(exports);

    // Status stays on this machine and reports the running images, regardless of the selected hub or version.
    const status = await run(CLI, ["stack", "status"], {
      env: {
        ...env,
        ELFLODGE_VERSION: "not-running",
        ELFLODGE_URL: "http://127.0.0.1:1",
        ELFLODGE_API_KEY: "another-hub-key",
      },
    });
    expect(status.stderr).toContain(url);
    expect(status.stdout).toContain(`ghcr.io/elflodge/elflodge-hub:${VERSION}`);
    expect(status.stdout).toContain(`ghcr.io/elflodge/elflodge-runner:${VERSION}`);
    expect(status.stdout).toContain("healthy");
    expect(status.stdout).toContain("source: OPENROUTER_API_KEY");
    expect(status.stdout).not.toContain("not-a-key");
    const logs = await elflodge("stack", "logs");
    expect(logs.stdout).toContain("hub-1");
    expect(logs.stdout).toContain("database-1");

    // A paused Batch makes persistence independent of model access and job execution.
    const batch = await elflodge(
      "batches",
      "create",
      "--json",
      JSON.stringify({ agent: { outputContract: { schema: { type: "integer" } } } }),
    );
    const { id: batchId } = z.parse(z.object({ id: z.string() }), JSON.parse(batch.stdout));
    await elflodge("batches", "pause", "--id", batchId);
    const added = await elflodge(
      "batches",
      "add-jobs",
      "--json",
      JSON.stringify({
        id: batchId,
        jobs: [{ customId: "survives-stop", input: "Count to ten." }],
      }),
    );
    const { jobs } = z.parse(
      z.object({ jobs: z.tuple([z.object({ job: z.object({ id: z.string() }) })]) }),
      JSON.parse(added.stdout),
    );
    const id = jobs[0].job.id;

    await elflodge("stack", "stop");
    expect(await dockerIds("ps", "--filter", "status=running")).toEqual([]);
    expect(await dockerIds("volume")).toHaveLength(2);
    expect((await elflodge("stack", "env")).stdout).toBe(exports);
    expect((await elflodge("stack", "status")).stdout).toContain("Exited");

    await elflodge("stack", "start");
    expect(await dockerIds("ps", "--filter", "status=running")).toEqual(containers);
    expect((await elflodge("stack", "env")).stdout).toBe(exports);
    const job = await elflodge("jobs", "get", "--id", id);
    expect(job.stderr).toContain(`elflodge stack runs at ${url}`);
    expect(JSON.parse(job.stdout)).toMatchObject({
      id,
      customId: "survives-stop",
      status: "queued",
    });

    const [runnerBeforePortChange] = await dockerIds(
      "ps",
      "--filter",
      "label=com.docker.compose.service=runner",
    );
    await elflodge("stack", "start", "--port", String(replacementPort));
    const replacementUrl = `http://localhost:${replacementPort}`;
    expect((await fetch(`${replacementUrl}/healthz`)).ok).toBe(true);
    expect((await elflodge("stack", "env")).stdout).toBe(exports.replace(url, replacementUrl));
    expect(JSON.parse((await elflodge("jobs", "get", "--id", id)).stdout)).toMatchObject({
      id,
      status: "queued",
    });

    expect(await dockerIds("ps", "--filter", "label=com.docker.compose.service=runner")).toEqual([
      runnerBeforePortChange,
    ]);

    // A deliberate login survives replacement, letting the caller stop forwarding a key.
    const replacementLogin = elflodge(
      "stack",
      "login",
      "--provider",
      "openrouter",
      "--with-api-key",
    );
    replacementLogin.child.stdin?.end("replacement-provider-key\n");
    await replacementLogin;
    await elflodge("stack", "start", "--clear-env");
    expect(
      await dockerIds("ps", "--filter", "label=com.docker.compose.service=runner"),
    ).not.toEqual([runnerBeforePortChange]);
    expect(JSON.parse(await readFile(stateFile, "utf8"))).toMatchObject({ env: [] });
    expect((await fetch(`${replacementUrl}/healthz`)).ok).toBe(true);
    expect((await elflodge("stack", "status")).stdout).toContain("source: stored credential");

    const storedLoginContainers = await dockerIds("ps");
    const [storedLoginRunner] = await dockerIds(
      "ps",
      "--filter",
      "label=com.docker.compose.service=runner",
    );
    const { stdout: runningSince } = await run("docker", [
      "inspect",
      "--format",
      "{{.State.StartedAt}}",
      storedLoginRunner,
    ]);
    await elflodge("stack", "logout");
    // A start must not stop a running Runner's jobs just because the saved login is gone.
    await elflodge("stack", "start");
    expect(
      (await run("docker", ["inspect", "--format", "{{.State.StartedAt}}", storedLoginRunner]))
        .stdout,
    ).toBe(runningSince);
    expect(await dockerIds("ps", "--filter", "status=running")).toEqual(storedLoginContainers);

    await elflodge("stack", "stop");
    const repair = elflodge("stack", "login", "--with-api-key");
    repair.child.stdin?.end("repaired-provider-key\n");
    await repair;
    await elflodge("stack", "start");
    expect(await dockerIds("ps", "--filter", "status=running")).toEqual(storedLoginContainers);
    expect((await elflodge("stack", "status")).stdout).toContain("source: stored credential");

    // Cut off the hub before stopping the Runner. On restart it retries connecting without
    // becoming ready or exiting; --no-recreate keeps it disconnected.
    const [disconnectedRunner] = await dockerIds(
      "ps",
      "--filter",
      "label=com.docker.compose.service=runner",
    );
    await run("docker", ["network", "disconnect", `${PROJECT}_default`, disconnectedRunner]);
    await elflodge("stack", "stop");
    // Cancelling a readiness wait must finish cleanup before another command takes the lock.
    const interruptedRestart = elflodge("stack", "start");
    await expect
      .poll(
        async () =>
          (
            await run("docker", ["inspect", "--format", "{{.State.Status}}", disconnectedRunner])
          ).stdout.trim(),
        { timeout: 30_000 },
      )
      .toBe("running");
    await expect(elflodge("stack", "logout")).rejects.toMatchObject({
      stderr: expect.stringContaining("Another elflodge stack command"),
    });
    interruptedRestart.child.kill("SIGINT");
    await expect(interruptedRestart).rejects.toMatchObject({
      code: 130,
      stderr: expect.stringContaining("The Runner was stopped"),
    });
    expect(
      (
        await run("docker", ["inspect", "--format", "{{.State.Status}}", disconnectedRunner])
      ).stdout.trim(),
    ).toBe("exited");

    // A Runner that refuses to start must not be left in a restart loop.
    env.RUNNER_MAX_JOBS = "many";
    await expect(elflodge("stack", "start", "--env", "RUNNER_MAX_JOBS")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("The Runner was stopped"),
    });
    delete env.RUNNER_MAX_JOBS;
    expect(await dockerIds("ps", "--filter", "status=running")).toHaveLength(2);
    expect(JSON.parse((await elflodge("jobs", "get", "--id", id)).stdout)).toMatchObject({
      id,
      status: "queued",
    });
    expect((await elflodge("stack", "env")).stdout).toBe(exports.replace(url, replacementUrl));

    // The running Runner notices a logout and a login. Signed in to nothing, the stack still starts,
    // and says that the default model has no Runner.
    await elflodge("stack", "start", "--clear-env");
    const offered = async () => (await models()).models.filter(({ connected }) => connected);
    const soon = { timeout: 120_000, interval: 2_000 };
    await expect.poll(offered, soon).toContainEqual(expect.objectContaining(first));
    await elflodge("stack", "logout");
    await expect.poll(offered, soon).toEqual([]);
    expect((await elflodge("stack", "start")).stderr).toContain("no connected Runner offers");
    const lastLogin = elflodge("stack", "login", "--with-api-key");
    lastLogin.child.stdin?.end("repaired-provider-key\n");
    await lastLogin;
    await expect.poll(offered, soon).toContainEqual(expect.objectContaining(first));

    await elflodge("stack", "delete");
    expect(await dockerIds("ps")).toEqual([]);
    expect(await dockerIds("volume")).toEqual([]);
    await expect(stat(stateFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(elflodge("stack", "env")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("has not started a hub yet"),
    });
  });
});
