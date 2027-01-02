import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { workerData as startData } from "node:worker_threads";

import type {
  ExecOptions,
  ProviderConfig,
  SessionBeforeCompactEvent,
  SessionBoundaryDraft,
  SessionHeader,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { createBirpc } from "birpc";
import ensureError from "ensure-error";
import { deserializeError } from "serialize-error";
import { SyncMessagePort } from "sync-message-port";
import { Value } from "typebox/value";

import {
  toJson,
  unsupportedProviderFields,
  type Action,
  type BoundaryEntry,
  type ExtensionError,
  type HandlerError,
  type HostFunctions,
  type JournalMessage,
  ReadReply,
  type ReadRequest,
  type Reads,
  type Registrations,
  type ToolResult,
  type WorkerData,
  type WorkerFunctions,
} from "./protocol.ts";
import type {
  Instance,
  LoadedExtension,
  ModelRegistryFacade,
  ReadonlySessionManager,
} from "./runtime.ts";

// An extension worker: one instance of every extension per conversation it hosts, keyed by the
// host's route for that opening. Modules load once per worker; factories run per instance.

const workerData: WorkerData = startData;
const runtime: typeof import("./runtime.ts") = await import(pathToFileURL(workerData.runtime).href);
const extensions: LoadedExtension[] = [];
const loadErrors: ExtensionError[] = [];
for (const { source, path } of workerData.extensions) {
  try {
    const module: { default?: unknown } = await import(pathToFileURL(path).href);
    extensions.push({ source, path, factory: module.default });
  } catch (error) {
    loadErrors.push({ source, message: ensureError(error).message });
  }
}

/**
 * A conversation's extensions, with its tool calls by the model's call ID, which is unique only
 * within a conversation; they go when the conversation closes.
 */
interface Opened extends Instance {
  /** Pi's session ID for the instance, which providers key what they keep for the session by. */
  readonly sessionId: string;
  /** Aborted at close, after which the instance's writes are dropped. */
  readonly life: AbortController;
  readonly providerStreams: Map<string, NonNullable<ProviderConfig["streamSimple"]>>;
  /** Model requests the host can still cancel, by the host's request ID. */
  readonly providerRequests: Map<number, AbortController>;
  readonly running: Map<string, AbortController>;
  /** Calls whose `tool_execution_start` was emitted, with the arguments it gave. */
  readonly started: Map<string, unknown>;
  /** How long each finished call's `execute` took, in milliseconds, until `tool_execution_end`. */
  readonly durations: Map<string, number>;
  /** Prompts `sendUserMessage` is passing through the `input` handlers, which close waits for. */
  readonly prompts: Set<Promise<void>>;
}

const instances = new Map<string, Opened>();
/**
 * The instance that releases each session's resources at its close, by session ID: the latest one
 * whose opening started. An earlier instance of the same conversation can still be open here, its
 * close past the host's time limit, as when a shutdown handler hangs, or still loading, its
 * opening given up on; the host has let go of it, and what providers keep for the session is the
 * latest instance's.
 */
const releasing = new Map<string, string>();
type AgentMessages = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"];

const journal = new SyncMessagePort(workerData.journal);
let nextExec = 0;

/** Sends `action` on the journal channel, ahead of any read that follows it. */
function act(key: string, action: Action) {
  // What the host writes to the journal must be JSON; a value that is not, such as a BigInt,
  // throws in the extension's own call, as Pi's session file makes it.
  JSON.stringify(action);
  const message: JournalMessage = { type: "act", key, action };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker port, not a window
  journal.postMessage(message);
}

/**
 * Reads from the host, blocking this worker until it answers. The reply is the host's own answer to
 * `method`, so it is typed as that, as birpc types its replies.
 */
function read<M extends keyof Reads>(
  key: string,
  method: M,
  ...args: Parameters<Reads[M]>
): ReturnType<Reads[M]> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the host's answer to `method`, as above
  return journalRequest<M>({ type: "read", key, method, args }) as ReturnType<Reads[M]>;
}

