import type { AvailableModels, ThinkingLevel } from "contract";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";

import { backdateJobContact, problemResponse, protocolClient, startSystem } from "./harness.ts";

// Which model a Batch's jobs run on: the one its creation names or the Organization's default at that
// moment, offered by a registered Runner, and sent only to a Runner that offers it.

const system = startSystem();

beforeAll(() => system.start({ offerModel: false }));
afterAll(() => system.stop());

const FREE = { provider: "openrouter", modelId: "openrouter/free" };
const SMALL = { provider: "openrouter", modelId: "vendor/small" };
const LEVELS: ThinkingLevel[] = ["off", "medium", "high"];
const OFFERED: AvailableModels = {
  openrouter: { "openrouter/free": ["off", "low", "medium", "high"], "vendor/small": LEVELS },
};
/** What a model at `LEVELS` is listed with. */
const LEVELLED = { thinkingLevels: LEVELS, defaultThinkingLevel: "medium" };
const CONTRACT = { outputContract: { schema: { type: "integer" } } };

/** What a refused creation says is wrong with the model it would take, or with its level. */
const refused = (detail: string, pointer = "/agent/model") => ({
  cause: problemResponse({ errors: [{ pointer, detail: expect.stringContaining(detail) }] }),
});

test("a new Batch is refused, and none is made, while there is neither a model nor a default, or no registered Runner offers its model", async () => {
  const client = await system.clientWithNewJobsKey();
  const create = (agent: object) =>
    client.batches.create({ id: "refused", agent: { ...CONTRACT, ...agent } });
  expect(await client.models.list()).toEqual({ models: [], defaultModel: null });
  await expect(create({})).rejects.toMatchObject(refused("no default model"));
  // The default is the Organization's choice, so it needs no Runner.
  const defaultModel = { ...FREE, thinkingLevel: null };
  expect(await system.owner().models.setDefault(FREE)).toEqual({ models: [], defaultModel });
  await expect(create({})).rejects.toMatchObject(refused("the Organization's default model"));
  const { runnerId, close } = await system.offerModels(OFFERED);
  await expect(create({ model: { ...FREE, modelId: "vendor/none" } })).rejects.toMatchObject(
    refused("vendor/none"),
  );
  await expect(client.batches.get({ id: "refused" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  close();
  await system.owner().runners.delete({ id: runnerId });
});

test("the models the registered Runners offer are listed with the default, which only owners and admins set", async () => {
  const client = await system.clientWithNewJobsKey();
  const both = await system.offerModels(OFFERED);
  const gone = await system.offerModels({
    groq: { fast: LEVELS },
    openrouter: { "vendor/small": LEVELS },
  });
  gone.close();
  await backdateJobContact([], gone.runnerId);
  const models = [
    { provider: "groq", modelId: "fast", connected: false, webSearch: false, ...LEVELLED },
    {
      ...FREE,
      connected: true,
      webSearch: false,
      ...LEVELLED,
      thinkingLevels: ["off", "low", "medium", "high"],
    },
    { ...SMALL, connected: true, webSearch: false, ...LEVELLED },
  ];
  const set = { models, defaultModel: { ...SMALL, thinkingLevel: "high" as const } };
  expect(await system.owner().models.setDefault(set.defaultModel)).toEqual(set);
  expect(await client.models.list()).toEqual(set);

  const member = await system.addMember({ email: "models@example.com", name: "Member" });
  expect(await member.client.models.list()).toEqual(set);
  await expect(member.client.models.setDefault(FREE)).rejects.toMatchObject({ code: "FORBIDDEN" });

  // A sign-out leaves a Runner offering less.
  await both.offer({ openrouter: { "openrouter/free": LEVELS } });
  expect((await client.models.list()).models).toContainEqual({
    ...SMALL,
    connected: false,
    webSearch: false,
    ...LEVELLED,
  });
  await system.owner().runners.delete({ id: gone.runnerId });
  await system.owner().runners.delete({ id: both.runnerId });
  expect(await client.models.list()).toMatchObject({ models: [] });
});

/** Connects a Runner that reported `webSearch` among its capabilities, or nothing, and offers the models. */
async function offerWithSearch(webSearch: object | undefined, availableModels: AvailableModels) {
  const { runnerId, socket } = await system.connectRunner();
  const runner = protocolClient(socket);
  const capabilities = webSearch && { runnerVersion: "1.0.0", extensions: [], webSearch };
  await runner.request("hello", { name: "a runner", capabilities }, 10_000);
  await runner.request("sync", { held: [], free: 0, availableModels }, 10_000);
  return { runnerId, socket };
}

/** The models listed as ones whose jobs can search the web. */
async function modelsThatSearch() {
  const { models } = await system.owner().models.list();
  return models
    .filter(({ webSearch }) => webSearch)
    .map(({ provider, modelId }) => ({ provider, modelId }));
}

test("a model's jobs can search the web only when every Runner that offers it reported that they may", async () => {
  const CODEX = { provider: "openai-codex", modelId: "gpt-6-sol" };
  const codex = { [CODEX.provider]: { [CODEX.modelId]: LEVELS } };

  // As a Runner reports its settings when its operator chose nothing: only jobs on a ChatGPT
  // subscription search.
  const subscriptionOnly = await offerWithSearch(
    {
      enabled: true,
      allowedProviders: ["openai"],
      openai: { mayUseApiKey: false },
      onlyForModelsOf: CODEX.provider,
    },
    { ...codex, openrouter: { [FREE.modelId]: LEVELS } },
  );
  expect(await modelsThatSearch()).toEqual([CODEX]);

  // One whose operator named a search provider lets every job search, so a model both offer
  // searches only where both let it.
  const everyJob = await offerWithSearch(
    { enabled: true, allowedProviders: ["exa"] },
    { ...codex, openrouter: { [FREE.modelId]: LEVELS, [SMALL.modelId]: LEVELS } },
  );
  expect(await modelsThatSearch()).toEqual([CODEX, SMALL]);

  const silent = await offerWithSearch(undefined, codex);
  expect(await modelsThatSearch()).toEqual([SMALL]);

  for (const { runnerId, socket } of [subscriptionOnly, everyJob, silent]) {
    socket.close(1000);
    await system.owner().runners.delete({ id: runnerId });
  }
});

test("a Batch that names no model keeps the default it was created with, and one that names a model or a level gets what it names", async () => {
  const { runnerId, close } = await system.offerModels(OFFERED);
  await system.owner().models.setDefault({ ...FREE, thinkingLevel: "high" });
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
  await system.owner().models.setDefault(SMALL);
  await system.owner().runners.delete({ id: runnerId });
  close();
  // The same request again finds the same Batch, though it could no longer create it.
  await client.batches.create(creation);
  expect(await client.batches.agent({ id })).toMatchObject({ model: FREE, thinkingLevel: "high" });
});

const onGroq = (modelId: string) => ({ provider: "groq", modelId });
const atLevel = (detail: string) => refused(detail, "/agent/thinkingLevel");

test("a Batch is refused at a level its model lacks, and gets the nearest to medium when it names none", async () => {
  const first = await system.offerModels({
    groq: { upward: ["off", "low", "high", "max"], downward: ["off", "low"], never: ["off"] },
  });
  // Another Runner's Pi knows one more level of a model: every level some Runner has is offered.
  const second = await system.offerModels({ groq: { downward: ["minimal"], never: ["off"] } });
  const client = await system.clientWithNewJobsKey();
  const create = (agent: object) => client.batches.create({ agent: { ...CONTRACT, ...agent } });
  const given = { upward: "high", downward: "low", never: "off" };
  for (const [modelId, thinkingLevel] of Object.entries(given)) {
    const { id } = await create({ model: onGroq(modelId) });
    expect(await client.batches.agent({ id })).toMatchObject({ thinkingLevel });
  }
  const { models } = await client.models.list();
  expect(
    Object.fromEntries(models.map((each) => [each.modelId, each.defaultThinkingLevel])),
  ).toEqual(given);
  expect(models).toContainEqual(
    expect.objectContaining({
      ...onGroq("downward"),
      thinkingLevels: ["off", "minimal", "low"],
    }),
  );

  await expect(
    create({ model: onGroq("downward"), thinkingLevel: "medium" }),
  ).rejects.toMatchObject(atLevel("has no thinking level medium, only off, minimal, low"));
  // The default's own level is held to the same, and one set without a level always fits its model.
  await system.owner().models.setDefault({ ...onGroq("never"), thinkingLevel: "high" });
  await expect(create({})).rejects.toMatchObject(
    atLevel("The Organization's default model is set to high"),
  );
  await system.owner().models.setDefault(onGroq("never"));
  const { id } = await create({});
  expect(await client.batches.agent({ id })).toMatchObject({
    model: onGroq("never"),
    thinkingLevel: "off",
  });
  for (const { runnerId, close } of [first, second]) {
    close();
    await system.owner().runners.delete({ id: runnerId });
  }
});

test("a job waits, saying why, until a Runner that offers its model at its level connects, and holds back none after it", async () => {
  const gone = await system.offerModels({ groq: { fast: ["low"] } });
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
  // Nor one a job whose level it lacks: its Pi would run it at another.
  const placedOn = async (availableModels: AvailableModels) =>
    (await sync({ free: 2, availableModels })).map(({ jobId }) => jobId);
  expect(await placedOn({ groq: { fast: ["off", "high"] } })).not.toContain(waiting);
  expect(await client.jobs.get({ id: waiting })).toMatchObject({ blockedBy: "modelUnavailable" });
  expect(await sync({ free: 2, availableModels: { groq: { fast: ["low"] } } })).toContainEqual({
    jobId: waiting,
    model: { provider: "groq", modelId: "fast", thinkingLevel: "low" },
  });
  socket.close(1000);
  offering.close();
});
