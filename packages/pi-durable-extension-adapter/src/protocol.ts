import type { MessagePort } from "node:worker_threads";

import type { JsonValue } from "@earendil-works/chord/json";
import type {
  Api,
  ApiKeyCredential,
  AssistantMessage,
  AssistantMessageEvent,
  AuthCheck,
  AuthResult,
  Message,
  Model,
  ModelAuth,
  ModelsPublication,
  OAuthAuth,
  OAuthCredential,
  Provider,
  RefreshModelsContext,
  StreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  CompactionResult,
  ContextUsage,
  ExecOptions,
  ExecResult,
  ExtensionActions,
  ExtensionRunner,
  MessageEndEvent,
  ModelRegistry,
  ProviderConfig,
  SessionBoundaryDraft,
  SessionEntry,
  ToolInfo,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import ensureError from "ensure-error";
import { serializeError } from "serialize-error";
import Type, { type Static } from "typebox";

// What crosses between the host thread and an extension worker. Values only: functions stay in the
// worker behind names, and the host keeps the pi-durable APIs the worker's calls act on.

export type ThinkingLevel = ReturnType<ExtensionActions["getThinkingLevel"]>;

/** A tool an extension registered, as the host registers it with pi-durable. */
export interface ToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
  readonly prepareArguments: boolean;
  readonly executionMode: "parallel" | "sequential" | undefined;
  readonly exposure: "direct" | "model-only" | "codemode" | "deferred" | "hidden" | undefined;
  readonly defaultActive: boolean | undefined;
  /** What Pi lists for the tool among its prompt's tools while it is active, on one line. */
  readonly promptSnippet: string | undefined;
  /** What Pi adds to its prompt's rules while the tool is active, trimmed and once each. */
  readonly promptGuidelines: readonly string[];
}

/** What a conversation's extensions registered: their tools and the events they listen to. */
export interface Registrations {
  readonly tools: readonly ToolDescriptor[];
  readonly events: readonly string[];
}

export interface Opened extends Registrations {
  /**
   * Extensions that failed to load, and failures Pi caught while binding one that loaded, such as
   * a `registerProvider` it refused, which carry their event.
   */
  readonly errors: readonly (ExtensionError | HandlerError)[];
  /**
   * The extensions that loaded, by their module in the bundle, which is unique where a package's
   * source can hold several. Errors cannot tell this: an extension that loaded can report one too,
   * as for an unsupported `registerProvider`.
   */
  readonly loaded: readonly { readonly source: string; readonly path: string }[];
}

/** An extension that failed to load, with the reason. */
export interface ExtensionError {
  readonly source: string;
  readonly message: string;
}

/**
 * A handler that failed after its extension loaded, with what Pi's runner reports of it (its own
 * `ExtensionError`): the event it handled, and the error's stack when there is one.
 */
export interface HandlerError extends ExtensionError {
  readonly event: string;
  readonly stack?: string;
}

/** A tool's result, as Pi's tools return them. */
export interface ToolResult {
  readonly content: readonly unknown[];
  readonly details: unknown;
  readonly isError?: boolean;
}

type Runner = ExtensionRunner;

/**
 * The runner's dispatch methods, which the host calls with the events it builds from pi-durable's
 * hooks; each returns what Pi's runner returns, combined over every handler as Pi combines it.
 */