/** Registrations and reads wait for a reply, so either succeeds or throws inside the Pi call. */
function journalRequest<M extends keyof Reads>(
  message: Exclude<JournalMessage, { type: "act" | "read" }> | ReadRequest<M>,
): unknown {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker port, not a window
  journal.postMessage(message);
  // The next message is the answer to this read (`ReadReply`).
  const reply = journal.receiveMessage();
  if (!Value.Check(ReadReply, reply)) throw new Error("The host's reply is not a ReadReply");
  if (reply.type === "error") throw deserializeError(reply.error);
  return reply.value;
}

function instanceFor(key: string): Opened {
  const found = instances.get(key);
  if (!found) throw new Error(`No extensions are open for conversation ${key}`);
  return found;
}

function runnerFor(key: string) {
  return instanceFor(key).runner;
}

function registrations(instance: Instance): Registrations {
  return {
    tools: instance.runner.getAllRegisteredTools().map(({ definition }) => ({
      name: definition.name,
      description: definition.description,
      // Structured cloning keeps the JSON Schema and drops TypeBox's symbol-keyed markers.
      parameters: definition.parameters,
      prepareArguments: definition.prepareArguments !== undefined,
      executionMode: definition.executionMode,
      exposure: definition.exposure,
      defaultActive: definition.defaultActive,
      promptSnippet: promptSnippet(definition.promptSnippet),
      promptGuidelines: [
        ...new Set((definition.promptGuidelines ?? []).map((each) => each.trim()).filter(Boolean)),
      ],
    })),
    events: instance.events(),
  };
}

