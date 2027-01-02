import type {
  AuthContext,
  Provider,
  RefreshModelsContext,
  StreamFunction,
} from "@earendil-works/pi-ai";
import type { BirpcReturn } from "birpc";

import {
  type hostProviderParts,
  type HostFunctions,
  type ModelsRefresh,
  type ProviderModels,
  type ProviderObject,
  type WorkerFunctions,
} from "./protocol.ts";

/** What a provider can ask back while the worker answers a call for it. */
export interface ProviderCall {
  readonly ctx?: AuthContext;
  readonly refresh?: RefreshModelsContext;
  /** Takes the models the provider lists from now on. */
  readonly list?: (models: ProviderModels) => void;
  /** Ends the call. */
  readonly signal?: AbortSignal;
  /** Whether it is left to end by itself when the conversation closes. */
  readonly outlives?: boolean;
}

/** Calls the worker for a provider; `id` names the call there. */
export type CallWorker = <T>(
  ask: (rpc: BirpcReturn<WorkerFunctions, HostFunctions>, route: string, id: number) => Promise<T>,
  call?: ProviderCall,
) => Promise<T>;

/**
 * The provider Pi holds for an extension's provider object: its models as the object last listed
 * them, and its keys, refreshes and streams served by the object in the worker. What only a person
 * can do, sign in, and what the worker does not serve (`hostProviderParts`) come from `replaced`, the
 * app's provider of that name, when the object has them too.
 */
export function providerStandIn(
  object: ProviderObject,
  replaced: Provider | undefined,
  call: CallWorker,
  stream: (kind: "stream" | "streamSimple") => StreamFunction,
): Provider {
  const { id, name, baseUrl, headers, chatApis, apiKey, oauth } = object;
  let { models } = object;
  const own = replaced?.auth;
  const kept: Partial<Pick<Provider, (typeof hostProviderParts)[number]>> = Object.fromEntries(
    object.hostParts.map((part) => [part, replaced?.[part]]),
  );
  return {
    ...kept,
    id,
    name,
    baseUrl,
    headers,
    chatApis,
    auth: {
      ...(apiKey && {
        apiKey: {
          name: apiKey.name,
          ...(apiKey.login && own?.apiKey?.login && { login: own.apiKey.login.bind(own.apiKey) }),
          ...(apiKey.check && {
            check: ({ ctx, credential, signal }) =>
              call((rpc, route, request) => rpc.checkProviderKey(route, id, request, credential), {
                ctx,
                signal,
              }),
          }),
          resolve: ({ ctx, credential, signal }) =>
            call((rpc, route, request) => rpc.resolveProviderKey(route, id, request, credential), {
              ctx,
              signal,
            }),
        },
      }),
      ...(oauth && {
        oauth: {
          ...oauth,
          login:
            own?.oauth?.login.bind(own.oauth) ??
            (() =>
              Promise.reject(
                new Error(
                  `Signing in to "${name}" is not supported by pi-durable-extension-adapter`,
                ),
              )),
          // Pi lets a renewal it started end, and stores it: the token it replaces may be spent.
          refresh: (credential, signal) =>
            call((rpc, route, request) => rpc.renewProviderSignIn(route, id, request, credential), {
              signal,
              outlives: true,
            }),
          toAuth: (credential) =>
            call((rpc, route) => rpc.providerSignInAuth(route, id, credential)),
        },
      }),
    },
    getModels: () => models.chat,
    getAllModels: () => models.all ?? models.chat,
    getDefaultModelId: () => models.defaultId,
    ...(object.refreshes && {
      refreshModelsAuth: object.refreshModelsAuth,
      refreshModels: (refresh) =>
        call(
          (rpc, route, request) =>
            rpc.refreshProviderObject(route, id, request, refreshValues(refresh)),
          { refresh, signal: refresh.signal, list: (listed) => void (models = listed) },
        ),
    }),
    stream: stream("stream"),
    streamSimple: stream("streamSimple"),
  };
}

/** What of a refresh crosses to the worker. */
export function refreshValues(context: RefreshModelsContext): ModelsRefresh {
  const { credential, stored, allowNetwork, force, baseUrl } = context;
  return { credential, stored, allowNetwork, force, baseUrl };
}

/** What `provider` lists. */
export function modelsOf(provider: Provider): ProviderModels {
  return {
    chat: provider.getModels(),
    all: provider.getAllModels?.(),
    defaultId: provider.getDefaultModelId?.(),
  };
}
