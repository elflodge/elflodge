import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  awaitWithContext,
  BACKGROUND_CONTEXT as context,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { createModels, getCurrentSystemPrompt, type Message } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  CompactionEntry,
  type Conversation,
  createRegistry,
  defineExtension,
  defineTool,
  type Extension,
  GenerationTask,
  Harness,
  hook,
  ProviderDoc,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterAll, beforeAll, expect, onTestFinished, test } from "vite-plus/test";

import { type ExtensionHostOptions, startExtensionHost, type WorkerExit } from "../src/host.ts";
import { type PreparedExtensions, prepareExtensions } from "../src/prepare.ts";

const fixtures = path.join(import.meta.dirname, "fixtures");

// Preparing takes most of a test's time, so one bundle holds every fixture.
let bundle: PreparedExtensions;
let bundleDir: string;
beforeAll(async () => {
  bundleDir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  const sources = (await readdir(fixtures)).map((name) => path.join(fixtures, name));
  bundle = await prepareExtensions({ sources, dir: bundleDir });
  expect(bundle.failures).toEqual([]);
}, 30_000);
afterAll(() => rm(bundleDir, { recursive: true, force: true }));

/** The bundle with only the extension of the fixture `name`. */
function preparedWith(name: string): PreparedExtensions {
  const source = path.join(fixtures, name);
  const extensions = bundle.extensions.filter((extension) => extension.source === source);
  expect(extensions).toHaveLength(1);
  return { ...bundle, extensions };
}

function toolResults(messages: readonly Message[]) {
  return messages.flatMap((message) =>
    message.role === "toolResult"
      ? [
          {
            tool: message.toolName,
            text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
            isError: message.isError,
          },
        ]
      : [],
  );
}

// The default selection leaves out the extensions attaching installs, as `attach` requires.
const settings = { extensions: [] };

/** The tools a request offers: those its system messages add and do not remove again. */
function offeredTools(messages: readonly Message[]) {
  const tools = new Set<string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
  }
  return [...tools];
}

// It bundles in a child process, which alone can take the default five seconds on a cold start.
test(
  "prepare resolves a relative local path from the working directory and reports one with no extension",
  { timeout: 20_000 },
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const missing = path.join("tests", "fixtures", "missing");
    const prepared = await prepareExtensions({
      sources: [path.relative(process.cwd(), path.join(fixtures, "notes")), missing],
      dir,
    });
    expect(prepared.extensions).toHaveLength(1);
    expect(prepared.failures).toEqual([
      { source: missing, message: `No extension was found at ${path.resolve(missing)}.` },
    ]);
  },
);

test("a conversation runs an extension's tools, saved entries, gate and input transform", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const prepared = preparedWith("notes");
  const host = startExtensionHost({ prepared });
  onTestFinished(() => host.close());

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  let seen: readonly Message[] = [];
  faux.setResponses([
    // The tags arrive as JSON text: pi-durable validates them on the host, where an array sent as
    // text is parsed for a tool with `prepareArguments`, before the tool's own runs in the worker.
    fauxAssistantMessage([fauxToolCall("remember", { text: "milk", tags: '["shop"]' })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxToolCall("remember", { text: "eggs", tags: [] })], {
      stopReason: "toolUse",
    }),
    // Saved already, which the extension's `tool_call` handler reads from the session.
    fauxAssistantMessage([fauxToolCall("remember", { text: "milk", tags: [] })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxToolCall("recall", { order: "newest" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("danger", {})], { stopReason: "toolUse" }),
    (request) => {
      seen = request.messages;
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ]);
  const registry = createRegistry();
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings }, context);
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id }, instructions: "Be brief." },
  });
  const extensions = await host.attach(
    { harness, conversation, registry, models, cwd: dir },
    context,
  );
  expect(extensions.errors).toEqual([]);

  // Idle, so the handlers are not told how it would be queued.
  const input = await extensions.input("Note my shopping", { streamingBehavior: "steer" });
  expect(input).toEqual({
    action: "transform",
    text: "Note my shopping (rpc)",
    images: undefined,
  });
  const submission = await conversation.submit(
    { type: "input", content: "Note my shopping (rpc)" },
    context,
  );
  await submission.wait(context);

  expect(toolResults(seen)).toEqual([
    { tool: "remember", text: "Saved milk (1)", isError: false },
    { tool: "remember", text: "Saved eggs (2)", isError: false },
    { tool: "remember", text: expect.stringContaining("Already saved"), isError: true },
    {
      tool: "recall",
      text: JSON.stringify([
        { text: "eggs", tags: [] },
        { text: "milk", tags: ["shop"] },
      ]),
      isError: false,
    },
    { tool: "danger", text: expect.stringContaining("Not allowed"), isError: true },
  ]);
  // The extension's `context` handler leaves the system prompt in place, as Pi does, which lists
  // the tool's snippet and guidelines as Pi lists an active tool's.
  const system = seen.find((message) => message.role === "system");
  expect(system?.role === "system" && system.sections).toMatchObject({
    "pi-extensions-tools": "<tools>\n- remember: Save a note for later\n</tools>",
    "pi-extensions-tool-rules": "<rules>\n- Save each note once\n</rules>",
  });
  await extensions.close();
});