const functions: WorkerFunctions = {
  async open(key, sessionId, cwd, flags) {
    // Before loading, so an earlier opening that finishes later does not take it back.
    releasing.set(sessionId, key);
    const life = new AbortController();
    // A write after close, such as a timer's message, is dropped rather than thrown, which would
    // end the worker with every other conversation on it. A later instance of the same conversation
    // has a key of its own, so this one's late writes, past the host's time limit, find none.
    const send = (action: Action) => {
      if (!life.signal.aborted) act(key, action);
    };
    const prompts = new Set<Promise<void>>();
    const providerStreams: Opened["providerStreams"] = new Map();
    const opening = runtime.createInstance(extensions, {
      cwd,
      flags,
      registerProvider(name, config) {
        life.signal.throwIfAborted();
        // Refused before anything registers. refreshModels in particular: Pi calls it right after each
        // registration and when the app refreshes, and the adapter does not bridge those calls to the
        // worker, so dropping it silently would leave a provider that discovers its models with none.
        for (const field of unsupportedProviderFields) {
          if (config[field] !== undefined)
            throw new Error(
              `registerProvider: ${field} is not supported by pi-durable-extension-adapter`,
            );
        }
        const { streamSimple, ...settings } = config;
        if (streamSimple !== undefined && typeof streamSimple !== "function")
          throw new TypeError("registerProvider: streamSimple must be a function");
        journalRequest({
          type: "registerProvider",
          key,
          name,
          config: settings,
          customStream: !!streamSimple,
        });
        // Pi merges defined fields on re-registration. A settings-only change keeps the handler.
        if (streamSimple) providerStreams.set(name, streamSimple);
      },
      unregisterProvider(name) {
        life.signal.throwIfAborted();
        journalRequest({ type: "unregisterProvider", key, name });
        providerStreams.delete(name);
      },
      actions: {
        sendMessage: (...args) => send({ type: "sendMessage", args }),
        sendUserMessage: (content, options) => {
          if (life.signal.aborted) return;
          // A failure is reported, as Pi reports a failed `sendUserMessage` (`agent-session.js`),
          // rather than left unhandled, which would end the worker with every conversation on it.
          // One after the host let go of the instance has no one to report to and is dropped.
          const sent = prompt(key, content, options, send).catch((error: unknown) => {
            const failure = ensureError(error);
            void host.error(key, {
              source: "<runtime>",
              event: "send_user_message",
              message: failure.message,
              ...(failure.stack !== undefined && { stack: failure.stack }),
            });
          });
          prompts.add(sent);
          void sent.finally(() => prompts.delete(sent));
        },
        appendUsage() {
          throw new Error("pi.appendUsage is not supported by pi-durable-extension-adapter");
        },
        appendEntry: (customType, data) => send({ type: "appendEntry", customType, data }),
        setSessionName: (name) => send({ type: "setSessionName", name }),
        getSessionName: () => undefined,
        setLabel: (entryId, label) => send({ type: "setLabel", entryId, label }),
        getActiveTools: () => {
          act(key, { type: "registrations", registrations: registrations(instanceFor(key)) });
          return read(key, "getActiveTools");
        },
        getAllTools: () => allTools(key),
        getSettings: () => ({}),
        setActiveTools: (names) => {
          if (life.signal.aborted) return;
          act(key, {
            type: "setActiveTools",
            names,
            registrations: registrations(instanceFor(key)),
          });
        },
        getCommands: () => [],
        setModel: async (model) => {
          const previousModel = read(key, "getModel");
          if (!(await host.setModel(key, model))) return false;
          await runnerFor(key).emit({ type: "model_select", model, previousModel, source: "set" });
          return true;
        },
        getThinkingLevel: () => read(key, "getThinkingLevel"),
        setThinkingLevel: (level) => {
          const previousLevel = read(key, "getThinkingLevel");
          send({ type: "setThinkingLevel", level });
          if (level === previousLevel) return;
          void runnerFor(key).emit({ type: "thinking_level_select", level, previousLevel });
        },
      },
      context: {
        getModel: () => read(key, "getModel"),
        getScopedModels: () => [],
        isIdle: () => read(key, "isIdle"),
        isProjectTrusted: () => true,
        getSignal: () => undefined,
        abort: () => send({ type: "abort" }),
        hasPendingMessages: () => false,
        shutdown: () => send({ type: "shutdown" }),
        getContextUsage: () => read(key, "getContextUsage"),
        compact: (options) => send({ type: "compact", instructions: options?.customInstructions }),
        getSystemPrompt: () => "",
      },
      sessionManager: sessionManager(key, sessionId, cwd),
      modelRegistry: modelRegistry(key),
      exec: (command, args, options) => exec(key, command, args, options),
      changed: () => host.changed(key),
      error: (error) => host.error(key, error),
    });
    // An opening that fails releases the session now: an earlier instance still here is one the
    // host let go of, whose close passed its time limit and may never end.
    void opening.catch(() => {
      for (const failure of releaseSessionResources(key, sessionId)) void host.error(key, failure);
    });
    const instance = await opening;
    instances.set(key, {
      ...instance,
      sessionId,
      life,
      providerStreams,
      providerRequests: new Map(),
      running: new Map(),
      started: new Map(),
      durations: new Map(),
      prompts,
    });
    return {
      ...registrations(instance),
      errors: [...loadErrors, ...instance.errors],
      loaded: instance.loaded,
    };
  },
  registrations: (key) => registrations(instanceFor(key)),
  async streamProvider(key, name, request, model, context, options) {
    const { providerStreams, providerRequests } = instanceFor(key);
    // Before anything that waits, so a cancel the host sends after this call finds it.
    const controller = new AbortController();
    providerRequests.set(request, controller);
    let waiting = false;
    try {
      const streamSimple = providerStreams.get(name);
      if (!streamSimple)
        throw new Error(`No stream handler registered for provider ${name} in this conversation`);
      const { onPayload, onResponse, onProviderStreamEvent, ...settings } = options;
      const stream = streamSimple(model, context, {
        ...settings,
        signal: controller.signal,
        ...(onPayload && {
          onPayload: (...args) => host.providerPayload(request, ...args),
        }),
        ...(onResponse && {
          onResponse: (...args) => host.providerResponse(request, ...args),
        }),
        ...(onProviderStreamEvent && {
          onProviderStreamEvent: (...args) => host.providerStreamEvent(request, ...args),
        }),
      });
      for await (const event of stream) await host.providerEvent(request, event);
      const message = await stream.result();
      // Its provider may keep its query open for the tools' results, as pi-claude-bridge does.
      waiting = message.stopReason === "toolUse";
      return message;
    } finally {
      if (!waiting) providerRequests.delete(request);
    }
  },
  emit: (key, event) => runnerFor(key).emit(event),
  // In Pi's order: `tool_execution_start` with the arguments as the model sent them, before
  // `tool_call`, as a copy that `tool_call` handlers' edits leave alone; `tool_execution_end` with the result `tool_result` handlers made.
  async toolCall(key, event) {
    const { runner, started } = instanceFor(key);
    const args = structuredClone(event.input);
    started.set(event.toolCallId, args);
    await runner.emit({
      type: "tool_execution_start",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args,
    });
    const result = await runner.emitToolCall(event);
    return { result, input: event.input };
  },
  async toolResult(key, event) {
    const { runner, started, durations } = instanceFor(key);
    const id = event.toolCallId;
    // A call pi-durable rejected before its hooks, an unknown tool or invalid arguments, had no
    // `tool_call`; Pi starts every call, those too.
    if (!started.delete(id)) {
      await runner.emit({
        type: "tool_execution_start",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.input,
      });
    }
    const changed = await runner.emitToolResult(event);
    const durationMs = durations.get(id);
    durations.delete(id);
    await runner.emit({
      type: "tool_execution_end",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      // Pi's runner returns every field when a handler changes any, `details: null` included.
      result: changed
        ? { content: changed.content ?? event.content, details: changed.details }
        : { content: event.content, details: event.details },
      isError: changed?.isError ?? event.isError,
      ...(durationMs !== undefined && { durationMs }),
    });
    return changed;
  },
  context: async (key, messages) =>
    runtime.convertToLlm(await runnerFor(key).emitContext(messages)),
  providerRequest: (key, payload) => runnerFor(key).emitBeforeProviderRequest(payload),
  input: (key, ...args) => runnerFor(key).emitInput(...args),
  async agentStart(key, trigger, cwd, activeTools, systemPrompt) {
    const runner = runnerFor(key);
    const selectedTools = [...activeTools];
    const started = await runner.emitBeforeAgentStart(trigger, {
      cwd,
      selectedTools,
      // Handlers add to the prompt they are shown and return it whole, see `addingToPrompt`. Pi takes
      // an empty one as none and shows its own coding prompt instead. Not as `forceSystemPrompt`,
      // which extensions read as another one having replaced the prompt.
      customPrompt: systemPrompt || "\n",
    });
    const options = started.systemPromptOptions;
    const sections = promptSections(options, (name) =>
      // Pi fails the run before `agent_start`; a request's hook cannot, so the section is left out.
      host.error(key, {
        source: "before_agent_start",
        event: "before_agent_start",
        message: `Invalid system prompt section name: ${name}`,
      }),
    );
    await runner.emit({ type: "agent_start" });
    const edited = !isDeepStrictEqual(options.selectedTools, selectedTools);
    return {
      messages: started.messages,
      sections,
      // With the tools as they are now, which a handler may have just registered.
      ...(edited && {
        selection: { names: options.selectedTools, registrations: registrations(instanceFor(key)) },
      }),
    };
  },
  async messageEnd(key, message) {
    await runnerFor(key).emitMessageEnd({ type: "message_end", message });
  },
  async turnEnd(key, event) {
    await runnerFor(key).emitBoundary(event, () => ({
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: [],
      canContinue: false,
    }));
  },
  async beforeSettle(key) {
    const runner = runnerFor(key);
    // As Pi's `_buildBoundaryContext`: the session with what the handlers added so far. Pi's runner
    // reports what throws here against the handler that added it, and leaves its additions out.
    const preview = (entries: readonly SessionBoundaryDraft[]) => {
      const { cwd, sessionManager: current } = runner.createContext();
      const header = current.getHeader();
      const session = runtime.SessionManager.inMemory(cwd, undefined, [
        ...(header ? [header] : []),
        ...current.getBranch(),
      ]);
      for (const entry of entries.map(supportedEntry)) {
        if (entry.type === "custom") session.appendCustomEntry(entry.customType, entry.data);
        else {
          const { customType, content, display, details } = entry;
          session.appendCustomMessageEntry(customType, content, display, details);
        }
      }
      const { entries: contextEntries, messages: contextMessages } =
        session.buildSessionProjection();
      const llmMessages = runtime.convertToLlm(contextMessages);
      return {
        contextEntries,
        contextMessages,
        llmMessages,
        pendingMessages: [],
        canContinue: llmMessages.at(-1)?.role === "user",
      };
    };
    const settled = await runner.emitBoundary(
      { type: "agent_before_settle", outcome: "completed" },
      preview,
    );
    if (settled.continue && !settled.context.canContinue) {
      // As Pi reports it, and ends the run.
      void host.error(key, {
        source: "<boundary>",
        event: "agent_before_settle",
        message: "agent_before_settle requested continuation without runnable model context",
      });
    }
    return {
      entries: settled.entries.map(supportedEntry),
      continues: settled.continue && settled.context.canContinue,
    };
  },
  async beforeCompact(key, compaction) {
    const { reason, instructions, firstKept, messages, entries, tokensBefore, willRetry } =
      compaction;
    const result = await runnerFor(key).emit({
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: firstKept,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pi-durable's messages, which Pi's agent messages include
        messagesToSummarize: messages as AgentMessages,
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore,
        fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        settings: runtime.DEFAULT_COMPACTION_SETTINGS,
      },
      branchEntries: [...entries],
      customInstructions: instructions,
      reason,
      willRetry,
      signal: new AbortController().signal,
    });
    if (result?.cancel) return { decline: true };
    if (!result?.compaction) return undefined;
    // pi-durable keeps its own first kept entry, and places the summary alone. What else the
    // compaction carries is stored as JSON, so it crosses as JSON: a value the reply cannot copy,
    // such as a URL, would end the worker. One JSON cannot hold, such as a BigInt, is left out
    // and reported, and the summary is placed without it.
    const { summary, tokensBefore: before } = result.compaction;
    const json = (field: "details" | "usage") => {
      try {
        const value = toJson(result.compaction?.[field]);
        return value === undefined ? {} : { [field]: value };
      } catch (error) {
        // An Error is reported as it is: ensure-error assigns to its cause, which throws on a
        // frozen one.
        const failure = error instanceof Error ? error : ensureError(error);
        void host.error(key, {
          source: "<runtime>",
          event: "session_before_compact",
          message: failure.message,
          ...(failure.stack !== undefined && { stack: failure.stack }),
        });
        return {};
      }
    };
    return { summary, tokensBefore: before, ...json("details"), ...json("usage") };
  },
  async executeTool(key, callId, name, args) {
    const instance = instanceFor(key);
    const { runner } = instance;
    const definition = runner.getToolDefinition(name);
    // The registry offers every attached conversation's tools; this conversation's own decide.
    if (!definition || definition.exposure === "hidden") {
      throw new Error(`Tool ${name} is not registered in this conversation`);
    }
    const controller = new AbortController();
    const { running, durations, started } = instance;
    running.set(callId, controller);
    const begun = performance.now();
    // As Pi's agent loop does: each partial result is a `tool_execution_update`, until `execute`
    // settles, and the result waits for the handlers. pi-durable records only text a tool streams,
    // which Pi's partial results are not, so they reach extensions alone.
    const updates: Promise<unknown>[] = [];
    let updating = true;
    try {
      const params = definition.prepareArguments ? definition.prepareArguments(args) : args;
      const result = await definition.execute(
        callId,
        params,
        controller.signal,
        (partialResult) => {
          if (!updating) return;
          updates.push(
            runner.emit({
              type: "tool_execution_update",
              toolCallId: callId,
              toolName: name,
              // The model's arguments, as Pi gives them: those `tool_execution_start` gave, or,
              // with no one listening to it or `tool_call`, the arguments the tool runs with.
              args: started.get(callId) ?? args,
              partialResult,
            }),
          );
        },
        runner.createToolContext(callId, controller.signal),
      );
      return toolResult(result);
    } finally {
      updating = false;
      running.delete(callId);
      // For `tool_execution_end`, which the host asks for after the result, when someone listens;
      // whole milliseconds, as Pi gives them.
      if (instance.events().includes("tool_execution_end")) {
        durations.set(callId, Math.round(performance.now() - begun));
      }
      await Promise.all(updates);
    }
  },
  cancelTool(key, callId) {
    instances.get(key)?.running.get(callId)?.abort();
  },
  cancelProvider(request, reason) {
    // The host numbers requests across the worker, so one instance at most has this one.
    for (const { providerRequests } of instances.values()) {
      const controller = providerRequests.get(request);
      if (!controller) continue;
      providerRequests.delete(request);
      controller.abort(deserializeError(reason));
      return;
    }
  },
  async close(key) {
    const found = instances.get(key);
    if (!found) return;
    // The instance stays open while its shutdown handlers run, which may still read and act.
    try {
      await found.runner.emit({ type: "session_shutdown", reason: "quit" });
      // A prompt they sent is kept too, once the `input` handlers are done with it.
      await Promise.allSettled(found.prompts);
      // What the handlers wrote travels on the journal channel, not with this reply. A read there
      // returns once the host has done those writes, so the host's close finds them done.
      read(key, "flush");
    } finally {
      instances.delete(key);
      found.life.abort();
      for (const controller of found.providerRequests.values()) controller.abort();
      found.providerRequests.clear();
      for (const failure of releaseSessionResources(key, found.sessionId)) {
        void host.error(key, failure);
      }
    }
  },
  releaseSessionResources,
};

