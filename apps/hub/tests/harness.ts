import { spawn, type ChildProcess } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";

import { createORPCClient } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";
import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import {
  apiContract,
  type AvailableModels,
  createJsonRpcClient,
  createProblemDetailsLink,
  hubNotifications,
  JOB_STARTED,
  type JobReport,
  type JobUsage,
  KEY_PERMISSIONS,
  type RunRef,
  RUNNER_CONNECT_PATH,
  RUNNER_PROTOCOL_VERSION,
  registeredRunnerSchema,
  runnerHttpContract,
  runnerRequests,
} from "contract";
import { ConfigProvider, Effect } from "effect";
import getPort from "get-port";
import { sql } from "kysely";
import { startRunner, type Runner as RunnerProcess, type StartRunnerOptions } from "runner";
import { expect, inject, vi } from "vite-plus/test";
import { createTestHarness } from "wrangler";
import WebSocket from "ws";
import * as z from "zod/mini";

import { offlineAuthOptions } from "../src/auth/options.ts";
import { Db, DB_SCHEMA, openDatabase } from "../src/db/database.ts";
import { JobId, RunnerId } from "../src/db/types.ts";
import { FileStore } from "../src/file-store.ts";
import { fileStoreLayer } from "../src/node/layers.ts";
import { GONE_AFTER_MS } from "../src/runners.ts";
import { hubSettings, jobDataRetentionLayer, readConfig } from "../src/settings.ts";
import { setUpOrganization } from "../src/setup.ts";
import { sweep } from "../src/sweep.ts";
import { SCRIPTED_MODEL, SCRIPTED_MODELS, scriptedModel } from "./scripted-model.ts";

/** Match the fields a caller reads from the body of an oRPC error response. */
export function problemResponse(body: object) {
  return { response: { body } };
}

/**
 * A Runner's side of the protocol over `socket`, a socket the test opens itself, sending each
 * message as `rewrite` changes it.
 */
export function protocolClient(socket: WebSocket, rewrite = (message: string) => message) {
  const client = createJsonRpcClient(
    runnerRequests,
    hubNotifications,
    { syncNow() {} },
    (message) => socket.send(rewrite(message)),
  );
  socket.addEventListener("message", (event) => {
    // `ws` types a message as text or binary; the protocol is text (ADR 0026).
    if (typeof event.data === "string") client.receive(event.data);
  });
  return client;
}

/** A Runner's first report of a job it has started. */
export function startedJobReport({ jobId, runId }: RunRef): JobReport {
  return {
    jobId,
    runId,
    intent: "run",
    position: 0,
    events: [
      {
        id: 1,
        type: "entry",
        record: {
          kind: JOB_STARTED,
          data: { timestamp: Date.now(), runId, runnerVersion: "0.0.0" },
        },
      },
    ],
  };
}

/**
 * Sets the jobs' placement and existing report times to three minutes before now. When given a
 * Runner ID, also sets its last contact to that time. Returns when the jobs' status became unknown.
 */
export async function backdateJobContact(jobIds: string[], runnerId?: string) {
  await using database = openDatabase(inject("databaseUrl"));
  const db = database.withSchema(DB_SCHEMA);
  const back = new Date(Date.now() - 3 * 60_000);
  const ids = jobIds.map(JobId);
  if (ids.length > 0) {
    await db.updateTable("job").set({ placedAt: back }).where("id", "in", ids).execute();
    await db
      .updateTable("jobProgress")
      .set({ lastReportedAt: back })
      .where("jobId", "in", ids)
      // Before the first report, placement alone determines when the job was last heard from.
      .where("lastReportedAt", "is not", null)
      .execute();
  }
  if (runnerId !== undefined) {
    await db
      .updateTable("runner")
      .set({ lastSeenAt: back })
      .where("id", "=", RunnerId(runnerId))
      .execute();
  }
  return new Date(back.getTime() + GONE_AFTER_MS);
}

/** The hub's API as a caller sees it through the contract's link. */
export type ApiClient = ContractRouterClient<typeof apiContract>;

/** The Runner's HTTP calls, as a Runner makes them. */
export type HubHttpClient = ContractRouterClient<typeof runnerHttpContract>;

/** Which hub the suite runs against: the Worker in workerd, or the Node process its image runs. */
export type HubTarget = "workers" | "node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    hub: HubTarget;
  }
}