test("an extension's own prompt goes through the input handlers", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith("notes"),
  });
  onTestFinished(() => host.close());

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const followUp = Promise.withResolvers<readonly Message[]>();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("nudge", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Done.")]),
    (request) => {
      followUp.resolve(request.messages);
      return fauxAssistantMessage([fauxText("Checked.")]);
    },
  ]);
  const registry = createRegistry();
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings }, context);
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const extensions = await host.attach(
    { harness, conversation, registry, models, cwd: dir },
    context,
  );
  onTestFinished(() => extensions.close());

  await conversation.submit({ type: "input", content: "Nudge me" }, context);

  // Sent during the run, so the handlers are told how it is queued, as Pi tells them.
  expect((await followUp.promise).at(-1)).toMatchObject({
    role: "user",
    content: "Check the notes (extension, followUp)",
  });
});

test("conversations attached through one registry each have their own extensions and tools", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith("notes"),
  });
  onTestFinished(() => host.close());

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const seen: (readonly Message[])[] = [];
  const done = (request: { messages: readonly Message[] }) => {
    seen.push(request.messages);
    return fauxAssistantMessage([fauxText("Done.")]);
  };
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("remember", { text: "milk", tags: [] })], {
      stopReason: "toolUse",
    }),
    done,
    fauxAssistantMessage([fauxToolCall("recall", { order: "oldest" })], { stopReason: "toolUse" }),
    done,
  ]);
  const registry = createRegistry();
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings }, context);
  onTestFinished(() => harness.close(context));
  const agent = { model: { provider: model.provider, modelId: model.id } };
  const first = await harness.root(context, { agent });
  const second = await harness.createConversation(
    { ownership: { kind: "ownerless" }, agent },
    context,
  );
  for (const [conversation, tool] of [
    [first, "github"],
    [second, "postgres"],
  ] as const) {
    const flags = { tool };
    await host.attach({ harness, conversation, registry, models, cwd: dir, flags }, context);
  }

  await (await first.submit({ type: "input", content: "Note milk" }, context)).wait(context);
  await (
    await second.submit({ type: "input", content: "What did I note?" }, context)
  ).wait(context);

  // The second conversation's extension instance reads its own history, where nothing was saved.
  expect(seen.map(toolResults)).toEqual([
    [{ tool: "remember", text: "Saved milk (1)", isError: false }],
    [{ tool: "recall", text: "[]", isError: false }],
  ]);
  // Each is offered the tools its own extensions registered, and not the other's.
  const [firstTools, secondTools] = seen.map(offeredTools);
  expect(firstTools).toContain("github");
  expect(firstTools).not.toContain("postgres");
  expect(secondTools).toContain("postgres");
  expect(secondTools).not.toContain("github");
});

test("attach fails while the default selection selects the conversations' extensions", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith("notes"),
  });
  onTestFinished(() => host.close());
  const models = createModels();
  const registry = createRegistry();
  // Read at every use, so the test can drop it as an app reopening its Harness without it would.
  let defaults: Extension[] | undefined;
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      settings: {
        get extensions() {
          return defaults;
        },
      },
    },
    context,
  );
  onTestFinished(() => harness.close(context));
  const conversation = async () =>
    harness.createConversation({ ownership: { kind: "ownerless" } }, context);
  const attach = async (each: Conversation) =>
    host.attach({ harness, conversation: each, registry, models, cwd: dir }, context);
  const missing = /settings\.extensions/;

  await expect(attach(await conversation())).rejects.toThrow(missing);

  defaults = [];
  const first = await conversation();
  const second = await conversation();
  await attach(first);
  await (await attach(second)).close();
  defaults = undefined;
  // The second names its own extension from before, and would select the first's by default.
  await expect(attach(second)).rejects.toThrow(missing);
  // One that selects exactly what it stores would be selected by the first's default.
  const exact = await harness.createConversation(
    { ownership: { kind: "ownerless" }, agent: { extensions: [] } },
    context,
  );
  await expect(attach(exact)).rejects.toThrow(missing);
});