/**
 * Releases what providers keep in this worker for the session, such as an open connection, as Pi's
 * `AgentSession.dispose` does after `session_shutdown`, when this instance is the one `releasing`
 * names, and returns what failed. The host's own pi-ai is pi-durable's, which releases its provider
 * sessions when the Harness closes.
 */
function releaseSessionResources(key: string, sessionId: string): HandlerError[] {
  if (releasing.get(sessionId) !== key) return [];
  releasing.delete(sessionId);
  try {
    runtime.cleanupSessionResources(sessionId);
    return [];
  } catch (error) {
    // pi-ai runs every cleanup and throws the failures together. An Error is reported as it is:
    // ensure-error assigns to its cause, which throws on a frozen one.
    const failures: unknown[] = error instanceof AggregateError ? error.errors : [error];
    return failures.map((each) => {
      const failure = each instanceof Error ? each : ensureError(each);
      return {
        source: "<runtime>",
        event: "cleanup_session_resources",
        message: failure.message,
        ...(failure.stack !== undefined && { stack: failure.stack }),
      };
    });
  }
}

/**
 * An extension's prompt, through the `input` handlers first, as Pi's `sendUserMessage` sends it
 * through `prompt` with source `"extension"`: text parts joined by line breaks, images apart, and
 * the delivery told to handlers only while a run is under way.
 */