/**
 * The origin the hub is told it serves. Better Auth signs members in only from its own origin once a
 * request carries browser fetch metadata, which Node's `fetch` sends; sign-in sends it as `Origin`,
 * as the dashboard on the hub's origin does. A `.localhost` name, which browsers trust as they trust
 * an HTTPS hub, so a browser test sends the fetch metadata it would send to a deployed hub.
 */
const HUB_ORIGIN = "http://hub.localhost";

/** The owner the hub is set up with. */
export const OWNER = { email: "owner@example.com", password: "correct horse battery staple" };

/** Settings every test hub gets, beside each test file's own. */
const HUB_SETTINGS = {
  BETTER_AUTH_SECRET: "a-secret-only-for-tests-0123456789abcdef",
  HUB_URL: HUB_ORIGIN,
  // Every test request comes from the same address, so Better Auth's limits would trip.
  AUTH_RATE_LIMIT: "false",
  // A running job's events and activity reach the hub within this, so tests waiting for them do
  // not wait out the default's 3 s.
  REPORT_INTERVAL_MS: "100",
};

/** What an agent's creation takes, as a caller writes it. */
type AgentInput = Parameters<ApiClient["batches"]["create"]>[0]["agent"];
/** What a job's add takes, as a caller writes it. */
export type JobInput = Parameters<ApiClient["batches"]["addJobs"]>[0]["jobs"][number];

/** An Input file as the tests give it: its path and its bytes, or text as UTF-8. */
export interface FileContent {
  path: string;
  content: string | Uint8Array;
}

/** One job as the tests submit it: its agent's fields and its own, its custom ID optional. */
export type OneJob = Omit<AgentInput, "model" | "thinkingLevel"> &
  Omit<JobInput, "customId" | "files"> & {
    customId?: string;
    /** The job's Input files, uploaded before it is added. */
    files?: FileContent[];
  };

/** The SHA-256 digest that names a blob of these bytes, with text encoded as UTF-8. */
export function digestOf(content: string | Uint8Array) {
  return `sha256:${hash("sha256", content)}`;
}

/** The digest and byte length of a blob, with text encoded as UTF-8. */
export function blobRef(content: string | Uint8Array) {
  return { digest: digestOf(content), sizeBytes: Buffer.byteLength(content) };
}

/** Uploads `content`, text as UTF-8, and answers its digest and size, as a job names it. */
export async function uploadContent(client: ApiClient, content: string | Uint8Array) {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const { digest, sizeBytes } = blobRef(bytes);
  return await client.blobs.upload({
    params: { digest },
    headers: { "content-length": sizeBytes },
    body: new Blob([bytes]).stream(),
  });
}

/**
 * Uploads each of `files`, one at a time, as a client with few connections would, and answers them
 * as a job names them.
 */
async function uploaded(client: ApiClient, files: readonly FileContent[]) {
  const named = [];
  for (const { path: filePath, content } of files) {
    named.push({ path: filePath, ...(await uploadContent(client, content)) });
  }
  return named;
}

/**
 * Submits `job` as the only job of a new Batch, after uploading its files. The Batch is created
 * empty, with the job's agent and no failure breaker, and the job is then added, since tests exercise
 * the add. Returns the job's IDs from the add's answer, with the Batch's ID.
 */
export async function submitJob(client: ApiClient, job: OneJob) {
  const { instructions, outputContract, runTimeoutSeconds, modelBudgetUsd, files, ...rest } = job;
  const own = { ...rest, files: await uploaded(client, files ?? []) };
  const agent = {
    outputContract,
    ...(instructions === undefined ? {} : { instructions }),
    ...(runTimeoutSeconds === undefined ? {} : { runTimeoutSeconds }),
    ...(modelBudgetUsd === undefined ? {} : { modelBudgetUsd }),
  };
  const batch = await client.batches.create({ agent, breaker: false });
  const { jobs } = await client.batches.addJobs({
    id: batch.id,
    jobs: [{ ...own, customId: own.customId ?? crypto.randomUUID() }],
  });
  const [added] = jobs;
  if (!added) throw new Error("The add answered without the job");
  return { ...added.job, batchId: batch.id };
}

/** Waits until the job `id` has `status`. */
export async function untilStatus(client: ApiClient, id: string, status: string, timeout = 10_000) {
  await expect.poll(async () => (await client.jobs.get({ id })).status, { timeout }).toBe(status);
}