test("a run's lifecycle reaches the extensions, which add to its prompt, select tools and read the context's usage", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith("lifecycle"),
  });
  onTestFinished(() => host.close());

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const requests: { messages: readonly Message[]; tools: string[] }[] = [];
  const record = (request: { messages: readonly Message[] }) =>
    requests.push({ messages: request.messages, tools: offeredTools(request.messages) });
  faux.setResponses([
    // A failure pi-durable retries, whose retry must carry what the run's start added.
    (request) => {
      record(request);
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Unavailable" });
    },
    (request) => {
      record(request);
      return fauxAssistantMessage([fauxText("Done.")]);
    },
    (request) => {
      record(request);
      return fauxAssistantMessage([fauxToolCall("events", {})], { stopReason: "toolUse" });
    },
    (request) => {
      record(request);
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ]);
  const registry = createRegistry();
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings }, context);
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const extensions = await host.attach(
    { harness, conversation, registry, models, cwd: dir },
    context,
  );
  expect(extensions.errors).toEqual([]);

  await (await conversation.submit({ type: "input", content: "hi" }, context)).wait(context);
  await (await conversation.submit({ type: "input", content: "again" }, context)).wait(context);

  const [first, retried, second, third] = requests;
  for (const request of [first, retried]) {
    const system = request?.messages.find((message) => message.role === "system");
    expect(Object.values(system?.role === "system" ? (system.sections ?? {}) : {})).toContain(
      "<notes>\nAnswer in French.\n</notes>",
    );
    expect(request?.messages.at(-1)).toMatchObject({
      role: "user",
      content: "Remember the notes.",
    });
  }
  // The tool `before_agent_start` activates is offered from the next request, as pi-durable fixes
  // a request's tools before its hooks run.
  expect(first?.tools).not.toContain("events");
  expect(second?.tools).toContain("events");
  // As in Pi, the selection removes the tool it leaves out, and tools registered just before and
  // after it are offered.
  expect(first?.tools).toContain("dropped");
  expect(second?.tools).not.toContain("dropped");
  expect(second?.tools).toEqual(expect.arrayContaining(["earlier", "later"]));
  // What the extension saw by the time its tool ran in the second run.
  const seen = [
    "before_agent_start hi",
    "agent_start",
    "turn_start",
    // The failed attempt's turn too, as in Pi.
    "message_end",
    "turn_end",
    "turn_start",
    "message_end",
    "turn_end",
    "agent_end",
    "agent_settled",
    "before_agent_start again",
    "agent_start",
    "turn_start",
    "message_end",
    "tool_execution_start",
  ];
  expect(toolResults(third?.messages ?? [])).toEqual([
    { tool: "events", text: seen.join(", "), isError: false },
  ]);

  // Closed right after the answer, its session ends after the run, as in Pi.
  await extensions.close();
  const {
    items: [saved],
  } = await conversation.entries({ order: "descending" }, 1, undefined, context);
  expect(saved).toMatchObject({
    kind: "piext.seen",
    data: {
      events: [
        ...seen,
        "tool_execution_update",
        "tool_execution_end",
        "turn_end",
        "turn_start",
        "message_end",
        "turn_end",
        "agent_end",
        "agent_settled",
      ],
    },
  });
  // How full the context was then: the answer's usage, as it is the newest message, of the
  // model's window.
  const answer = (await conversation.context(context)).messages.at(-1);
  const tokens = answer?.role === "assistant" ? calculateContextTokens(answer.usage) : undefined;
  expect(tokens).toBeGreaterThan(0);
  expect(saved?.data).toMatchObject({
    usage: {
      tokens,
      contextWindow: model.contextWindow,
      percent: ((tokens ?? 0) / model.contextWindow) * 100,
    },
  });
});

/**
 * Runs a conversation with the extension `source` through a compaction of pi-durable's, then one
 * whose summary the extension writes when asked to keep its own, and closes its extensions; the
 * conversation's entries then, newest first, its model, the messages the first compaction kept, and
 * what it ran with.
 */
async function compactTwice(source: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith(source),
  });
  onTestFinished(() => host.close());
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const long = fauxAssistantMessage([fauxText(`Done. ${"word ".repeat(2400)}`)]);
  faux.setResponses([
    long,
    fauxAssistantMessage([fauxText("Done.")]),
    fauxAssistantMessage([fauxText("Summary.")]),
    long,
    fauxAssistantMessage([fauxText("Done.")]),
  ]);
  const registry = createRegistry();
  // Keeping the second run, and cutting the first run's long answer.
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, settings: { ...settings, compaction: { keepRecentTokens: 2000 } } },
    context,
  );
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const extensions = await host.attach(
    { harness, conversation, registry, models, cwd: dir },
    context,
  );
  const ask = async (content: string) =>
    (await conversation.submit({ type: "input", content }, context)).wait(context);
  // Idle, so each summary is placed at once rather than at the next run.
  const compact = async (instructions?: string) => {
    await conversation.waitForIdle(context);
    await harness.waitForTask(await conversation.compact(instructions, context), context);
  };
  await ask("hi");
  await ask("again");
  await compact();
  const { messages } = await conversation.context(context);
  await ask("more");
  await ask("done");
  // The extension writes this summary.
  await compact("keep mine");
  await extensions.close();
  const { items } = await conversation.entries({ order: "descending" }, 20, undefined, context);
  return { items, model, kept: messages, host, harness, conversation, registry, models, dir };
}

