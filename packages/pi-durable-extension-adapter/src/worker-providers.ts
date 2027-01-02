import type {
  AuthContext,
  ModelsPublication,
  Provider,
  StreamOptions,
} from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import type { BirpcReturn } from "birpc";
import { deserializeError } from "serialize-error";

import {
  hostProviderParts,
  type HostFunctions,
  type ModelsRefresh,
  type ProviderModels,
  type ProviderObject,
  type WorkerFunctions,
} from "./protocol.ts";

type Serves<Method extends keyof WorkerFunctions> =
  Parameters<WorkerFunctions[Method]> extends [string, ...infer Rest] ? Rest : never;

/** What the host calls back with for a request's hook. */
type Hook<Name extends "onPayload" | "onResponse" | "onProviderStreamEvent"> = Parameters<
  NonNullable<StreamOptions[Name]>
>;

type Host = Pick<
  BirpcReturn<HostFunctions, WorkerFunctions>,
  | "providerEvent"
  | "providerPayload"
  | "providerResponse"
  | "providerStreamEvent"
  | "providerEnv"
  | "providerFileExists"
  | "publishProviderModels"
>;

/** What one registration left in the worker: the object, or the functions beside the settings. */
type Registered =
  | { readonly object: Provider }
  | {
      readonly object?: undefined;
      /** The settings whose `streamSimple` and whose `refreshModels` it last had. */
      readonly streams?: ProviderConfig;
      readonly refreshes?: ProviderConfig;
    };

/**
 * The code of the model providers one instance's extensions registered, which the host's stand-ins
 * call. Kept apart from the instance, since Pi asks a provider for its keys and models as soon as it
 * is registered, while the extensions are still loading.
 */
export class InstanceProviders {
  readonly #host: Host;
  readonly #registered = new Map<string, Registered>();
  /** What the host can still cancel, by its request ID. */
  readonly #requests = new Map<number, AbortController>();

  constructor(host: Host) {
    this.#host = host;
  }

