import { afterAll, beforeAll, expect, inject, test } from "vite-plus/test";

import { DB_SCHEMA, openDatabase } from "../src/db/database.ts";
import {
  backdateJobContact,
  problemResponse,
  protocolClient,
  startSystem,
  submitJob,
  untilStatus,
} from "./harness.ts";
import { callTool, SCRIPTED_MODEL, untilAborted } from "./scripted-model.ts";

// Which model a Batch's jobs run on: the one its creation names or the Organization's default at that
// moment, offered by a registered Runner, and sent only to a Runner that offers it.

const system = startSystem();

beforeAll(() => system.start({ offerModel: false }));
afterAll(() => system.stop());

const FREE = { provider: "openrouter", modelId: "openrouter/free" };
const SMALL = { provider: "openrouter", modelId: "vendor/small" };
const OFFERED = { openrouter: ["openrouter/free", "vendor/small"] };
const CONTRACT = { outputContract: { schema: { type: "integer" } } };

const setDefault = (
  defaultModel: Parameters<
    ReturnType<typeof system.owner>["models"]["setDefault"]
  >[0]["defaultModel"],
) => system.owner().models.setDefault({ defaultModel });

/** What a refused creation or setting says is wrong, at `pointer`. */
const refusedAt = (pointer: string, detail: string) => ({
  cause: problemResponse({ errors: [{ pointer, detail: expect.stringContaining(detail) }] }),
});

test("the models the registered Runners offer are listed with the default, which only a model on offer can be, and only owners and admins set", async () => {
  const client = await system.clientWithNewJobsKey();
  expect(await client.models.list()).toEqual({ models: [], defaultModel: null });
  await expect(setDefault(FREE)).rejects.toMatchObject(
    refusedAt("/defaultModel", "openrouter/free"),
  );

  const both = await system.offerModels(OFFERED);
  const gone = await system.offerModels({ groq: ["fast"], openrouter: ["vendor/small"] });
  gone.close();
  await backdateJobContact([], gone.runnerId);
  const models = [
    { provider: "groq", modelId: "fast", connected: false },
    { ...FREE, connected: true },
    { ...SMALL, connected: true },
  ];
  expect(await setDefault(FREE)).toEqual({
    models,
    defaultModel: { ...FREE, thinkingLevel: "medium" },
  });
  expect(await client.models.list()).toEqual({
    models,
    defaultModel: { ...FREE, thinkingLevel: "medium" },
  });

  const member = await system.addMember({ email: "models@example.com", name: "Member" });
  expect((await member.client.models.list()).models).toEqual(models);
  await expect(member.client.models.setDefault({ defaultModel: null })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });

  // A sign-out leaves a Runner offering less.
  await both.offer({ openrouter: ["openrouter/free"] });
  expect((await client.models.list()).models).toContainEqual({ ...SMALL, connected: false });
  await system.owner().runners.delete({ id: gone.runnerId });
  await system.owner().runners.delete({ id: both.runnerId });
  expect(await client.models.list()).toMatchObject({ models: [] });
});

test("a Batch that names no model keeps the default it was created with, and one that names a model or a level gets what it names", async () => {
  const { runnerId, close } = await system.offerModels(OFFERED);
  await setDefault({ ...FREE, thinkingLevel: "high" });
  const client = await system.clientWithNewJobsKey();
  const agentOf = async (agent: object) => {
    const { id } = await client.batches.create({ agent: { ...CONTRACT, ...agent } });
    const { model, thinkingLevel } = await client.batches.agent({ id });
    return { model, thinkingLevel };
  };

  expect(await agentOf({})).toEqual({ model: FREE, thinkingLevel: "high" });
  expect(await agentOf({ thinkingLevel: "low" })).toEqual({ model: FREE, thinkingLevel: "low" });
  expect(await agentOf({ model: SMALL })).toEqual({ model: SMALL, thinkingLevel: "medium" });

  const creation = { id: "kept", agent: CONTRACT };
  const { id } = await client.batches.create(creation);
  await setDefault(SMALL);
  await system.owner().runners.delete({ id: runnerId });
  close();
  // The same request again finds the same Batch, though it could no longer create it.
  await client.batches.create(creation);
  expect(await client.batches.agent({ id })).toMatchObject({ model: FREE, thinkingLevel: "high" });
});