async function prompt(
  key: string,
  content: SendUserMessageArgs[0],
  options: SendUserMessageArgs[1],
  send: (action: Action) => void,
) {
  const text =
    typeof content === "string"
      ? content
      : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const images = typeof content === "string" ? [] : content.filter((part) => part.type === "image");
  const delivery = options?.deliverAs && !read(key, "isIdle") ? options.deliverAs : undefined;
  let result: Awaited<ReturnType<Instance["runner"]["emitInput"]>>;
  try {
    result = await runnerFor(key).emitInput(
      text,
      images.length > 0 ? images : undefined,
      "extension",
      delivery,
    );
  } catch {
    // The instance closed meanwhile; what it sends now is dropped, as any late action.
    return;
  }
  if (result.action === "handled") return;
  // The joined text and the images, as Pi submits them after its `input` handlers.
  const submitted = result.action === "continue" ? { text, images } : result;
  const sent = submitted.images?.length
    ? [{ type: "text" as const, text: submitted.text }, ...submitted.images]
    : submitted.text;
  send({ type: "sendUserMessage", args: [sent, options] });
}

type SendUserMessageArgs = Extract<Action, { type: "sendUserMessage" }>["args"];

/** A tool's snippet on one line, as Pi's `AgentSession` lists it; none when it is blank. */
function promptSnippet(text: string | undefined) {
  return text?.replaceAll(/\s+/g, " ").trim() || undefined;
}

