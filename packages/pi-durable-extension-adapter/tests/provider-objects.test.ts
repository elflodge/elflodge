import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { aroundAll, expect, onTestFinished, test, vi } from "vite-plus/test";

import { startExtensionHost } from "../src/host.ts";
import { type PreparedExtensions, prepareExtensions } from "../src/prepare.ts";

let prepared: PreparedExtensions;
aroundAll(async (runSuite) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  try {
    const source = path.join(import.meta.dirname, "fixtures", "provider-object.ts");
    prepared = await prepareExtensions({ sources: [source], dir });
    expect(prepared.failures).toEqual([]);
    await runSuite();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function setup(credentials = new InMemoryCredentialStore()) {
  const host = startExtensionHost({ prepared, maxWorkers: 1 });
  onTestFinished(() => host.close());
  const models = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    refreshOnCreate: false,
  });
  async function attach(name: string) {
    const registry = createRegistry();
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, settings: { extensions: [], retry: { enabled: false } } },
      context,
    );
    onTestFinished(() => harness.close(context));
    const conversation = await harness.root(context, {});
    const extensions = await host.attach(
      { harness, conversation, registry, models, cwd: path.join(tmpdir(), name) },
      context,
    );
    onTestFinished(() => extensions.close());
    const ask = async (provider: string, modelId: string) => {
      await conversation.configure({ model: { provider, modelId } }, context);
      const sent = await conversation.submit({ type: "input", content: "hello" }, context);
      await sent.wait(context);
      return (await conversation.context(context)).messages.at(-1);
    };
    return { ask, extensions };
  }
  return { models, attach };
}

const saying = (text: string) => ({ content: [{ type: "text", text }] });

test("conversations use a provider object with the app's environment and the models it fetched", async () => {
  const { models, attach } = await setup();
  const alice = await attach("alice");
  // Set once the worker runs, whose own environment does not change with the app's.
  vi.stubEnv("OBJECTS_KEY", "secret");
  onTestFinished(() => void vi.unstubAllEnvs());
  expect(models.getModel("objects", "fetched")).toBeUndefined();
  expect((await models.refresh({ allowNetwork: true, providers: ["objects"] })).errors.size).toBe(
    0,
  );
  expect(await alice.ask("objects", "fetched")).toMatchObject(saying("alice object secret: hello"));

  // A conversation that attaches, or the first one's close, leaves the fetched models in place.
  const bob = await attach("bob");
  expect(await bob.ask("objects", "fetched")).toMatchObject(saying("bob object secret: hello"));
  expect(await alice.ask("objects", "fetched")).toMatchObject(saying("alice object secret: hello"));
  await alice.extensions.close();
  expect(await bob.ask("objects", "fetched")).toMatchObject(saying("bob object secret: hello"));
  await bob.extensions.close();
  expect(models.getProvider("objects")).toBeUndefined();
});

test("a sign-in made with Pi is renewed by the provider object and stored", async () => {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("objects", async () => ({
    type: "oauth",
    access: "expired",
    refresh: "first",
    expires: 0,
  }));
  const { attach } = await setup(credentials);
  const alice = await attach("alice");
  expect(await alice.ask("objects", "echo")).toMatchObject(
    saying("alice object renewed by first: hello"),
  );
  expect(await credentials.read("objects")).toMatchObject({ refresh: "next" });
});

test("a copy of one of Pi's providers changes its stream and keeps its models and sign-in", async () => {
  const { models, attach } = await setup();
  await models.setRuntimeApiKey("openai", "key");
  const ids = models.getModels("openai").map(({ id }) => id);
  const alice = await attach("alice");
  expect(await alice.ask("openai", ids[0])).toMatchObject(saying("alice copy key: hello"));
  expect(models.getModels("openai").map(({ id }) => id)).toEqual(ids);
  expect((await models.getAvailable("openai")).length).toBeGreaterThan(0);
  expect(models.getProvider("openai")?.auth).toMatchObject({
    oauth: { login: expect.any(Function) },
  });
});

test.each([
  [
    "settings",
    (models: ModelRuntime) =>
      models.registerProvider("openai", { baseUrl: "https://gateway.example" }),
  ],
  [
    "an object",
    (models: ModelRuntime) => {
      const own = models.getProvider("openai");
      if (own) models.registerNativeProvider({ ...own, baseUrl: "https://gateway.example" });
    },
  ],
])(
  "a provider object does not take the place of a provider the app set up with %s",
  async (_form, set) => {
    const { models, attach } = await setup();
    set(models);
    const { extensions } = await attach("alice");
    expect(extensions.errors).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('"openai"'),
      }),
    ]);
    expect(models.getProvider("openai")?.baseUrl).toBe("https://gateway.example");
  },
);

test("a provider registered with settings lists the models its refreshModels fetched, also once another conversation attaches", async () => {
  const { models, attach } = await setup();
  const alice = await attach("alice");
  await models.refresh({ allowNetwork: true, providers: ["listed"] });
  await attach("bob");
  expect(await alice.ask("listed", "fetched")).toMatchObject(
    saying("alice settings unused: hello"),
  );
});