test("a new Batch is refused, and none is made, when no registered Runner offers its model or there is neither a model nor a default", async () => {
  const { close } = await system.offerModels(OFFERED);
  const client = await system.clientWithNewJobsKey();
  const create = (agent: object) =>
    client.batches.create({ id: "refused", agent: { ...CONTRACT, ...agent } });

  await expect(create({ model: { ...FREE, modelId: "vendor/none" } })).rejects.toMatchObject(
    refusedAt("/agent/model", "vendor/none"),
  );
  await setDefault(null);
  await expect(create({})).rejects.toMatchObject(refusedAt("/agent/model", "default model"));
  await expect(client.batches.get({ id: "refused" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  close();
});

test("a job waits, saying why, until a Runner that offers its model connects, and holds back none after it", async () => {
  const gone = await system.offerModels({ groq: ["fast"] });
  gone.close();
  await backdateJobContact([], gone.runnerId);
  const offering = await system.offerModels(OFFERED);
  const client = await system.clientWithNewJobsKey();
  const jobs = [{ customId: "only", input: "Count.", files: [], labels: {} }];
  const add = async (model: typeof FREE) => {
    const { jobs: added } = await client.batches.create({
      agent: { ...CONTRACT, model, thinkingLevel: "low" },
      breaker: false,
      jobs,
    });
    return added[0]?.job.id ?? "";
  };
  const waiting = await add({ provider: "groq", modelId: "fast" });
  const ready = await add(FREE);
  expect(await client.jobs.get({ id: waiting })).toMatchObject({ blockedBy: "modelUnavailable" });
  expect(await client.jobs.get({ id: ready })).not.toHaveProperty("blockedBy");

  const { socket } = await system.connectRunner();
  const runner = protocolClient(socket);
  const sync = async (load: object) => {
    const { runs } = await runner.request("sync", { held: [], free: 1, ...load }, 10_000);
    return runs.map(({ jobId, job }) => ({ jobId, model: job?.model }));
  };
  // A Runner that has reported no models gets no job.
  expect(await sync({})).toEqual([]);
  expect(await sync({ availableModels: OFFERED })).toEqual([
    { jobId: ready, model: { ...FREE, thinkingLevel: "low" } },
  ]);
  expect(await sync({ free: 2, availableModels: { groq: ["fast"] } })).toContainEqual({
    jobId: waiting,
    model: { provider: "groq", modelId: "fast", thinkingLevel: "low" },
  });
  socket.close(1000);
  offering.close();
});

/** Leaves the Batch `id` as one created before Batches had a model. */
async function removeModel(id: string) {
  await using database = openDatabase(inject("databaseUrl"));
  await database
    .withSchema(DB_SCHEMA)
    .updateTable("batch")
    .set({ modelProvider: null, modelId: null, thinkingLevel: null })
    .where("id", "=", id)
    .execute();
}

test("a Batch from before Batches had a model says so, and its jobs that have not started stay queued", async () => {
  const { close } = await system.offerModels(OFFERED);
  const client = await system.clientWithNewJobsKey();
  const { id, jobs } = await client.batches.create({
    agent: { ...CONTRACT, model: FREE },
    breaker: false,
    jobs: [{ customId: "only", input: "Count.", files: [], labels: {} }],
  });
  const jobId = jobs[0]?.job.id ?? "";
  await removeModel(id);

  const agent = await client.batches.agent({ id });
  expect(agent).not.toHaveProperty("model");
  expect(agent).not.toHaveProperty("thinkingLevel");
  expect(await client.jobs.get({ id: jobId })).toMatchObject({
    status: "queued",
    blockedBy: "modelUnavailable",
  });
  const { socket } = await system.connectRunner();
  const { runs } = await protocolClient(socket).request(
    "sync",
    { held: [], free: 100, availableModels: OFFERED },
    10_000,
  );
  expect(runs.map((run) => run.jobId)).not.toContain(jobId);
  socket.close(1000);
  close();
});

test("a started job of a Batch from before Batches had a model carries on, on the model it started on", async () => {
  await system.startRunner();
  const client = await system.clientWithNewJobsKey();
  const calls = system.model.state.callCount;
  system.model.setResponses([untilAborted, callTool("submit_output", { value: 7 })]);
  await expect
    .poll(async () => (await client.models.list()).models)
    .toContainEqual({
      ...SCRIPTED_MODEL,
      connected: true,
    });
  const { id, batchId } = await submitJob(client, {
    ...CONTRACT,
    model: SCRIPTED_MODEL,
    input: "Count.",
  });
  await expect.poll(() => system.model.state.callCount).toBe(calls + 1);
  await client.jobs.pause({ id });
  await untilStatus(client, id, "paused");
  await removeModel(batchId);

  await client.jobs.resume({ id });

  await untilStatus(client, id, "succeeded");
});