export interface DispatchFunctions {
  emit(key: string, event: Parameters<Runner["emit"]>[0]): Promise<unknown>;
  /** Also returns the call's input, which Pi's handlers change in place. */
  toolCall(
    key: string,
    event: Parameters<Runner["emitToolCall"]>[0],
  ): Promise<{ result: Awaited<ReturnType<Runner["emitToolCall"]>>; input: unknown }>;
  toolResult(
    key: string,
    event: Parameters<Runner["emitToolResult"]>[0],
  ): ReturnType<Runner["emitToolResult"]>;
  /** `context` handlers' messages, Pi's own kinds turned into model messages as Pi turns them. */
  context(key: string, messages: Parameters<Runner["emitContext"]>[0]): Promise<Message[]>;
  providerRequest(key: string, payload: unknown): Promise<unknown>;
  input(key: string, ...args: Parameters<Runner["emitInput"]>): ReturnType<Runner["emitInput"]>;
  /**
   * Starts a run as Pi's agent does: `before_agent_start`, from a prompt options of `cwd`, the
   * offered tools and the request's own system prompt, then `agent_start`.
   */
  agentStart(
    key: string,
    trigger: AgentStartTrigger,
    cwd: string,
    activeTools: readonly string[],
    systemPrompt: string,
  ): Promise<AgentStarted>;
  messageEnd(key: string, message: MessageEndEvent["message"]): Promise<void>;
  /** `turn_end`, whose entries and continuation are not honoured. */
  turnEnd(
    key: string,
    event: Omit<TurnEndEvent, "entries" | "continue" | "context">,
  ): Promise<void>;
  /** `agent_before_settle` for the answer the conversation ends with. */
  beforeSettle(key: string): Promise<Settlement>;
  /** `session_before_compact`: whether a handler cancels it, or the compaction one wrote. */
  beforeCompact(key: string, compaction: Compaction): Promise<CompactDecision>;
}

/** What `agent_before_settle` handlers decide. */
export interface Settlement {
  /** What they add to the conversation. */
  readonly entries: readonly BoundaryEntry[];
  /** Whether they ask for the run to go on instead of ending with its answer. */
  readonly continues: boolean;
  /** Whether what they add gives the model something to answer. */
  readonly canContinue: boolean;
}

/** What handlers may add at a run's end: Pi's also take a context edit or a compaction. */
export type BoundaryEntry = Extract<SessionBoundaryDraft, { type: "custom" | "custom_message" }>;

/** What starts a run, as Pi's `before_agent_start` gets it. */
export type AgentStartTrigger = Parameters<Runner["emitBeforeAgentStart"]>[0];

/** What `before_agent_start` handlers return that the host applies. */
export interface AgentStarted {
  /** The messages they return, sent after the prompt. */
  readonly messages: Awaited<ReturnType<Runner["emitBeforeAgentStart"]>>["messages"];
  /**
   * What they add to the system prompt (`sections`, `appendSystemPrompt`, `promptGuidelines`, or a
   * returned `systemPrompt`), rendered as Pi renders those parts and keyed by section name.
   */
  readonly sections: Readonly<Record<string, string>>;
  /** The tools they selected, when they changed the selection, and the tools registered now. */
  readonly selection?: { readonly names: readonly string[]; readonly registrations: Registrations };
}

/** A compaction pi-durable is about to summarize. */
export interface Compaction {
  readonly reason: "manual" | "threshold" | "overflow";
  readonly instructions: string | undefined;
  /** The ID of the first entry kept. */
  readonly firstKept: string;
  /** The messages the summary replaces. */
  readonly messages: readonly unknown[];
  readonly entries: readonly SessionEntry[];
  /** How large the context is before the compaction. */
  readonly tokensBefore: number;
  /** Whether the request that overflowed is sent again after the compaction. */
  readonly willRetry: boolean;
}

/**
 * What `session_before_compact` handlers decided: to cancel, or a compaction of their own, of
 * which pi-durable places the summary and `session_compact` reports the rest.
 */
export type CompactDecision =
  | { readonly decline: true }
  | (Pick<CompactionResult, "summary" | "tokensBefore"> & {
      /** As JSON, as the worker stores what crosses (`toJson`). */
      readonly details?: JsonValue;
      /** Pi's `Usage`, as JSON. */
      readonly usage?: JsonValue;
    })
  | undefined;

/** A value as JSON, as pi-durable stores it: what does not survive JSON is dropped. */
export function toJson(value: unknown): JsonValue | undefined {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text);
}

/** Values for the flags extensions register, by name, as Pi's command line gives them. */
export type Flags = Readonly<Record<string, boolean | string>>;

/** Provider settings the adapter refuses: Pi calls their code on the host, but it lives in the worker. */
export const unsupportedProviderFields = [
  "oauth",
  "images",
  "classifiers",
  "getDefaultModelId",
] as const;

/** Pi composes these provider settings on the host. Executable implementations stay in the worker. */
export type ProviderSettings = Omit<
  ProviderConfig,
  "streamSimple" | "refreshModels" | (typeof unsupportedProviderFields)[number]