  /** As Pi merges settings registered again: a function left out stays as it was. */
  setSettings(name: string, config: ProviderConfig) {
    const before = this.#registered.get(name);
    const kept = before?.object ? undefined : before;
    this.#registered.set(name, {
      streams: config.streamSimple ? config : kept?.streams,
      refreshes: config.refreshModels ? config : kept?.refreshes,
    });
  }

  setObject(provider: Provider) {
    this.#registered.set(provider.id, { object: provider });
  }

  delete(name: string) {
    this.#registered.delete(name);
  }

  /** Aborts `request`; whether it was one of these. */
  cancel(request: number, reason: unknown) {
    const controller = this.#requests.get(request);
    if (!controller) return false;
    this.#requests.delete(request);
    controller.abort(deserializeError(reason));
    return true;
  }

  close() {
    for (const controller of this.#requests.values()) controller.abort();
    this.#requests.clear();
  }

  async stream(
    ...[name, request, kind, model, context, options]: Serves<"streamProvider">
  ): ReturnType<WorkerFunctions["streamProvider"]> {
    // Before anything that waits, so a cancel the host sends after this call finds it.
    const controller = new AbortController();
    this.#requests.set(request, controller);
    let waiting = false;
    try {
      const { onPayload, onResponse, onProviderStreamEvent, ...settings } = options;
      const given = {
        ...settings,
        signal: controller.signal,
        ...(onPayload && {
          onPayload: (...args: Hook<"onPayload">) => this.#host.providerPayload(request, ...args),
        }),
        ...(onResponse && {
          onResponse: (...args: Hook<"onResponse">) =>
            this.#host.providerResponse(request, ...args),
        }),
        ...(onProviderStreamEvent && {
          onProviderStreamEvent: (...args: Hook<"onProviderStreamEvent">) =>
            this.#host.providerStreamEvent(request, ...args),
        }),
      };
      const registered = this.#registered.get(name);
      const stream = registered?.object
        ? registered.object[kind](model, context, given)
        : registered?.streams?.streamSimple?.(model, context, given);
      if (!stream)
        throw new Error(`No stream handler registered for provider ${name} in this conversation`);
      for await (const event of stream) await this.#host.providerEvent(request, event);
      const message = await stream.result();
      // Its provider may keep its query open for the tools' results, as pi-claude-bridge does.
      waiting = message.stopReason === "toolUse";
      return message;
    } finally {
      if (!waiting) this.#requests.delete(request);
    }
  }

  checkKey(...[name, request, credential]: Serves<"checkProviderKey">) {
    return this.#serve(request, async (signal) =>
      this.#object(name).auth.apiKey?.check?.({ ctx: this.#context(request), credential, signal }),
    );
  }

  resolveKey(...[name, request, credential]: Serves<"resolveProviderKey">) {
    return this.#serve(request, async (signal) =>
      this.#object(name).auth.apiKey?.resolve({ ctx: this.#context(request), credential, signal }),
    );
  }

  renewSignIn(...[name, request, credential]: Serves<"renewProviderSignIn">) {
    return this.#serve(request, (signal) => this.#oauth(name).refresh(credential, signal));
  }

  async signInAuth(...[name, credential]: Serves<"providerSignInAuth">) {
    return this.#oauth(name).toAuth(credential);
  }

  refreshObject(...[name, request, refresh]: Serves<"refreshProviderObject">) {
    return this.#serve(request, async (signal) => {
      const object = this.#object(name);
      const given = this.#refreshContext(request, refresh, signal);
      let published = false;
      const publish = async (publication: ModelsPublication) => {
        const current = await given.publish(publication);
        published ||= current;
        return current;
      };
      await object.refreshModels?.({ ...given, publish });
      return published ? modelsOf(object) : undefined;
    });
  }

  refreshSettings(...[name, request, refresh]: Serves<"refreshProviderSettings">) {
    return this.#serve(request, async (signal) => {
      const registered = this.#registered.get(name);
      const config = registered?.object ? undefined : registered?.refreshes;
      if (!config?.refreshModels)
        throw new Error(`Provider ${name} has no refreshModels in this conversation`);
      return config.refreshModels(this.#refreshContext(request, refresh, signal));
    });
  }

  async #serve<T>(request: number, run: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    this.#requests.set(request, controller);
    try {
      return await run(controller.signal);
    } finally {
      this.#requests.delete(request);
    }
  }

  #object(name: string) {
    const object = this.#registered.get(name)?.object;
    if (!object) throw new Error(`No provider object ${name} in this conversation`);
    return object;
  }

  #oauth(name: string) {
    const { oauth } = this.#object(name).auth;
    if (!oauth) throw new Error(`Provider ${name} has no sign-in`);
    return oauth;
  }

  #context(request: number): AuthContext {
    return {
      env: (name) => this.#host.providerEnv(request, name),
      fileExists: (path) => this.#host.providerFileExists(request, path),
    };
  }

  #refreshContext(request: number, refresh: ModelsRefresh, signal: AbortSignal) {
    return {
      ...refresh,
      signal,
      publish: async ({ update, ...publication }: ModelsPublication) => {
        const current = await this.#host.publishProviderModels(request, publication);
        if (current) update?.();
        return current;
      },
    };
  }
}

/** `provider` as the host holds it. */
export function describeProvider(provider: Provider): ProviderObject {
  const { id, name, baseUrl, headers, chatApis, refreshModelsAuth } = provider;
  const { apiKey, oauth } = provider.auth;
  return {
    id,
    name,
    baseUrl,
    headers,
    chatApis,
    refreshModelsAuth,
    models: modelsOf(provider),
    apiKey: apiKey && {
      name: apiKey.name,
      check: apiKey.check !== undefined,
      login: apiKey.login !== undefined,
    },
    oauth: oauth && {
      name: oauth.name,
      isSubscription: oauth.isSubscription,
      loginLabel: oauth.loginLabel,
      signedInLabel: oauth.signedInLabel,
    },
    refreshes: provider.refreshModels !== undefined,
    hostParts: hostProviderParts.filter((part) => provider[part] !== undefined),
  };
}

function modelsOf(provider: Provider): ProviderModels {
  return {
    chat: provider.getModels(),
    all: provider.getAllModels?.(),
    defaultId: provider.getDefaultModelId?.(),
  };
}