/** The section names Pi accepts, as `core/system-prompt.js` checks them. */
const SECTION_NAME = /^[a-z][a-z0-9_-]*$/;

/**
 * What `before_agent_start` handlers added to the system prompt, rendered as Pi renders those
 * parts in `buildSystemPromptSections` (pi-coding-agent's `core/system-prompt.js`): their
 * guidelines, trimmed and once each, as Pi adds them to its rules; the appended text as the
 * addendum; then their own sections, whose names Pi checks, `invalid` getting each it rejects. That
 * function is not called: it builds Pi's whole prompt, and either puts its own default rules among
 * the guidelines or, for a custom prompt, leaves the guidelines out.
 */
function promptSections(
  options: {
    promptGuidelines: string[];
    appendSystemPrompt: string;
    sections: Record<string, string>;
  },
  invalid: (name: string) => void,
): Record<string, string> {
  const sections: Record<string, string> = {};
  // Rendered as Pi renders a section, and keyed apart from pi-durable's own sections, which the
  // same request carries: unprefixed, an extension's `rules` would replace pi-durable's.
  const tagged = (name: string, content: string) => {
    sections[`pi-extensions-${name}`] = `<${name}>\n${content}\n</${name}>`;
  };
  const guidelines = [
    ...new Set(options.promptGuidelines.map((each) => each.trim()).filter(Boolean)),
  ];
  if (guidelines.length > 0) tagged("rules", guidelines.map((each) => `- ${each}`).join("\n"));
  if (options.appendSystemPrompt) tagged("addendum", options.appendSystemPrompt);
  for (const [name, content] of Object.entries(options.sections)) {
    if (!SECTION_NAME.test(name) || name === "preamble") invalid(name);
    else if (content) tagged(name, content);
  }
  return sections;
}

