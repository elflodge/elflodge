import type { RunRef } from "contract";
import { afterAll, assert, beforeAll, describe, expect, inject, test } from "vite-plus/test";

import { startHttpsService } from "../../runner/tests/https-service.ts";
import { openDatabase } from "../src/db/database.ts";
import { type ApiClient, protocolClient, startSystem, untilStatus } from "./harness.ts";
import { callTool, lastToolResult, SCRIPTED_MODELS } from "./scripted-model.ts";

// The Organization's Secrets at the hub (ADR 0060): who may set, name and read them, and which jobs
// wait for them. The Runner's own tests show what a job can do with one.

const system = startSystem();

beforeAll(() => system.start());
afterAll(() => system.stop());

const VALUE = "ghp_the-real-value";
const GITHUB = { name: "GITHUB_TOKEN", hosts: ["api.github.com", "github.com"] };
const AGENT = { outputContract: { schema: {} }, secrets: { [GITHUB.name]: GITHUB.name } };
const JOB = { customId: "only", input: "Open an issue.", files: [], labels: {} };
const USING = { job: ["create", "read", "cancel"], secret: ["use"] };

const submit = (client: ApiClient, agent: object = AGENT) =>
  client.batches.create({ agent: { ...AGENT, ...agent }, breaker: false, jobs: [JOB] });

test("a Secret's value is stored encrypted and no call returns it", async () => {
  const owner = system.owner();
  const set = await owner.secrets.set({ ...GITHUB, value: VALUE });
  expect(set).toEqual({ ...GITHUB, header: "authorization", setAt: expect.any(Date) });
  const { client } = await system.createApiKey({ permissions: { secret: ["use"] } });
  expect(await client.secrets.list()).toEqual([set]);

  // Set again with a new value, it stays in the header its service takes it in.
  await owner.secrets.set({ ...GITHUB, value: VALUE, header: "x-api-key" });
  expect(await owner.secrets.set({ ...GITHUB, value: VALUE })).toMatchObject({
    header: "x-api-key",
  });
  await owner.secrets.delete({ name: GITHUB.name });
  await owner.secrets.set({ ...GITHUB, value: VALUE });

  await using db = openDatabase(inject("databaseUrl"));
  const rows = await db.withSchema("elflodge").selectFrom("secret").selectAll().execute();
  expect(JSON.stringify(rows)).not.toContain(VALUE);
});

