import type {
  Api,
  ApiKeyCredential,
  AssistantMessageEventStream,
  AuthCheck,
  AuthContext,
  AuthResult,
  Model,
  ModelAuth,
  OAuthCredential,
  Provider,
  RefreshModelsContext,
  StreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";

import type { ProviderModels, ProviderObject } from "./protocol.ts";

/** How a stand-in reaches the provider object in the worker. */
export interface ProviderObjectCalls {
  check(
    credential: ApiKeyCredential | undefined,
    ctx: AuthContext,
    signal: AbortSignal,
  ): Promise<AuthCheck | undefined>;
  resolve(
    credential: ApiKeyCredential | undefined,
    ctx: AuthContext,
    signal: AbortSignal,
  ): Promise<AuthResult | undefined>;
  renew(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential>;
  signInAuth(credential: OAuthCredential): Promise<ModelAuth>;
  refresh(context: RefreshModelsContext): Promise<ProviderModels | undefined>;
  stream(
    kind: "stream" | "streamSimple",
  ): (
    model: Model<Api>,
    context: TranscriptContext,
    options?: StreamOptions,
  ) => AssistantMessageEventStream;
}

/**
 * The provider Pi holds for an extension's provider object: its models as the object last listed
 * them, and its keys, refreshes and streams served by the object in the worker. What only a person
 * can do, sign in, and what the worker does not serve (`hostProviderParts`) come from `replaced`, the
 * app's provider of that name, when the object has them too.
 */
export function providerStandIn(
  object: ProviderObject,
  replaced: Provider | undefined,
  calls: ProviderObjectCalls,
): Provider {
  const { id, name, baseUrl, headers, chatApis, apiKey, oauth } = object;
  let { models } = object;
  const own = replaced?.auth;
  const kept = <Part extends (typeof object.hostParts)[number]>(part: Part) =>
    object.hostParts.includes(part) ? replaced?.[part] : undefined;
  return {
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
            check: ({ ctx, credential, signal }) => calls.check(credential, ctx, signal),
          }),
          resolve: ({ ctx, credential, signal }) => calls.resolve(credential, ctx, signal),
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
          refresh: (credential, signal) => calls.renew(credential, signal),
          toAuth: (credential) => calls.signInAuth(credential),
        },
      }),
    },
    getModels: () => models.chat,
    getAllModels: () => models.all ?? models.chat,
    getDefaultModelId: () => models.defaultId,
    ...(object.refreshes && {
      refreshModelsAuth: object.refreshModelsAuth,
      refreshModels: async (context) => {
        models = (await calls.refresh(context)) ?? models;
      },
    }),
    filterModels: kept("filterModels"),
    filterAllModels: kept("filterAllModels"),
    classify: kept("classify"),
    classifierApis: kept("classifierApis"),
    generateImages: kept("generateImages"),
    imageApis: kept("imageApis"),
    fetchDeferred: kept("fetchDeferred"),
    cancelDeferred: kept("cancelDeferred"),
    stream: calls.stream("stream"),
    streamSimple: calls.stream("streamSimple"),
  };
}