>;

/** The models a provider object lists, which Pi reads synchronously, as it last gave them. */
export interface ProviderModels {
  readonly chat: ReturnType<Provider["getModels"]>;
  /** Every type of model, when the object lists more than chat models. */
  readonly all?: ReturnType<NonNullable<Provider["getAllModels"]>>;
  readonly defaultId?: string;
}

/**
 * Parts of a provider object that never run in the worker. A copy of the app's provider, as an
 * extension makes to change how one of Pi's own streams, keeps the app's; another is refused.
 */
export const hostProviderParts = [
  "filterModels",
  "filterAllModels",
  "classify",
  "classifierApis",
  "generateImages",
  "imageApis",
  "fetchDeferred",
  "cancelDeferred",
] as const;

/** A provider an extension registered as an object, as values: its functions stay in the worker. */
export interface ProviderObject extends Pick<
  Provider,
  "id" | "name" | "baseUrl" | "headers" | "chatApis" | "refreshModelsAuth"
> {
  readonly models: ProviderModels;
  readonly apiKey?: { readonly name: string; readonly check: boolean; readonly login: boolean };
  readonly oauth?: Omit<OAuthAuth, "login" | "refresh" | "toAuth">;
  /** Whether it can refresh its models. */
  readonly refreshes: boolean;
  /** The parts it has that stay on the host. */
  readonly hostParts: readonly (typeof hostProviderParts)[number][];
}

/** What a refresh of a provider's models is given, without what the worker adds itself. */
export type ModelsRefresh = Omit<RefreshModelsContext, "publish" | "signal">;

/** The models a provider registered with settings lists after a refresh. */
export type RefreshedSettings = Awaited<ReturnType<NonNullable<ProviderConfig["refreshModels"]>>>;

type StreamHook = "onPayload" | "onResponse" | "onProviderStreamEvent";

/**
 * The host serves each requested hook over the same RPC channel, and cancels the request by its ID
 * (`cancelProvider`).
 */
export type WorkerStreamOptions = Omit<
  StreamOptions,
  StreamHook | "fetch" | "telemetry" | "signal"
> &
  Partial<Record<StreamHook, boolean>>;

/** What the worker serves to the host. */
export interface WorkerFunctions extends DispatchFunctions {
  /** `key` names this instance in later calls; `sessionId` is what `ctx.sessionManager` gives. */
  open(key: string, sessionId: string, cwd: string, flags: Flags): Promise<Opened>;
  registrations(key: string): Registrations;
  /**
   * Streams a model request through the instance's provider. `request` is unique on the worker
   * and names it in the host's reverse calls and in `cancelProvider`. A request that asked for tools
   * stays cancellable after it returns, while its provider may wait for their results, until the
   * host cancels it or the instance closes.
   */
  streamProvider(
    key: string,
    name: string,
    request: number,
    kind: "stream" | "streamSimple",
    model: Model<Api>,
    context: TranscriptContext,
    options: WorkerStreamOptions,
  ): Promise<AssistantMessage>;
  /**
   * What Pi asks a provider object beside its streams. `request` names each as it does a model
   * request, for `cancelProvider` and for what the object asks back (`providerEnv`,
   * `providerFileExists`, `publishProviderModels`).
   */
  checkProviderKey(
    key: string,
    name: string,
    request: number,
    credential: ApiKeyCredential | undefined,
  ): Promise<AuthCheck | undefined>;
  resolveProviderKey(
    key: string,
    name: string,
    request: number,
    credential: ApiKeyCredential | undefined,
  ): Promise<AuthResult | undefined>;
  renewProviderSignIn(
    key: string,
    name: string,
    request: number,
    credential: OAuthCredential,
  ): Promise<OAuthCredential>;
  providerSignInAuth(key: string, name: string, credential: OAuthCredential): Promise<ModelAuth>;
  /** Its new models reach the host as it publishes them (`providerModels`). */
  refreshProviderObject(
    key: string,
    name: string,
    request: number,
    refresh: ModelsRefresh,
  ): Promise<void>;
  /** `refreshModels` of a provider registered with settings. */
  refreshProviderSettings(
    key: string,
    name: string,
    request: number,
    refresh: ModelsRefresh,
  ): Promise<RefreshedSettings>;
  executeTool(key: string, callId: string, name: string, args: unknown): Promise<ToolResult>;
  cancelTool(key: string, callId: string): void;
  /** Aborts the signal a model request's provider was given; a request already done is ignored. */
  cancelProvider(request: number, reason: unknown): void;
  close(key: string): Promise<void>;
  /**
   * Releases what providers keep for the session, when the opening `key` is the one to, and returns
   * what failed, which the host reports, having let go of the instance: after a close that passed
   * its time limit, or for an opening given up on that has no instance to close yet. A close that
   * released it already, or a later release, does nothing.
   */
  releaseSessionResources(key: string, sessionId: string): HandlerError[];
}