test("owners, admins and keys granted it set and delete Secrets, and other members only list them", async () => {
  await system.owner().secrets.set({ ...GITHUB, value: VALUE });
  const { client: member } = await system.addMember({
    email: "lister@example.com",
    name: "Lister",
  });
  expect(await member.secrets.list()).toMatchObject([GITHUB]);
  const refused = { code: "FORBIDDEN" };
  await expect(member.secrets.set({ ...GITHUB, value: "other" })).rejects.toMatchObject(refused);
  await expect(member.secrets.delete({ name: GITHUB.name })).rejects.toMatchObject(refused);

  const using = await system.createApiKey({ permissions: USING });
  await expect(using.client.secrets.delete({ name: GITHUB.name })).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  const setting = await system.createApiKey({ permissions: { secret: ["set"] } });
  await setting.client.secrets.delete({ name: GITHUB.name });
  await expect(setting.client.secrets.delete({ name: GITHUB.name })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("a key submits jobs that use Secrets only with secret:use, also to a Batch already there", async () => {
  const offering = await system.offerModels();
  await system.owner().secrets.set({ ...GITHUB, value: VALUE });
  const { client: plain } = await system.createApiKey();
  const refused = { code: "FORBIDDEN", message: expect.stringContaining("secret:use") };
  await expect(submit(plain)).rejects.toMatchObject(refused);

  const { client } = await system.createApiKey({ permissions: USING });
  const { id } = await submit(client);
  expect(await client.batches.agent({ id })).toMatchObject({ secrets: AGENT.secrets });
  const jobs = [{ ...JOB, customId: "second" }];
  await expect(plain.batches.addJobs({ id, jobs })).rejects.toMatchObject(refused);
  await client.batches.addJobs({ id, jobs });

  await expect(submit(client, { secrets: { [GITHUB.name]: "NO_SUCH" } })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await client.batches.cancel({ id });
  offering.close();
});

test("a job waits for its Secrets and a Runner that gives them, which alone reads their values", async () => {
  const owner = system.owner();
  await owner.secrets.set({ ...GITHUB, value: VALUE });
  const offering = await system.offerModels();
  // One that gives Secrets, but offers no model.
  const modelless = await system.connectRunner();
  const capabilities = { runnerVersion: "0.0.0", extensions: [], secrets: true };
  await protocolClient(modelless.socket).request("hello", { name: "other", capabilities }, 10_000);
  const { client } = await system.createApiKey({ permissions: USING });
  const id = (await submit(client)).jobs[0]?.job.id ?? "";
  const blockedBy = async () => (await client.jobs.get({ id })).blockedBy;
  expect(await blockedBy()).toBe("secretsUnsupported");

  const { socket, key } = await system.connectRunner();
  const runner = protocolClient(socket);
  const sync = (free: number, held: RunRef[] = []) =>
    runner.request("sync", { held, free, availableModels: SCRIPTED_MODELS }, 10_000);
  expect((await sync(1)).runs).toEqual([]);
  await runner.request("hello", { name: "giver", capabilities }, 10_000);
  await owner.secrets.delete({ name: GITHUB.name });
  expect(await blockedBy()).toBe("secretMissing");
  expect((await sync(1)).runs).toEqual([]);

  await owner.secrets.set({ ...GITHUB, value: VALUE });
  const [run] = (await sync(1)).runs;
  expect(run).toMatchObject({ jobId: id, secrets: [{ name: GITHUB.name }] });
  expect(JSON.stringify(run)).not.toContain(VALUE);
  const api = system.runnerClient({ "x-api-key": key });
  const given = { ...GITHUB, header: "authorization", setAt: run?.secrets[0]?.setAt };
  expect(await api.readJobSecrets({ id })).toEqual([{ ...given, value: VALUE }]);
  const answer = await fetch(new URL(`/jobs/${id}/secrets`, system.url()), {
    headers: { "x-api-key": key },
  });
  expect(answer.headers.get("cache-control")).toBe("no-store");
  await expect(
    system.runnerClient({ "x-api-key": modelless.key }).readJobSecrets({ id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  modelless.socket.close(1000);

  // A rotation and a deletion show in the next answer.
  const held = [{ jobId: id, runId: run?.runId ?? "" }];
  await owner.secrets.set({ ...GITHUB, value: "rotated" });
  const [rotated] = (await sync(0, held)).runs;
  const [read] = await api.readJobSecrets({ id });
  expect(read).toMatchObject({ value: "rotated", setAt: rotated?.secrets[0]?.setAt });
  expect(read?.setAt).not.toBe(given.setAt);

  await owner.secrets.delete({ name: GITHUB.name });
  expect((await sync(0, held)).runs).toMatchObject([
    { jobId: id, secrets: [{ name: GITHUB.name, setAt: null }] },
  ]);
  expect(await api.readJobSecrets({ id })).toEqual([]);
  socket.close(1000);
  offering.close();
});

// Elsewhere a Runner takes no job with Secrets.
describe.runIf(process.platform === "linux")("with a Runner", () => {
  let service: Awaited<ReturnType<typeof startHttpsService>>;
  let runner: Parameters<typeof system.startRunner>[0];
  beforeAll(async () => {
    service = await startHttpsService();
    runner = { network: { mode: "open", exceptions: [service.exception] } };
    await system.startRunner(runner);
  });
  afterAll(() => service.close());

  test("a job signs in to a service with a Secret that neither its events nor its output shows", async () => {
    const name = "GITHUB_TOKEN_STAGING";
    await system.owner().secrets.set({ name, value: VALUE, hosts: [service.host] });
    // The service answers with the headers it was sent, whose length says which it got.
    const sent = `curl -sS -H "Authorization: Bearer $${GITHUB.name}" https://${service.host}/`;
    const length = `node -pe 'JSON.parse(fs.readFileSync(0)).authorization.length'`;
    const command = `export NO_PROXY= no_proxy=; echo "$${GITHUB.name}"; ${sent} | ${length}`;
    system.model.setResponses([
      callTool("bash", { command }),
      (context) => callTool("submit_output", { value: lastToolResult(context.messages).text }),
    ]);
    const { client } = await system.createApiKey({ permissions: USING });
    const id = (await submit(client, { secrets: { [GITHUB.name]: name } })).jobs[0]?.job.id ?? "";
    await untilStatus(client, id, "succeeded", 20_000);
    const job = await client.jobs.get({ id });
    assert(job.status === "succeeded");
    const { output } = job;
    expect(output).toMatch(/^elf_secret_[0-9a-f]{64}\n/);
    expect(output).toContain(`\n${`Bearer ${VALUE}`.length}`);
    const { events } = await client.jobs.events({ id });
    expect(JSON.stringify(events)).toContain("elf_secret_");
    expect(JSON.stringify(events)).not.toContain(VALUE);
  }, 30_000);

  test("a job fails and says why when its Secret can no longer be decrypted, also one under way", async () => {
    await system.owner().secrets.set({ ...GITHUB, value: VALUE });
    system.model.setResponses([callTool("bash", { command: "sleep 30" })]);
    const { client } = await system.createApiKey({ permissions: USING });
    const id = (await submit(client)).jobs[0]?.job.id ?? "";
    await expect
      .poll(async () => JSON.stringify((await client.jobs.events({ id })).events))
      .toContain("sleep 30");
    await system.stopRunner();

    // As after the hub's own key was replaced.
    await using db = openDatabase(inject("databaseUrl"));
    const encryptedValue = "00".repeat(40);
    await db.withSchema("elflodge").updateTable("secret").set({ encryptedValue }).execute();
    await system.startRunner(runner);
    const fresh = (await submit(client)).jobs[0]?.job.id ?? "";
    for (const failed of [id, fresh]) {
      await untilStatus(client, failed, "failed", 20_000);
      expect(await client.jobs.get({ id: failed })).toMatchObject({
        failure: { message: expect.stringContaining("GITHUB_TOKEN cannot be decrypted") },
      });
    }
  }, 60_000);
});