test("compactions reach the extensions as session_compact, as their session shows them, after which the context's usage is unknown", async () => {
  const { items, model, kept } = await compactTwice("lifecycle");
  // The kept history carries the system entry the second run's request wrote.
  expect(kept.map((message) => message.role)).toContain("system");
  const [saved] = items;
  const [mine, summary] = items.filter((entry) => CompactionEntry.is(entry));
  expect(saved).toMatchObject({ kind: "piext.seen" });
  expect(saved?.data).toMatchObject({
    compactions: [
      {
        event: {
          type: "session_compact",
          // As Pi records a compaction, with the IDs `ctx.sessionManager` gives entries.
          compactionEntry: {
            type: "compaction",
            id: `${summary?.id}`,
            parentId: expect.any(String),
            timestamp: expect.any(String),
            summary: "Summary.",
            firstKeptEntryId: `${summary?.head}`,
            // How large the context was, and the system prompt and tools it ended with.
            tokensBefore: expect.any(Number),
            systemMessage: { role: "system" },
            fromHook: false,
          },
          fromExtension: false,
          reason: "manual",
          willRetry: false,
        },
        // Its session shows the entry as the event gives it.
        same: true,
      },
      {
        event: {
          compactionEntry: {
            id: `${mine?.id}`,
            summary: "Mine.",
            firstKeptEntryId: `${mine?.head}`,
            // What the extension's compaction carried.
            tokensBefore: expect.any(Number),
            details: { mine: true },
            usage: { totalTokens: 12 },
            fromHook: true,
          },
          fromExtension: true,
          reason: "manual",
          willRetry: false,
        },
        same: true,
      },
    ],
    // The next request writes the whole system prompt again, which is not counted yet, so the
    // tokens are unknown, as Pi's are after a compaction, rather than low; the kept system entry
    // does not change that.
    usage: { tokens: null, contextWindow: model.contextWindow, percent: null },
  });
});

test("an extension's session shows every compaction as Pi stores it, its own summary's details too, without a session_compact handler, in a fork as well", async () => {
  const { items, host, harness, conversation, registry, models, dir } =
    await compactTwice("compactions.ts");

  const [saved] = items;
  const [mine, summary] = items.filter((entry) => CompactionEntry.is(entry));
  expect(saved).toMatchObject({ kind: "piext.compactions" });
  expect(saved?.data).toMatchObject([
    {
      type: "compaction",
      id: `${summary?.id}`,
      summary: "Summary.",
      // How large the context was, as pi-durable's context gives it.
      tokensBefore: expect.any(Number),
      fromHook: false,
    },
    // What the extension's compaction carried, as JSON.
    {
      id: `${mine?.id}`,
      summary: "Mine.",
      details: { mine: true, from: "https://example.com/" },
      fromHook: true,
    },
  ]);
  expect(saved?.data).not.toMatchObject([{ tokensBefore: 0 }, {}]);

  // The fork's history holds both compactions, and its session shows them the same.
  if (!mine) throw new Error("The extension's summary is missing");
  const fork = await conversation.fork(mine.id, { ownership: { kind: "ownerless" } }, context);
  const forked = await host.attach(
    { harness, conversation: fork, registry, models, cwd: dir },
    context,
  );
  await forked.close();
  const {
    items: [savedInFork],
  } = await fork.entries({ order: "descending" }, 1, undefined, context);
  expect(savedInFork?.data).toStrictEqual(saved?.data);
});

test("an extension reads its session's header, and its context as a compaction or a reset left it", async () => {
  const before = Date.now();
  const { items, host, harness, conversation, registry, models, dir } =
    await compactTwice("session.ts");
  const id = (await harness.snapshot(ProviderDoc, conversation.id, context))?.sessionId;
  const during = (time: string) => Date.parse(time) >= before && Date.parse(time) <= Date.now();
  expect(items.find((entry) => entry.kind === "piext.session")?.data).toMatchObject({
    header: { type: "session", id, timestamp: expect.toSatisfy(during), cwd: dir },
    leaf: true,
    messages: expect.arrayContaining(["compactionSummary"]),
  });

  await conversation.reset("Start over.", context);
  const again = await host.attach({ harness, conversation, registry, models, cwd: dir }, context);
  await again.close();
  const { items: latest } = await conversation.entries(
    { order: "descending" },
    1,
    undefined,
    context,
  );
  expect(latest[0]?.data).toMatchObject({ messages: ["user"] });
});

/**
 * A response made at the request, a few milliseconds in as a real one, since Pi tells a failed
 * recovery only for a response newer than the compaction.
 */
const later =
  (...args: Parameters<typeof fauxAssistantMessage>) =>
  async () => {
    await sleep(5);
    return fauxAssistantMessage(...args);
  };

const overflow = later([], {
  stopReason: "error",
  errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
});