/**
 * The actions extensions take that the host carries out, and the registrations a read depends on.
 */
export type Action =
  | { readonly type: "sendMessage"; readonly args: Parameters<ExtensionActions["sendMessage"]> }
  | {
      readonly type: "sendUserMessage";
      readonly args: Parameters<ExtensionActions["sendUserMessage"]>;
    }
  | { readonly type: "appendEntry"; readonly customType: string; readonly data: unknown }
  | { readonly type: "setSessionName"; readonly name: string }
  | { readonly type: "setLabel"; readonly entryId: string; readonly label: string | undefined }
  | {
      readonly type: "setActiveTools";
      readonly names: readonly string[];
      /** The registrations as the action finds them, which include a tool registered just before. */
      readonly registrations: Registrations;
    }
  /**
   * The registrations, sent before `getActiveTools` so its answer includes a tool registered just
   * before, as Pi's does: the worker's notice of it travels on another channel.
   */
  | { readonly type: "registrations"; readonly registrations: Registrations }
  | { readonly type: "setThinkingLevel"; readonly level: ThinkingLevel }
  | { readonly type: "compact"; readonly instructions: string | undefined }
  | { readonly type: "abort" }
  | { readonly type: "shutdown" };

/** What the host serves to a worker, asynchronously. */
export interface HostFunctions {
  providerEvent(request: number, event: AssistantMessageEvent): void;
  providerPayload(
    request: number,
    ...args: Parameters<NonNullable<StreamOptions["onPayload"]>>
  ): Promise<unknown>;
  providerResponse(
    request: number,
    ...args: Parameters<NonNullable<StreamOptions["onResponse"]>>
  ): Promise<void>;
  providerStreamEvent(
    request: number,
    ...args: Parameters<NonNullable<StreamOptions["onProviderStreamEvent"]>>
  ): Promise<void>;
  /** The environment and files as the app's models see them, for a provider object's keys. */
  providerEnv(request: number, name: string): Promise<string | undefined>;
  providerFileExists(request: number, path: string): Promise<boolean>;
  /** Stores a refreshed catalog; whether the refresh is still the latest, so its models count. */
  publishProviderModels(
    request: number,
    publication: Omit<ModelsPublication, "update">,
  ): Promise<boolean>;
  /** The models a provider object lists once it has published others. */
  providerModels(request: number, models: ProviderModels): Promise<void>;
  setModel(key: string, model: Model<Api>): Promise<boolean>;
  /**
   * `pi.exec`; `id` names the command for `cancelExec`. An `AbortSignal` stays in its thread, so
   * either side cancels what it asked the other for by its ID, as with `cancelTool` and
   * `cancelProvider`.
   */
  exec(
    key: string,
    id: number,
    command: string,
    args: string[],
    options: Omit<ExecOptions, "signal"> | undefined,
  ): Promise<ExecResult>;
  cancelExec(key: string, id: number): void;
  getApiKeyAndHeaders(
    key: string,
    model: Model<Api>,
  ): ReturnType<ModelRegistry["getApiKeyAndHeaders"]>;
  getProviderAuth(key: string, provider: string): ReturnType<ModelRegistry["getProviderAuth"]>;
  getApiKeyForProvider(
    key: string,
    provider: string,
  ): ReturnType<ModelRegistry["getApiKeyForProvider"]>;
  changed(key: string): void;
  /** A handler of the conversation's extensions failed after loading. */
  error(key: string, error: HandlerError): void;
}

