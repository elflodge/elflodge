import {
  type BeforeAgentStartEvent,
  type BeforeAgentStartEventResult,
  createEventBus,
  createExtensionRuntime,
  ExtensionRunner,
  type ExecOptions,
  type ExecResult,
  type Extension,
  type ExtensionActions,
  type ExtensionHandler,
  type ExtensionRuntime,
  type ExtensionContextActions,
  type ExtensionError as PiExtensionError,
  type ModelRegistry,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import ensureError from "ensure-error";
import { loadExtensionFromFactory } from "pi-extension-loader";

import type { ExtensionError, Flags, HandlerError, Reads } from "./protocol.ts";

// The part of a worker that runs extensions, built into the same bundle as the extensions so they
// share one copy of Pi's code. Pi's own loader builds each extension's `pi`, which its package does
// not export (the bundle reaches it by path, see `prepare-process.ts`), and Pi's `ExtensionRunner`
// dispatches events, so registration, handler order, chaining and error isolation are Pi's. Three
// departures: `pi.exec` runs through the host, `pi.on` tells the host of a subscription made after
// loading, so it hooks only the events some extension listens to, and a `systemPrompt` a handler
// returns adds to the prompt, see `addingToPrompt`.

// The worker takes Pi's values from here, which shares the bundle's copy of Pi. Its pi-ai is the one
// extensions import, so the session resources their providers register are those it releases.
export {
  convertToLlm,
  CURRENT_SESSION_VERSION,
  DEFAULT_COMPACTION_SETTINGS,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
export { cleanupSessionResources } from "@earendil-works/pi-ai/session-resources";

/** What an instance needs from its host: the conversation's state and every action that leaves the worker. */
export interface Bridge extends Pick<
  ExtensionRuntime,
  "registerProvider" | "registerNativeProvider" | "unregisterProvider"
> {
  readonly cwd: string;
  /** Values for the flags extensions register, set once they have loaded, as Pi sets its command line's. */
  readonly flags: Flags;
  readonly actions: Omit<ExtensionActions, "refreshTools">;
  readonly context: ExtensionContextActions;
  /** `ctx.sessionManager`: reads of the conversation's history, answered synchronously by the host. */
  readonly sessionManager: ReadonlySessionManager;
  /** `ctx.modelRegistry`: the methods extensions use, over the host's models. */
  readonly modelRegistry: ModelRegistryFacade;
  /** `pi.exec`, run in the host's environment for the conversation rather than in the worker. */
  exec(command: string, args: string[], options: ExecOptions | undefined): Promise<ExecResult>;
  /** The extensions' tools or event subscriptions changed after loading. */
  changed(): void;
  /** A handler failed after loading; Pi's runner catches it and goes on. */
  error(error: HandlerError): void;
}

/** What extensions read through `ctx.sessionManager`: Pi's `ReadonlySessionManager`, which its root does not export. */
export type ReadonlySessionManager = Pick<
  SessionManager,
  | "getCwd"
  | "getSessionDir"
  | "getSessionId"
  | "getSessionFile"
  | "getLeafId"
  | "getLeafEntry"
  | "getEntry"
  | "getLabel"
  | "getBranch"
  | "buildContextEntries"
  | "buildSessionProjection"
  | "getHeader"
  | "getEntries"
  | "getTree"
  | "getSessionName"
>;

/** The methods of Pi's `ModelRegistry` this package supports; the rest throw. */
export type ModelRegistryFacade = Pick<
  ModelRegistry,
  | "find"
  | "getAll"
  | "getAvailable"
  | "findOfType"
  | "hasConfiguredAuth"
  | "getApiKeyAndHeaders"
  | "getProviderAuth"
  | "getApiKeyForProvider"
  | "getError"
> &
  Pick<Reads, "getProvider">;

export interface LoadedExtension {
  /** The source it came from, for reports. */
  readonly source: string;
  /** Its module in the bundle. */
  readonly path: string;
  /** The module's default export. */
  readonly factory: unknown;
}

/** One conversation's extensions, loaded and bound. */
export interface Instance {
  readonly runner: ExtensionRunner;
  /**
   * Extensions whose factory threw or exported no function, with the reason; the rest run. Also
   * failures Pi caught while binding an extension that loaded, with their event.
   */
  readonly errors: readonly (ExtensionError | HandlerError)[];
  /** The extensions that loaded. */
  readonly loaded: readonly { readonly source: string; readonly path: string }[];
  /** The events some extension subscribes to now. */
  events(): string[];
}

/** Loads `extensions` for one conversation and binds them to `bridge`. */
export async function createInstance(
  extensions: readonly LoadedExtension[],
  bridge: Bridge,
): Promise<Instance> {
  const runtime = createExtensionRuntime();
  const bus = createEventBus();
  const records: Extension[] = [];
  const errors: (ExtensionError | HandlerError)[] = [];
  const loaded: { source: string; path: string }[] = [];
  for (const { source, path, factory } of extensions) {
    if (typeof factory !== "function") {
      errors.push({ source, message: "The module does not export a factory function" });
      continue;
    }
    let active = false;
    let failed = false;
    try {
      const record = await loadExtensionFromFactory(
        async (pi) => {
          pi.exec = (command, args, options) => {
            if (failed)
              throw new Error(
                `Extension "${source}" failed to load and its API is no longer active.`,
              );
            runtime.assertActive();
            return bridge.exec(command, args, options);
          };
          // A proxy keeps the overloaded signature of Pi's `on`.
          pi.on = new Proxy(pi.on.bind(pi), {
            apply(on, receiver, [event, handler]) {
              const unsubscribe: () => void = Reflect.apply(on, receiver, [
                event,
                event === "before_agent_start"
                  ? addingToPrompt(handler, (message) => bridge.error({ source, event, message }))
                  : handler,
              ]);
              if (active) bridge.changed();
              let subscribed = true;
              return () => {
                if (!subscribed) return;
                subscribed = false;
                unsubscribe();
                bridge.changed();
              };
            },
          });
          await factory(pi);
        },
        bridge.cwd,
        bus,
        runtime,
        source,
      );
      active = true;
      records.push(record);
      loaded.push({ source, path });
    } catch (error) {
      failed = true;
      errors.push({ source, message: ensureError(error).message });
    }
  }
  // After the factories, as Pi's SDK sets them (`applyExtensionFlagValues`): a factory reads a
  // flag's default, its handlers the value given. As there, a name no extension registered is
  // reported and not set. Unlike there, values are typed rather than command-line text, so `false`
  // can be given, and a value of the wrong type is reported and not set, where Pi sets any value
  // of a boolean flag to true.
  const registered = new Map(
    records.flatMap((record) => [...record.flags].map(([name, flag]) => [name, { record, flag }])),
  );
  for (const [name, value] of Object.entries(bridge.flags)) {
    const found = registered.get(name);
    if (!found) errors.push({ source: "flags", message: `Unknown option: --${name}` });
    else if (typeof value !== found.flag.type) {
      errors.push({
        source: found.record.path,
        message: `Extension flag "--${name}" takes a ${found.flag.type}`,
      });
    } else runtime.flagValues.set(name, value);
  }
  const runner = new ExtensionRunner(
    records,
    runtime,
    bridge.cwd,
    asSessionManager(bridge.sessionManager),
    asModelRegistry(bridge.modelRegistry),
  );
  // Binding applies the registrations queued during loading. Pi attributes each failure to its
  // extension and keeps the extension loaded.
  const stopListening = runner.onError((error) => errors.push(toHandlerError(error)));
  runner.bindCore({ ...bridge.actions, refreshTools: () => bridge.changed() }, bridge.context, {
    registerProvider: bridge.registerProvider,
    registerNativeProvider: bridge.registerNativeProvider,
    unregisterProvider: bridge.unregisterProvider,
    registerVirtualModel: () => unsupported("registerVirtualModel"),
    unregisterVirtualModel: () => unsupported("unregisterVirtualModel"),
  });
  stopListening();
  runner.onError((error) => bridge.error(toHandlerError(error)));
  runner.setUIContext(undefined, "print");
  return {
    runner,
    errors,
    loaded,
    events: () => [...new Set(records.flatMap((record) => [...record.handlers.keys()]))],
  };
}

/**
 * `handler`, with a `systemPrompt` it returns taken as an addition to the one it was shown, as if
 * it had put the text before and after that in `appendSystemPrompt`. Pi would send the returned
 * prompt whole, and with it the working directory Pi shows, which keeps conversations from sharing
 * a prompt cache. A returned prompt that lacks the one shown is reported and left out, stricter than
 * Pi, where someone watches the conversation: the app's prompt holds what the agent was asked to do,
 * and an unattended run without it would go unnoticed.
 */
function addingToPrompt(
  handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>,
  report: (message: string) => void,
): typeof handler {
  return async (event, ctx) => {
    const options = event.systemPromptOptions;
    const before = event.systemPrompt;
    const result = await handler(event, ctx);
    // Setting `forceSystemPrompt` is Pi's other way to return one.
    const returned = result?.systemPrompt ?? options.forceSystemPrompt;
    if (returned === undefined) return result;
    options.forceSystemPrompt = undefined;
    // The handler may have read the prompt before or after changing the options it is built from.
    const shown = [event.systemPrompt, before]
      .map((prompt) => prompt.trim())
      .find((prompt) => returned.includes(prompt));
    if (shown === undefined) {
      report(
        "Ignored the returned systemPrompt: it can add to the prompt shown, but not change it",
      );
    } else {
      options.appendSystemPrompt = [options.appendSystemPrompt, returned.replace(shown, "").trim()]
        .filter(Boolean)
        .join("\n\n");
    }
    return result?.message && { message: result.message };
  };
}

function unsupported(name: string): never {
  throw new Error(`${name} is not supported by pi-durable-extension-adapter`);
}

/**
 * Pi's runner declares Pi's own classes for these, but only stores them and hands them to
 * extensions as `ctx.sessionManager` and `ctx.modelRegistry`; it would call the model registry
 * itself only for provider actions `bindCore` lacks, and `createInstance` passes all five. A real `ModelRegistry` needs a
 * `ModelRuntime`, which loads every built-in provider (about 29 MiB per worker), and a
 * `SessionManager` keeps its own copy of the history; extensions get facades over the host instead.
 */
function asSessionManager(facade: ReadonlySessionManager): SessionManager {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the runner only hands it out, as above
  return facade as SessionManager;
}

/** See `asSessionManager`. */
function asModelRegistry(facade: ModelRegistryFacade): ModelRegistry {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the runner only hands it out, as above
  return facade as ModelRegistry;
}

/** Pi's report of a failure it caught, as the host receives it. */
function toHandlerError(error: PiExtensionError): HandlerError {
  return {
    source: error.extensionPath,
    event: error.event,
    message: error.error,
    ...(error.stack !== undefined && { stack: error.stack }),
  };
}