test("a compaction that ends without a summary, or whose request overflows again or is cut short, reaches session_compact_failed once, with what started it and why, after the run as in Pi", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith("compact-failed.ts"),
  });
  onTestFinished(() => host.close());
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage([fauxText(`Done. ${"word ".repeat(2400)}`)]),
    fauxAssistantMessage([fauxText("Done.")]),
    // The summary's request, which pi-durable does not retry for this error.
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "The summarizer broke" }),
    fauxAssistantMessage([fauxText("Done.")]),
    // A request that overflows the context, its compaction's summary, and the same request again.
    overflow,
    fauxAssistantMessage([fauxText("Summary.")]),
    overflow,
    // The same, then the answer cut off below the model's output limit.
    fauxAssistantMessage([fauxText(`Done. ${"word ".repeat(2400)}`)]),
    overflow,
    fauxAssistantMessage([fauxText("Summary.")]),
    later([fauxText("Cut")], { stopReason: "length" }),
  ]);
  const registry = createRegistry();
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, settings: { ...settings, compaction: { keepRecentTokens: 2000 } } },
    context,
  );
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const extensions = await host.attach(
    { harness, conversation, registry, models, cwd: dir },
    context,
  );
  const ask = async (content: string) =>
    (await conversation.submit({ type: "input", content }, context)).wait(context);
  const compact = async (instructions?: string) => {
    await conversation.waitForIdle(context);
    await harness.waitForTask(await conversation.compact(instructions, context), context);
  };
  await compact();
  await ask("hi");
  await ask("again");
  await compact();
  await compact("cancel");
  // pi-durable keeps the failure while this run goes on.
  await ask("more");
  expect(await ask("too much")).toMatchObject({ status: "unanswered" });
  await ask("long");
  expect(await ask("cut")).toMatchObject({ status: "done" });

  await extensions.close();
  const {
    items: [saved],
  } = await conversation.entries({ order: "descending" }, 1, undefined, context);
  expect(saved).toMatchObject({ kind: "piext.failed" });
  // In Pi's words for a manual compaction.
  const failed = { type: "session_compact_failed", reason: "manual", willRetry: false };
  const again = { ...failed, reason: "overflow", aborted: false, fromExtension: false };
  expect(saved?.data).toStrictEqual([
    {
      after: "start",
      ...failed,
      errorMessage: "Compaction failed: Nothing to compact (session too small)",
      aborted: false,
      fromExtension: false,
    },
    // Then pi-durable's error.
    {
      after: "agent_settled",
      ...failed,
      errorMessage: "Compaction failed: Summarization failed: The summarizer broke",
      aborted: false,
      fromExtension: false,
    },
    // The extension's cancel.
    { after: "agent_settled", ...failed, aborted: true, fromExtension: false },
    // Between the run's `agent_end` and `agent_settled`, for the failed run and the cut answer.
    {
      after: "agent_end",
      ...again,
      errorMessage:
        "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
    },
    {
      after: "agent_end",
      ...again,
      errorMessage: "Truncated response recovery failed after one compact-and-retry attempt.",
    },
  ]);
});

test("closing a conversation's extensions releases what providers keep for its session alone", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, "released");
  const host = startExtensionHost({
    prepared: preparedWith("resources"),
    // One worker, so both conversations' extensions share the providers' module state.
    maxWorkers: 1,
    workerOptions: { env: { ...process.env, RESOURCES_LOG: log } },
  });
  onTestFinished(() => host.close());
  const models = createModels();
  const registry = createRegistry();
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings }, context);
  onTestFinished(() => harness.close(context));
  const attach = async () => {
    const conversation = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      context,
    );
    const extensions = await host.attach(
      { harness, conversation, registry, models, cwd: dir },
      context,
    );
    return { conversation, extensions };
  };
  const closed = await attach();
  await attach();

  await closed.extensions.close();

  // Providers key what they keep by the conversation's provider session ID, which requests carry.
  const provider = await harness.snapshot(ProviderDoc, closed.conversation.id, context);
  const released = await readFile(log, "utf8").catch(() => "");
  expect(released.split("\n").filter(Boolean)).toEqual([provider?.sessionId]);
});

test("a system prompt an extension returns adds to the app's in every request of the run, and cannot replace it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const errors: string[] = [];
  const host = startExtensionHost({
    prepared: preparedWith("system-prompt.ts"),
    onError: (error) => errors.push(error.message),
  });
  onTestFinished(() => host.close());

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const requests: (readonly Message[])[] = [];
  faux.setResponses([
    (request) => {
      requests.push(request.messages);
      return fauxAssistantMessage([fauxToolCall("stock", {})], { stopReason: "toolUse" });
    },
    (request) => {
      requests.push(request.messages);
      return fauxAssistantMessage([fauxText("Done.")]);
    },
    (request) => {
      requests.push(request.messages);
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ]);
  const stock = defineTool({
    name: "stock",
    description: "List the stock",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ output: [{ type: "text", text: "milk" }] }),
  });
  const registry = createRegistry();
  const app = defineExtension({ name: "app", tools: [stock] });
  registry.install(app);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, settings: { extensions: [app] } },
    context,
  );
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: {
      model: { provider: model.provider, modelId: model.id },
      instructions: "You keep a shop.",
    },
  });
  await host.attach({ harness, conversation, registry, models, cwd: dir }, context);

  await (await conversation.submit({ type: "input", content: "hi" }, context)).wait(context);
  expect(errors).toEqual([]);
  await (await conversation.submit({ type: "input", content: "replace" }, context)).wait(context);

  // The app's own prompt and what the handlers add, with nothing of Pi's coding prompt. The
  // replacement takes nothing away.
  const prompt = [
    "<instructions>\nYou keep a shop.\n</instructions>",
    "<rules>\n- Be kind.\n</rules>",
    "<addendum>\nThe user likes milk.\n\nThe shop opens at nine.\n</addendum>",
  ].join("\n\n");
  expect(requests.map(getCurrentSystemPrompt)).toEqual([prompt, prompt, prompt]);
  expect(errors).toEqual([expect.stringContaining("Ignored the returned systemPrompt")]);
});