/** The host's tools, and this conversation's extensions' own with the exposure they registered. */
function allTools(key: string): ToolInfo[] {
  const own = runnerFor(key)
    .getAllRegisteredTools()
    .map(({ definition, sourceInfo }) => ({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
      ...(definition.outputSchema && { outputSchema: definition.outputSchema }),
      exposure: definition.exposure ?? "direct",
      sourceInfo,
    }));
  const names = new Set(own.map((tool) => tool.name));
  return [...read(key, "getAllTools").filter((tool) => !names.has(tool.name)), ...own];
}

/** `pi.exec` through the host, which cancels the command when `options.signal` aborts. */
async function exec(
  key: string,
  command: string,
  args: string[],
  options: ExecOptions | undefined,
) {
  const { signal, ...rest } = options ?? {};
  const id = nextExec++;
  const cancel = () => void host.cancelExec(key, id);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const result = host.exec(key, id, command, args, rest);
    if (signal?.aborted) cancel();
    return await result;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function toolResult(result: {
  content: readonly unknown[];
  details?: unknown;
  isError?: boolean;
}): ToolResult {
  return {
    content: result.content,
    details: result.details,
    ...(result.isError === undefined ? {} : { isError: result.isError }),
  };
}

/** `entry`, unless it edits or compacts the context, which pi-durable takes no part of at a run's end. */
function supportedEntry(entry: SessionBoundaryDraft): BoundaryEntry {
  if (entry.type === "custom" || entry.type === "custom_message") return entry;
  throw new Error(`A ${entry.type} entry is not supported by pi-durable-extension-adapter`);
}

function sessionManager(key: string, sessionId: string, cwd: string): ReadonlySessionManager {
  // pi-durable gives a conversation a UUIDv7, as Pi does a session: its first 48 bits are when it
  // was made, in milliseconds.
  const started = Number.parseInt(sessionId.replaceAll("-", "").slice(0, 12), 16);
  const header: SessionHeader = {
    type: "session",
    version: runtime.CURRENT_SESSION_VERSION,
    id: sessionId,
    timestamp: new Date(started).toISOString(),
    cwd,
  };
  // What Pi works out from a session's entries, by a session of Pi's own that holds them now.
  const session = () =>
    runtime.SessionManager.inMemory(cwd, undefined, [header, ...read(key, "getEntries")]);
  return {
    getCwd: () => cwd,
    // As Pi gives it for a session it keeps in memory, which has no file either.
    getSessionDir: () => "",
    getSessionId: () => sessionId,
    getSessionFile: () => undefined,
    getHeader: () => header,
    getLeafId: () => read(key, "getLeafId"),
    getLeafEntry: () => session().getLeafEntry(),
    getEntry: (id) => read(key, "getEntry", id),
    getLabel: () => undefined,
    getBranch: (fromId) => read(key, "getBranch", fromId),
    buildContextEntries: () => session().buildContextEntries(),
    buildSessionProjection: () => session().buildSessionProjection(),
    getEntries: () => read(key, "getEntries"),
    getTree: () => session().getTree(),
    getSessionName: () => undefined,
  };
}

function modelRegistry(key: string): ModelRegistryFacade {
  const models = () => read(key, "getModels");
  const available = (model: { provider: string; id: string }) =>
    models().available.includes(`${model.provider}/${model.id}`);
  return {
    getProvider: (name) => read(key, "getProvider", name),
    find: (provider, modelId) =>
      models().models.find((m) => m.provider === provider && m.id === modelId),
    getAll: () => models().models,
    getAvailable: () => {
      const all = models();
      return all.models.filter((m) => all.available.includes(`${m.provider}/${m.id}`));
    },
    // The catalog holds chat models only, so an extension looking for another type finds none.
    findOfType: () => undefined,
    hasConfiguredAuth: available,
    getApiKeyAndHeaders: (model) => host.getApiKeyAndHeaders(key, model),
    getProviderAuth: (provider) => host.getProviderAuth(key, provider),
    getApiKeyForProvider: (provider) => host.getApiKeyForProvider(key, provider),
    getError: () => undefined,
  };
}

const host = createBirpc<HostFunctions, WorkerFunctions>(functions, {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker port, not a window
  post: (message) => workerData.rpc.postMessage(message),
  on: (handler) => workerData.rpc.on("message", handler),
  // No time limit: `exec` and model calls run as long as they need, and the host either answers or
  // ends this worker, and its calls with it.
  timeout: -1,
  // Notices that need no answer, so none is left waiting when the worker or the host goes.
  eventNames: ["changed", "cancelExec", "error", "providerEvent"],
  // A call to the host fails with the Error the host sent as serialize-error's copy. A failure of
  // this side, such as a closed channel, is an Error already, which deserializeError leaves as is.
  onRequest: async (request, next) => {
    try {
      await next(request);
    } catch (error) {
      throw deserializeError(error);
    }
  },
});