/** Which of `contents` the hub stores, by digest; no API shows blobs. */
export async function storedOf(contents: readonly string[]) {
  const digests = contents.map(digestOf);
  await using db = openDatabase(inject("databaseUrl"));
  const { rows } = await sql<{ digest: string }>`
    select 'sha256:' || encode(sha256, 'hex') as digest from ${sql.table(`${DB_SCHEMA}.blob`)}
  `.execute(db);
  return contents.filter((_, index) => rows.some((row) => row.digest === digests[index]));
}

/** Runs the hub's hourly sweep now, on the test run's database. */
export async function runSweep(hubVars: Record<string, string> = {}) {
  await using db = openDatabase(inject("databaseUrl"));
  await withFiles(
    Effect.gen(function* () {
      return yield* Effect.provideService(sweep, Db, yield* Db.make(db));
    }).pipe(Effect.provide(jobDataRetentionLayer(testHubSettings(hubVars)))),
  );
}

/** The test hub's settings, with `hubVars`. */
function testHubSettings(hubVars: Record<string, string> = {}) {
  const env = { ...HUB_SETTINGS, ...inject("fileStores")[inject("hub")], ...hubVars };
  return readConfig(hubSettings, ConfigProvider.fromEnv({ env }));
}

/** Runs `effect` on the store the test hub keeps files in. */
export function withFiles<A, E>(effect: Effect.Effect<A, E, FileStore>) {
  return Effect.runPromise(Effect.provide(effect, fileStoreLayer(testHubSettings().fileStore)));
}

/** Whether the hub's file store has a file under `key`. */
export function isStored(key: string) {
  return withFiles(
    FileStore.use((files) => files.get(key)).pipe(
      Effect.flatMap((body) => Effect.promise(() => body.cancel())),
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    ),
  );
}

/** The key in the file store of the content the hub stores as `digest`. */
export async function fileKeyOf(digest: string) {
  await using db = openDatabase(inject("databaseUrl"));
  const { rows } = await sql<{ id: string }>`
    select id from ${sql.table(`${DB_SCHEMA}.upload`)}
    where sha256 = decode(${digest.slice("sha256:".length)}, 'hex')
  `.execute(db);
  const [row] = rows;
  if (!row) throw new Error(`The hub stores no ${digest}`);
  return `blobs/${row.id}`;
}

/** Deletes all rows from the hub's tables, keeping the schema and the record of applied migrations. */
export async function clearDatabase(connectionString: string) {
  await using db = openDatabase(connectionString);
  const tables = (await db.introspection.getTables()).filter((table) => table.schema === DB_SCHEMA);
  if (tables.length === 0) return;
  await sql`truncate ${sql.join(tables.map((table) => sql.table(`${table.schema}.${table.name}`)))}`.execute(
    db,
  );
}

/** A running hub, as the suite reaches it: over HTTP at `url`. */
interface RunningHub {
  url: URL;
  stop(): Promise<void>;
}

/** Starts the hub Worker from its Wrangler config in workerd, with Wrangler's test harness. */
async function startWorkersHub(databaseUrl: string, settings: Record<string, string>) {
  const server = createTestHarness({
    workers: [{ configPath: "./wrangler.jsonc", vars: settings }],
  });
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = databaseUrl;
  const { url } = await server.listen();
  return { url: new URL(url), stop: () => server.close() } satisfies RunningHub;
}

/**
 * Starts the hub as a Node process, as its Docker image runs it, on a free port. It migrates the
 * database and sets up the Organization and its owner as it starts, then answers requests.
 */
async function startNodeHub(databaseUrl: string, settings: Record<string, string>) {
  const port = await getPort();
  const hub: ChildProcess = spawn(process.execPath, ["src/main.ts"], {
    env: {
      ...process.env,
      ...settings,
      DATABASE_URL: databaseUrl,
      PORT: String(port),
      // Loopback only, so that the test hub is not reachable from other machines.
      HOST: "127.0.0.1",
      ADMIN_EMAIL: OWNER.email,
      ADMIN_PASSWORD: OWNER.password,
    },
    stdio: "inherit",
  });
  const exited = once(hub, "exit");
  const url = new URL(`http://127.0.0.1:${port}`);
  // The hub answers once it has migrated and set up; until then, connecting fails.
  await vi.waitFor(
    async () => {
      if (hub.exitCode !== null) throw new Error(`The Node hub exited with ${hub.exitCode}`);
      await fetch(url);
    },
    { timeout: 30_000, interval: 100 },
  );
  return {
    url,
    async stop() {
      if (hub.exitCode !== null) return;
      hub.kill("SIGTERM");
      await exited;
    },
  } satisfies RunningHub;
}