test("a run's prompt additions reach its later rounds after the host restarts", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const prepared = preparedWith("lifecycle");
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  let last: readonly Message[] = [];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("pause", {})], { stopReason: "toolUse" }),
    (request) => {
      last = request.messages;
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ]);
  // A tool that waits until the process stops the first time, then returns.
  const paused = Promise.withResolvers<void>();
  let restarted = false;
  const pause = defineTool({
    name: "pause",
    description: "Wait",
    parameters: { type: "object", properties: {} },
    replay: "safe",
    async execute(_args, _api, call) {
      if (restarted) return { output: [{ type: "text", text: "ok" }] };
      paused.resolve();
      return awaitWithContext(new Promise<never>(() => {}), call);
    },
  });
  const start = async () => {
    const registry = createRegistry();
    const app = defineExtension({ name: "app", tools: [pause] });
    registry.install(app);
    const host = startExtensionHost({ prepared });
    const storage = await openNodeSqliteStorage(path.join(dir, "session.db"));
    const harness = await Harness.open(
      storage,
      { models, registry, settings: { extensions: [app] } },
      context,
    );
    const conversation = await harness.root(context, {
      agent: { model: { provider: model.provider, modelId: model.id } },
    });
    await host.attach({ harness, conversation, registry, models, cwd: dir }, context);
    return { host, harness, conversation };
  };

  const before = await start();
  const submission = await before.conversation.submit({ type: "input", content: "hi" }, context);
  await paused.promise;
  await before.harness.close(context);
  await before.host.close();
  restarted = true;
  const after = await start();
  onTestFinished(() => after.harness.close(context));
  onTestFinished(() => after.host.close());
  await (await after.harness.submission(submission.id, context))?.wait(context);

  const system = last.find((message) => message.role === "system");
  expect(Object.values(system?.role === "system" ? (system.sections ?? {}) : {})).toContain(
    "<notes>\nAnswer in French.\n</notes>",
  );
});

test("a run that fails or is aborted ends for the extensions with its error, and one continued after it starts and ends as a run of its own", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith("run-ends.ts"),
  });
  onTestFinished(() => host.close());

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const requested = Promise.withResolvers<void>();
  faux.setResponses([
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid_request: bad" }),
    fauxAssistantMessage([fauxText("Done.")]),
    // A failure pi-durable retries, whose retry does not answer until the run is aborted.
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Unavailable" }),
    async (_request, options) => {
      requested.resolve();
      await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve));
      return fauxAssistantMessage([], { stopReason: "aborted" });
    },
  ]);
  const registry = createRegistry();
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      settings: { ...settings, retry: { enabled: true, maxRetries: 3, baseDelayMs: 0 } },
    },
    context,
  );
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const extensions = await host.attach(
    { harness, conversation, registry, models, cwd: dir },
    context,
  );
  const submit = async (content: string) =>
    conversation.submit({ type: "input", content }, context);

  await (await submit("fail")).wait(context);
  await (await conversation.submit({ type: "continue" }, context)).wait(context);
  await submit("hang");
  await requested.promise;
  await conversation.abort(context);
  await extensions.close();

  const {
    items: [saved],
  } = await conversation.entries({ order: "descending" }, 1, undefined, context);
  expect(saved).toMatchObject({
    kind: "piext.runs",
    data: [
      "start",
      "end: fail, invalid_request: bad",
      "settled",
      "start",
      "end: stop",
      "settled",
      "start",
      "end: hang, 503 Unavailable, aborted",
      "settled, aborted",
    ],
  });
});

test("an extension sends the agent back to work from agent_before_settle, and the caller's wait ends with the run", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const errors: string[] = [];
  const host = startExtensionHost({
    prepared: preparedWith("settle.ts"),
    onError: (error) => errors.push(error.message),
  });
  onTestFinished(() => host.close());
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const asked: unknown[] = [];
  const reply = (text: string) => (request: { messages: readonly Message[] }) => {
    asked.push(request.messages.flatMap((each) => (each.role === "user" ? [each.content] : [])));
    return fauxAssistantMessage([fauxText(text)]);
  };
  faux.setResponses([reply("Done."), reply("The tests passed."), reply("Done.")]);
  const registry = createRegistry();
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings }, context);
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const extensions = await host.attach(
    { harness, conversation, registry, models, cwd: dir },
    context,
  );
  const ask = async (content: string) =>
    (await conversation.submit({ type: "input", content }, context)).wait(context);

  const settled = await ask("Fix the bug.");
  // The second answer, as the first did not stand.
  const answer = settled.status === "done" && "answer" in settled ? settled.answer : undefined;
  const { items: answered } = await conversation.entries(
    { order: "ascending", ...(answer !== undefined && { minEntryId: answer }) },
    1,
    undefined,
    context,
  );
  expect(answered[0]?.model).toMatchObject([
    { content: [{ type: "text", text: "The tests passed." }] },
  ]);
  // Its extension returns a compaction, which is reported, and the answer stands.
  await ask("compact");
  await extensions.close();

  expect(asked.slice(0, 2)).toEqual([
    ["Fix the bug."],
    ["Fix the bug.", "Run the tests.", "Continue."],
  ]);
  expect(asked).toHaveLength(3);
  expect(errors).toEqual([expect.stringContaining("A compaction entry is not supported")]);
  const { items } = await conversation.entries({ order: "descending" }, 1, undefined, context);
  expect(items[0]?.data).toEqual({
    seen: [
      "start",
      "end: 2",
      "settle: completed, assistant",
      "start",
      expect.stringMatching(/^end: /),
      "settle: completed, assistant",
      "settled",
      "start",
      "end: 2",
      "settle: completed, assistant",
      "settled",
    ],
    shown: [{ customType: "check", content: "Run the tests." }],
  });
});