/**
 * What extensions read synchronously from the host, which the worker waits for: the conversation's
 * history as `ctx.sessionManager` gives it, and its current agent and models.
 */
export interface Reads {
  getEntries(): SessionEntry[];
  getEntry(id: string): SessionEntry | undefined;
  getLeafId(): string | null;
  getModel(): Model<Api> | undefined;
  getContextUsage(): ContextUsage | undefined;
  getThinkingLevel(): ThinkingLevel;
  isIdle(): boolean;
  getActiveTools(): string[];
  getAllTools(): ToolInfo[];
  /** Public metadata for a provider. Credentials are read through the registry’s auth methods. */
  getProvider(name: string): Pick<Provider, "id" | "name" | "baseUrl"> | undefined;
  /** The models of the host's catalog, and which of them have credentials, as `provider/id`. */
  getModels(): { models: Model<Api>[]; available: string[] };
  /** Nothing, once the writes sent before it are done. */
  flush(): null;
}

export type ReadRequest<M extends keyof Reads = keyof Reads> = {
  readonly type: "read";
  readonly key: string;
  readonly method: M;
  readonly args: Parameters<Reads[M]>;
};

/**
 * What a worker sends on its journal channel, in order: actions that write to the conversation,
 * provider registrations, and reads; registrations and reads wait for an answer. So a read sees every
 * write an extension made before it, and a registration's failure reaches the extension's call.
 */
export type JournalMessage =
  | {
      readonly type: "registerProvider";
      readonly key: string;
      readonly name: string;
      readonly config: ProviderSettings;
      readonly customStream: boolean;
      /** The settings have `refreshModels`, which the worker serves. */
      readonly refreshes: boolean;
    }
  | {
      readonly type: "registerProviderObject";
      readonly key: string;
      readonly provider: ProviderObject;
    }
  | { readonly type: "unregisterProvider"; readonly key: string; readonly name: string }
  | { readonly type: "act"; readonly key: string; readonly action: Action }
  | { [M in keyof Reads]: ReadRequest<M> }[keyof Reads];

/**
 * The host's answer to a read. A worker waits on each read before it sends anything else, and
 * without a time limit; the host sends nothing else on this channel, and one answer to each read.
 * So the next message a worker receives is the answer to its read, and needs no ID to match it. A
 * time limit on the wait, or other messages from the host here, would need IDs: a late answer, or
 * another message, would be taken for the next read's answer.
 */
export const ReadReply = Type.Union([
  Type.Object({ type: Type.Literal("value"), value: Type.Unknown() }),
  Type.Object({ type: Type.Literal("error"), error: Type.Unknown() }),
]);
export type ReadReply = Static<typeof ReadReply>;

export interface WorkerData {
  /** The bundle's runtime module and extension modules, in load order. */
  readonly runtime: string;
  readonly extensions: readonly { readonly source: string; readonly path: string }[];
  /** The `SyncMessagePort` channel end for `JournalMessage`s. */
  readonly journal: MessagePort;
  /** The channel end for everything else. */
  readonly rpc: MessagePort;
}

/**
 * A failure as it can cross to the other thread, where `deserializeError` makes it an Error again:
 * serialize-error's copy, which keeps an error's own fields, such as `code`, and makes a value that
 * is not an error one, since birpc sends a falsy rejection as a success. When even that copy holds
 * what cannot be copied, or an error's own `toJSON` made it falsy, an error with its message, since
 * birpc answers nothing when its error reply cannot be posted.
 */
export function serializedFailure(failure: unknown): unknown {
  try {
    // The clone is what gets sent, so a getter cannot give the worker another value than checked.
    const copy: unknown = structuredClone(serializeError(failure));
    if (copy) return copy;
  } catch {
    // A symbol or another value that cannot be copied, or the value's own `toJSON` threw.
  }
  // ensure-error only for a value that is not an Error: it assigns to an Error's cause.
  const message = failure instanceof Error ? failure.message : ensureError(failure).message;
  return serializeError(new Error(message));
}