/**
 * Starts the hub this test project runs against, against the test run's Postgres and set up with
 * `OWNER`, and lets tests start a Runner beside it as a Node Runner on a host would run: registering
 * with a registration key, then dialling the hub's URL over a real WebSocket with its own key.
 */
export function startSystem(
  options: { hubVars?: Record<string, string>; heartbeatIntervalMs?: number } = {},
) {
  let running: RunningHub;
  let url: URL;
  let owner: ApiClient;
  let ownerCookie: string;
  let runner: RunnerProcess | undefined;
  let runnerDataDir: string | undefined;
  const scripted = scriptedModel();

  /** Sends a request to the hub over HTTP, for a path on it. */
  function hubFetch(pathname: string, init?: RequestInit): Promise<Response> {
    return fetch(new URL(pathname, url), init);
  }

  /** Creates an API key and a client sending it. The default key has every job permission. */
  async function createApiKey({
    name = "jobs",
    permissions = { job: [...KEY_PERMISSIONS.job] },
  }: { name?: string; permissions?: Record<string, string[]> } = {}) {
    const { id, key } = await owner.apiKeys.create({ name, permissions });
    return { id, key, client: client({ "x-api-key": key }) };
  }

  /** A client of the hub's API sending `headers`, such as a member's session or an API key. */
  function client(headers: Record<string, string> = {}): ApiClient {
    return createORPCClient(createProblemDetailsLink(apiContract, { origin: url.origin, headers }));
  }

  /** A client of the Runner's HTTP calls sending `headers`, such as a Runner's key. */
  function runnerClient(headers: Record<string, string> = {}): HubHttpClient {
    return createORPCClient(
      createProblemDetailsLink(runnerHttpContract, { origin: url.origin, headers }),
    );
  }

  /**
   * Registers a Runner and opens its socket to the hub directly with its own key, without a Runner's
   * reconnects and heartbeats.
   */
  async function connectRunner() {
    const registration = runnerClient({ "x-api-key": await createRegistrationKey() });
    const { id: runnerId, key } = await registration.register({ name: "test runner" });
    const socket = await openSocket(key);
    if (socket instanceof Response) throw new Error(`Hub refused the WebSocket: ${socket.status}`);
    return { runnerId, key, socket };
  }

  /**
   * Connects a Runner that offers `availableModels` and takes no job, so jobs on them wait for
   * nothing but a free slot.
   */
  async function offerModels(availableModels: AvailableModels = SCRIPTED_MODELS) {
    const { runnerId, socket } = await connectRunner();
    const offer = async (offered: AvailableModels) => {
      const load = { held: [], free: 0, availableModels: offered };
      await protocolClient(socket).request("sync", load, 10_000);
    };
    await offer(availableModels);
    return { runnerId, offer, close: () => socket.close(1000) };
  }

  /** Signs in with `credentials`, returning the session cookie a member's requests carry. */
  async function signIn(credentials: { email: string; password: string }): Promise<string> {
    const response = await hubFetch("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: HUB_ORIGIN },
      body: JSON.stringify(credentials),
    });
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie");
    if (!cookie) throw new Error("Signing in set no session cookie");
    return cookie.split(";")[0] ?? "";
  }

  /** Better Auth's client of the hub's organization routes with the given session. */
  function authClient(cookie: string) {
    return createAuthClient({
      baseURL: url.origin,
      plugins: [organizationClient()],
      fetchOptions: { headers: { cookie, origin: HUB_ORIGIN }, throw: true },
    });
  }

  /**
   * Makes the session `cookie` carries due for renewal, so the next session read that may renew
   * does. The hub keeps Better Auth's defaults, a 7-day expiry renewed after a day, so an expiry 5
   * days away dates the last renewal 2 days back. The hub has no call that ages a session.
   */
  async function makeSessionDueForRenewal(cookie: string) {
    const current = await authClient(cookie).getSession();
    if (!current) throw new Error("The cookie carries no session");
    await using db = openDatabase(inject("databaseUrl"));
    await db
      .withSchema(DB_SCHEMA)
      .updateTable("session")
      .set({ expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000) })
      .where("token", "=", current.session.token)
      .execute();
  }

  /**
   * Creates the account for `email`, adds it to the Organization with the plain `member` role, and
   * returns its signed-in client, session cookie and user ID.
   */
  async function addMember({
    email,
    name,
    password = "a member's own long password",
  }: {
    email: string;
    password?: string;
    name: string;
  }): Promise<{ client: ApiClient; cookie: string; userId: string }> {
    const [organization] = await authClient(ownerCookie).organization.list();
    if (!organization) throw new Error("The hub has no Organization");
    // Create the test member directly as setup creates the owner.
    await using db = openDatabase(inject("databaseUrl"));
    const auth = betterAuth(offlineAuthOptions(db));
    const { user } = await auth.api.signUpEmail({ body: { email, name, password } });
    await auth.api.addMember({
      body: { userId: user.id, organizationId: organization.id, role: "member" },
    });
    const cookie = await signIn({ email, password });
    return {
      client: client({ cookie, origin: HUB_ORIGIN }),
      cookie,
      userId: user.id,
    };
  }

  /** Creates the key Runners share to register, as the owner. */
  async function createRegistrationKey(): Promise<string> {
    const { key } = await createApiKey({
      name: "Runners",
      permissions: { runner: ["register"] },
    });
    return key;
  }

  /**
   * Opens a Runner's WebSocket as a Runner does, sending `key` if given and offering `versions` of
   * the protocol: the open socket, or the hub's response refusing it.
   */
  function openSocket(
    key?: string,
    versions: string[] = [RUNNER_PROTOCOL_VERSION],
  ): Promise<WebSocket | Response> {
    const socket = new WebSocket(new URL(RUNNER_CONNECT_PATH, url).href, versions, {
      headers: key ? { "x-api-key": key } : {},
    });
    return new Promise((resolve, reject) => {
      socket.once("open", () => resolve(socket));
      socket.once("unexpected-response", (_request, response) => {
        void text(response).then((body) => {
          socket.terminate();
          const headers = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (typeof value === "string") headers.set(name, value);
          }
          resolve(new Response(body || null, { status: response.statusCode, headers }));
        }, reject);
      });
      socket.once("error", reject);
    });
  }

  /**
   * Asks to open a Runner's WebSocket, sending `key` if given and offering `versions`, and returns
   * the hub's answer.
   */
  async function connect(key?: string, versions?: string[]): Promise<Response> {
    const answer = await openSocket(key, versions);
    if (answer instanceof Response) return answer;
    answer.close(1000);
    return new Response(null, { status: 101 });
  }

  async function stopRunner() {
    await runner?.stop();
    runner = undefined;
  }

  async function findRunner(id: string) {
    return (await owner.runners.list()).find((listed) => listed.id === id);
  }

  return {
    hub: { fetch: hubFetch },
    /** The hub's URL, which a Runner dials. */
    url: () => url,
    /** The origin the hub serves, which Better Auth requires on sign-in from Node. */
    origin: HUB_ORIGIN,
    client,
    runnerClient,
    signIn,
    /** A client signed in as `OWNER`. */
    owner: () => owner,
    createApiKey,
    /** Creates an API key allowed to submit, read and control jobs. */
    async newJobsKey() {
      return (await createApiKey()).key;
    },
    /** Creates an API key allowed to submit, read and control jobs, and returns a client sending it. */
    async clientWithNewJobsKey() {
      return (await createApiKey()).client;
    },
    /** The session cookie of `OWNER`. */
    ownerCookie: () => ownerCookie,
    ownerAuth: () => authClient(ownerCookie),
    authClient,
    makeSessionDueForRenewal,
    addMember,
    /**
     * Starts the hub, by default with the scripted model as the Organization's default, on which a
     * Batch that names none runs, and with a Runner that offers it and has disconnected, so a test
     * can create Batches before it starts a Runner. `offerModel: false` leaves the hub with neither.
     */
    async start({ keepDatabase = false, offerModel = true } = {}) {
      const databaseUrl = inject("databaseUrl");
      if (!keepDatabase) await clearDatabase(databaseUrl);
      const settings = {
        ...HUB_SETTINGS,
        ...inject("fileStores")[inject("hub")],
        ...options.hubVars,
      };
      if (inject("hub") === "node") {
        running = await startNodeHub(databaseUrl, settings);
      } else {
        await setUpOrganization(
          databaseUrl,
          { owner: OWNER, hubUrl: undefined, canPrintSetupLink: false },
          () => {},
        );
        running = await startWorkersHub(databaseUrl, settings);
      }
      url = running.url;
      ownerCookie = await signIn(OWNER);
      // From the hub's origin, as the dashboard's requests are, which the hub's CSRF check requires
      // of a member's unsafe request without a JSON body.
      owner = client({ cookie: ownerCookie, origin: HUB_ORIGIN });
      if (!offerModel || keepDatabase) return;
      const { runnerId, close } = await offerModels();
      close();
      await owner.models.setDefault({ ...SCRIPTED_MODEL, thinkingLevel: "off" });
      await backdateJobContact([], runnerId);
    },
    async stop() {
      // Both at once: a Runner that does not stop then fails the hook without keeping the hub's
      // process, and with it the test run, alive.
      await Promise.all([stopRunner(), running.stop()]);
    },
    createRegistrationKey,
    connect,
    /**
     * Starts the Runner; it registers on its first start and keeps its identity across restarts,
     * since its data directory stays the same. Returns the Runner's ID.
     */
    async startRunner(
      runnerOptions: Pick<
        StartRunnerOptions,
        "network" | "register" | "onRemoved" | "onReady" | "maxJobs" | "extensions"
      > = {},
    ): Promise<string> {
      runnerDataDir ??= await mkdtemp(path.join(tmpdir(), "runner-"));
      runner = await startRunner({
        hubUrl: url,
        registrationKey: await createRegistrationKey(),
        dataDir: runnerDataDir,
        jobModels: scripted.jobModels,
        availableModels: scripted.availableModels,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        ...runnerOptions,
      });
      const registration = z.parse(
        registeredRunnerSchema,
        JSON.parse(await readFile(path.join(runnerDataDir, "runner.json"), "utf8")),
      );
      return registration.id;
    },
    /** Stops the Runner, closing its connection. */
    stopRunner,
    /** The scripted model the Runner's jobs run on. */
    model: scripted.faux,
    /** A job's Workspace on the started Runner, as the Runner lays out its data directory. */
    workspace(jobId: string) {
      if (runnerDataDir === undefined) throw new Error("No Runner has started");
      return path.join(runnerDataDir, "jobs", jobId, "workspace");
    },
    connectRunner,
    offerModels,
    /**
     * Registers a Runner speaking the protocol on a socket of its own (`connectRunner`), whose reports
     * carry the usage a test gives. `place` takes the job `jobId` from the hub; `start` reports a
     * run's start (`startedJobReport`), then Runner entries of the given kinds; `report` reports
     * Runner entries of the given kinds from `position`.
     */
    async connectReportingRunner() {
      const { runnerId, socket } = await connectRunner();
      const protocol = protocolClient(socket);
      type Run = RunRef & { position: number };
      type Entries = (Pick<
        Extract<JobReport["events"][number], { type: "entry" }>,
        "toolTaskOutcome"
      > & {
        kind: string;
        data?: object;
        model?: unknown[];
      })[];
      const send = async (job: JobReport) => {
        const ref = { jobId: job.jobId, runId: job.runId };
        const answer = await protocol.request(
          "report",
          { held: [ref], free: 0, deleted: [], jobs: [job] },
          10_000,
        );
        expect(answer.refused).toEqual([]);
      };
      const entriesFrom = (position: number, entries: Entries) =>
        entries.map(({ kind, data, model, toolTaskOutcome }, index) => ({
          toolTaskOutcome,
          id: position + index + 1,
          type: "entry" as const,
          record: { kind, data: { timestamp: Date.now(), ...data }, ...(model && { model }) },
        }));
      return {
        runnerId,
        close: () => socket.close(1000),
        async place(jobId: string): Promise<Run> {
          // Jobs other tests left queued may be sent too.
          const { runs } = await protocol.request(
            "sync",
            { held: [], free: 100, availableModels: SCRIPTED_MODELS },
            10_000,
          );
          const run = runs.find((each) => each.jobId === jobId);
          if (!run) throw new Error(`The hub did not send the job ${jobId}`);
          return { jobId, runId: run.runId, position: run.position };
        },
        async start(run: RunRef, usage: JobUsage, then: Entries = []) {
          const started = startedJobReport(run);
          await send({ ...started, events: [...started.events, ...entriesFrom(1, then)], usage });
        },
        async report(run: Run, entries: Entries, usage: JobUsage) {
          const { jobId, runId, position } = run;
          await send({
            jobId,
            runId,
            intent: "run",
            position,
            events: entriesFrom(position, entries),
            usage,
          });
        },
      };
    },
    /** The hub's listing of one Runner, or `undefined` if it lists none by that ID. */
    findRunner,
    /** When the hub last saw the Runner, in milliseconds since the epoch. */
    lastSeen: async (id: string) => {
      const listed = await findRunner(id);
      if (!listed) throw new Error(`The hub lists no runner ${id}`);
      return listed.lastSeenAt.getTime();
    },
  };
}