test.each([
  ["the app restarts", "hold"],
  ["the extension's worker exits", "exit"],
])(
  "an answer is checked again, not asked for again, when %s during its check",
  async (_when, mode) => {
    const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    faux.setResponses([
      fauxAssistantMessage([fauxText("Done.")]),
      fauxAssistantMessage([fauxText("The tests passed.")]),
    ]);
    const start = async () => {
      const registry = createRegistry();
      const host = startExtensionHost({
        prepared: preparedWith("settle.ts"),
        onWorkerExit: () => {},
      });
      const storage = await openNodeSqliteStorage(path.join(dir, "session.db"));
      const harness = await Harness.open(storage, { models, registry, settings }, context);
      const conversation = await harness.root(context, {
        agent: { model: { provider: model.provider, modelId: model.id } },
      });
      await host.attach({ harness, conversation, registry, models, cwd: dir }, context);
      return { host, harness, conversation };
    };

    await writeFile(path.join(dir, mode), "");
    let after = await start();
    const submission = await after.conversation.submit({ type: "input", content: "hi" }, context);
    await expect.poll(async () => readdir(dir)).toContain("checking");
    if (mode === "hold") {
      await after.host.close();
      await after.harness.close(context);
      await rm(path.join(dir, mode));
      after = await start();
    }
    onTestFinished(() => after.harness.close(context));
    onTestFinished(() => after.host.close());
    await (await after.harness.submission(submission.id, context))?.wait(context);

    const { items } = await after.conversation.entries(
      { order: "ascending" },
      20,
      undefined,
      context,
    );
    const texts = items
      .flatMap((entry) => entry.model ?? [])
      .flatMap((message) => (message.role === "assistant" ? message.content : []));
    expect(texts).toEqual([fauxText("Done."), fauxText("The tests passed.")]);
  },
);

test("a run the application continues starts once for the extensions", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith("lifecycle"),
  });
  onTestFinished(() => host.close());

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  let last: readonly Message[] = [];
  faux.setResponses([
    fauxAssistantMessage([fauxText("Done.")]),
    fauxAssistantMessage([fauxToolCall("events", {})], { stopReason: "toolUse" }),
    (request) => {
      last = request.messages;
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ]);
  const registry = createRegistry();
  // An application's own extension that continues the run once after its first answer.
  let continued = false;
  const keepGoing = defineExtension({
    name: "keep-going",
    hooks: [
      hook(GenerationTask, {
        onYield: () => {
          if (continued) return undefined;
          continued = true;
          return { kind: "continue", continue: "Keep going." };
        },
      }),
    ],
  });
  registry.install(keepGoing);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, settings: { extensions: [keepGoing] } },
    context,
  );
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const extensions = await host.attach(
    { harness, conversation, registry, models, cwd: dir },
    context,
  );

  await (await conversation.submit({ type: "input", content: "hi" }, context)).wait(context);

  const events = toolResults(last)[0]?.text.split(", ") ?? [];
  expect(events.filter((event) => event.startsWith("before_agent_start"))).toEqual([
    "before_agent_start hi",
  ]);
  expect(events.filter((event) => event === "agent_start")).toHaveLength(1);
  expect(events.filter((event) => event === "turn_start")).toHaveLength(2);
  await extensions.close();
});

test("extensions read the flag values given to attach, and an unknown one is reported", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith("worker"),
  });
  onTestFinished(() => host.close());

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  let seen: readonly Message[] = [];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("greet", {})], { stopReason: "toolUse" }),
    (request) => {
      seen = request.messages;
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ]);
  const registry = createRegistry();
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings }, context);
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const extensions = await host.attach(
    {
      harness,
      conversation,
      registry,
      models,
      cwd: dir,
      flags: { greeting: "bonjour", greting: "salut" },
    },
    context,
  );
  expect(extensions.errors).toEqual([{ source: "flags", message: "Unknown option: --greting" }]);
  await (await conversation.submit({ type: "input", content: "hi" }, context)).wait(context);

  expect(toolResults(seen)).toEqual([{ tool: "greet", text: "bonjour", isError: false }]);
  await extensions.close();
});

test("attach stops waiting for extensions that never open once its context is cancelled", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = startExtensionHost({
    prepared: preparedWith("stuck"),
  });
  onTestFinished(() => host.close());

  const models = createModels();
  const registry = createRegistry();
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings }, context);
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {});
  const started = performance.now();
  const attaching = host.attach(
    { harness, conversation, registry, models, cwd: dir },
    withAbortSignal(AbortSignal.timeout(100), context),
  );

  // The caller's own deadline, well before the package's limit for stuck extensions.
  await expect(attaching).rejects.toMatchObject({ name: "TimeoutError" });
  expect(performance.now() - started).toBeLessThan(2_000);
});

/** A conversation with a fixture extension, by default `worker`, and a tool of the application's own, `echo`. */
async function workerConversation({
  extension = "worker",
  ...options
}: Pick<ExtensionHostOptions, "restart" | "workerOptions"> & { extension?: string } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const exits: ({ message: string } & WorkerExit)[] = [];
  const host = startExtensionHost({
    prepared: preparedWith(extension),
    ...options,
    onWorkerExit: (error, { reopened, lost }) =>
      exits.push({ message: error.message, reopened, lost }),
  });
  onTestFinished(() => host.close());

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const registry = createRegistry();
  const app = defineExtension({
    name: "app",
    tools: [
      defineTool({
        name: "echo",
        description: "Echo",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ output: [{ type: "text", text: "echoed" }] }),
      }),
    ],
  });
  registry.install(app);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, settings: { extensions: [app] } },
    context,
  );
  onTestFinished(() => harness.close(context));
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  // Why the conversation's extensions were lost, as its attacher hears it.
  const losses: string[] = [];
  const extensions = await host.attach(
    {
      harness,
      conversation,
      registry,
      models,
      cwd: dir,
      onLost: (error) => losses.push(error.message),
    },
    context,
  );
  onTestFinished(() => extensions.close());
  return { faux, conversation, extensions, exits, losses };
}

test("a conversation whose extension worker exited gets its extensions back on another", async () => {
  const { faux, conversation, exits, losses } = await workerConversation();
  let seen: readonly Message[] = [];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("crash", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("greet", {})], { stopReason: "toolUse" }),
    (request) => {
      seen = request.messages;
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ]);
  await (await conversation.submit({ type: "input", content: "hi" }, context)).wait(context);

  expect(toolResults(seen)).toEqual([
    { tool: "crash", text: expect.stringContaining("exited"), isError: true },
    { tool: "greet", text: "hello", isError: false },
  ]);
  expect(exits).toEqual([
    { message: expect.stringContaining("exited"), reopened: [conversation.id], lost: [] },
  ]);
  expect(losses).toEqual([]);
});

test("without restart, a conversation whose extension worker exited goes on with its other tools", async () => {
  const { faux, conversation, exits, losses } = await workerConversation({ restart: false });
  let seen: readonly Message[] = [];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("crash", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("greet", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("echo", {})], { stopReason: "toolUse" }),
    (request) => {
      seen = request.messages;
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ]);
  await (await conversation.submit({ type: "input", content: "hi" }, context)).wait(context);

  expect(toolResults(seen)).toEqual([
    { tool: "crash", text: expect.stringContaining("exited"), isError: true },
    { tool: "greet", text: expect.stringContaining("exited"), isError: true },
    { tool: "echo", text: "echoed", isError: false },
  ]);
  expect(exits).toEqual([
    { message: expect.stringContaining("exited"), reopened: [], lost: [conversation.id] },
  ]);
  expect(losses).toEqual([expect.stringContaining("exited")]);
});

test("a conversation whose extensions fail to load again is lost, and its gate blocks its tools", async () => {
  const marker = path.join(
    await mkdtemp(path.join(tmpdir(), "pi-durable-extension-adapter-")),
    "loaded",
  );
  onTestFinished(() => rm(path.dirname(marker), { recursive: true, force: true }));
  const { faux, conversation, extensions, exits, losses } = await workerConversation({
    extension: "gate",
    workerOptions: { env: { ...process.env, GATE_MARKER: marker } },
  });
  let seen: readonly Message[] = [];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("crash", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("echo", {})], { stopReason: "toolUse" }),
    (request) => {
      seen = request.messages;
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ]);
  await (await conversation.submit({ type: "input", content: "hi" }, context)).wait(context);

  expect(toolResults(seen)).toEqual([
    { tool: "crash", text: expect.stringContaining("exited"), isError: true },
    { tool: "echo", text: expect.stringContaining("blocking execution"), isError: true },
  ]);
  expect(exits).toEqual([
    { message: expect.stringContaining("exited"), reopened: [], lost: [conversation.id] },
  ]);
  expect(losses).toEqual([expect.stringContaining("exited")]);
  // The application goes on submitting: lost extensions run no `input` handlers.
  expect(await extensions.input("next")).toEqual({ action: "continue" });
});
