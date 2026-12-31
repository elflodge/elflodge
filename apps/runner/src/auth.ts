import type { Readable } from "node:stream";

import {
  type AuthInteraction,
  type AuthType,
  type CredentialStore,
  type LoginOptions,
  type Models,
  ModelsError,
} from "@earendil-works/pi-ai";
import * as NodeStream from "@effect/platform-node-shared/NodeStream";
import { Effect } from "effect";
import ensureError from "ensure-error";

import { GOOGLE_AI_ULTRA_PROVIDER, type ProviderAtUrl } from "./models.ts";

/**
 * A sign-in's requests belong to its provider's endpoint. Sending its tokens to a replacement
 * URL would disclose them, and Pi shapes subscription requests for the original endpoint.
 */
const SIGN_IN_WITH_BASE_URL =
  "RUNNER_MODEL_BASE_URL takes a provider API key, not a subscription sign-in. Unset it, or use logout and then login with an API key; unset ANTHROPIC_OAUTH_TOKEN if supplied.";

/** `logout` still removes a credential saved for it. */
const GOOGLE_AI_ULTRA_REFUSED = `The Runner cannot use provider "${GOOGLE_AI_ULTRA_PROVIDER}": Pi signs in to it with an OAuth client Google approved for Pi only. Use another provider.`;

export interface ModelAuthSettings {
  provider: string;
  /** Left out, only the provider's authentication is checked. */
  modelId?: string;
  /** Where the provider's models are called instead of its own URL, if anywhere. */
  baseUrl?: URL;
}

export interface AuthProblem {
  kind: "missing" | "invalid";
  message: string;
}

/** Read a piped key through Effect's interruptible, bounded Node stream adapter. */
export const readApiKey = (input: Readable) =>
  NodeStream.toString(() => input, {
    // A mistaken pipe of a file must not consume unbounded memory before login starts.
    maxBytes: 64 * 1024,
    onError: () => new Error("Could not read the API key from stdin (maximum 64 KiB)."),
  }).pipe(
    Effect.map((key) => key.trim()),
    Effect.flatMap((key) =>
      key.length === 0
        ? Effect.fail(new Error("The API key on stdin is empty."))
        : Effect.succeed(key),
    ),
  );

/**
 * The provider `RUNNER_MODEL_BASE_URL` is for: the only one `RUNNER_MODEL_PROVIDERS` names, or none,
 * as with several nothing says which.
 */
export function providerAtUrl(
  named: readonly string[],
  baseUrl: URL | undefined,
): ProviderAtUrl | undefined {
  const [provider, ...others] = named;
  return baseUrl && provider !== undefined && others.length === 0
    ? { provider, baseUrl }
    : undefined;
}

/**
 * Provider authentication for startup and credential commands. Pi owns credential resolution,
 * refresh, persistence and provider-specific prompts; this module owns the Runner's restrictions
 * and projects status without ever returning credentials to its callers.
 */
export function createRunnerAuth(models: Models, credentials: CredentialStore) {
  /** Append available alternatives without resolving or refreshing unrelated sign-ins. */
  const withAvailable = Effect.fn(function* (message: string) {
    const modelsWithAuth = yield* Effect.tryPromise({
      try: (signal) => models.getAvailable(undefined, { signal }),
      catch: ensureError,
    });
    const available = modelsWithAuth
      .filter((model) => model.provider !== GOOGLE_AI_ULTRA_PROVIDER)
      .map((model) => `${model.provider} ${model.id}`);
    return available.length > 0
      ? `${message}. Models with configured authentication: ${available.join(", ")}`
      : `${message}. No provider has configured authentication.`;
  });

  /** Why the provider cannot be called at the URL, if it cannot. */
  const urlProblem = Effect.fn(function* ({ provider }: ProviderAtUrl) {
    // Azure's own environment settings take precedence over the model's base URL.
    if (provider === "azure") {
      return "RUNNER_MODEL_BASE_URL is not used with Azure OpenAI: set AZURE_OPENAI_BASE_URL to call its models at another URL.";
    }
    // Such as `openai-codex`, whose models `pinProviderToUrlWithApiKey` would leave at its own URL.
    if (!models.getProvider(provider)?.auth.apiKey) {
      return `RUNNER_MODEL_BASE_URL takes a provider API key, and provider "${provider}" has none, only a subscription sign-in. Unset it, or name another provider.`;
    }
    const configured = yield* Effect.tryPromise({
      try: (signal) => models.checkAuth(provider, { signal }),
      catch: ensureError,
    });
    // Pi accepts this subscription token through its API-key resolver and identifies its source.
    return configured?.type === "oauth" || configured?.source === "ANTHROPIC_OAUTH_TOKEN"
      ? SIGN_IN_WITH_BASE_URL
      : undefined;
  });

  return {
    /**
     * What is wrong with the providers the settings name (`named`) and the URL they give, if
     * anything: what no sign-in could put right, so the Runner refuses to start. A provider that
     * only lacks authentication is not among it: a `login` gives it some while the Runner runs.
     */
    settingsProblem: Effect.fn(function* (
      named: readonly string[],
      baseUrl: URL | undefined,
    ): Effect.fn.Return<string | undefined, Error> {
      if (named.includes(GOOGLE_AI_ULTRA_PROVIDER)) return GOOGLE_AI_ULTRA_REFUSED;
      const unknown = named.find((provider) => !models.getProvider(provider));
      if (unknown !== undefined) {
        const known = models.getProviders().map(({ id }) => id);
        return `RUNNER_MODEL_PROVIDERS names "${unknown}", which Pi does not know. Pi's providers: ${known.join(", ")}`;
      }
      if (!baseUrl) return undefined;
      const atUrl = providerAtUrl(named, baseUrl);
      if (!atUrl) {
        return "RUNNER_MODEL_BASE_URL is for one provider's models: name that provider, and no other, in RUNNER_MODEL_PROVIDERS.";
      }
      return yield* urlProblem(atUrl);
    }),

    /**
     * Resolve a provider's authentication before jobs run on it, renewing OAuth through Pi. Only absent
     * credentials invite onboarding; saved credentials Pi cannot resolve or renew require repair.
     * The model URL override itself applies to each job's models (`acquireJobModels`).
     */
    prepareModel: Effect.fn(
      function* ({
        provider,
        modelId,
        baseUrl,
      }: ModelAuthSettings): Effect.fn.Return<AuthProblem | undefined, Error> {
        if (provider === GOOGLE_AI_ULTRA_PROVIDER) {
          return { kind: "invalid", message: GOOGLE_AI_ULTRA_REFUSED };
        }
        if (modelId !== undefined && !models.getModel(provider, modelId)) {
          return {
            kind: "invalid",
            message: yield* withAvailable(
              `Pi does not know the model "${modelId}" of provider "${provider}"`,
            ),
          };
        }
        const wrongUrl = baseUrl && (yield* urlProblem({ provider, baseUrl }));
        if (wrongUrl) return { kind: "invalid", message: wrongUrl };
        const auth = yield* Effect.tryPromise({
          try: (signal) => models.getAuth(provider, { signal }),
          catch: ensureError,
        });
        if (!auth) {
          const saved = yield* Effect.tryPromise({
            try: (signal) => credentials.read(provider, { signal }),
            catch: ensureError,
          });
          if (saved !== undefined) {
            return {
              kind: "invalid",
              message: `Pi cannot resolve saved authentication for provider "${provider}". Check its configuration, repair it with login, or remove it with logout.`,
            };
          }
          return {
            kind: "missing",
            message: yield* withAvailable(
              `Pi finds no authentication for provider "${provider}". Run elflodge stack login --provider ${provider}, or supply its environment explicitly with stack start --env NAME`,
            ),
          };
        }
        return undefined;
      },
      (effect, { provider }) =>
        effect.pipe(
          // Bound the caller's wait, not a person's interactive login. Pi receives cancellation
          // but keeps an in-progress OAuth refresh and persistence under its own deadline.
          Effect.timeout("60 seconds"),
          Effect.catchTag("TimeoutError", () =>
            Effect.succeed<AuthProblem>({
              kind: "invalid",
              message: `Authentication for provider "${provider}" did not resolve within 60 seconds. Check its connection and configuration, or repair the sign-in with elflodge stack login --provider ${provider}.`,
            }),
          ),
          Effect.catch((error) =>
            // Pi's top-level messages describe the operation. Causes can contain provider responses
            // or malformed credential-file contents, so do not print them.
            Effect.succeed<AuthProblem>({
              kind: "invalid",
              message:
                error instanceof ModelsError && error.code === "oauth"
                  ? `Pi cannot renew the sign-in to provider "${provider}". Retry when the provider is reachable, or repair the sign-in with login.`
                  : `Pi cannot read or resolve authentication for provider "${provider}". Check its configuration and saved credentials.`,
            }),
          ),
        ),
    ),

    login: Effect.fn(function* (
      provider: string,
      interaction: AuthInteraction,
      options: LoginOptions & { apiKey?: string; baseUrl?: URL } = {},
    ): Effect.fn.Return<void, Error> {
      yield* Effect.try({ try: () => interaction.signal?.throwIfAborted(), catch: ensureError });
      const definition = models.getProvider(provider);
      if (!definition) return yield* Effect.fail(new Error(`Unknown provider "${provider}".`));
      if (provider === GOOGLE_AI_ULTRA_PROVIDER) {
        return yield* Effect.fail(new Error(GOOGLE_AI_ULTRA_REFUSED));
      }
      const methods: { id: AuthType; label: string }[] = [];
      if (definition.auth.oauth && !options.baseUrl) {
        methods.push({
          id: "oauth",
          label: definition.auth.oauth.loginLabel ?? definition.auth.oauth.name,
        });
      }
      if (definition.auth.apiKey?.login) {
        methods.push({ id: "api_key", label: definition.auth.apiKey.name });
      }
      let type: AuthType;
      if (options.apiKey !== undefined) {
        if (!definition.auth.apiKey?.login) {
          return yield* Effect.fail(
            new Error(`Provider "${provider}" does not support API-key login.`),
          );
        }
        if (options.apiKey.trim().length === 0) {
          return yield* Effect.fail(new Error("The API key on stdin is empty."));
        }
        type = "api_key";
      } else {
        const [only] = methods;
        if (!only) {
          return yield* Effect.fail(
            new Error(
              options.baseUrl && definition.auth.oauth
                ? SIGN_IN_WITH_BASE_URL
                : `Provider "${provider}" has no login method; configure its environment instead.`,
            ),
          );
        }
        const selected =
          methods.length === 1
            ? only.id
            : yield* Effect.tryPromise({
                try: (signal) =>
                  interaction.prompt({
                    type: "select",
                    message: `How do you want to authenticate to ${definition.name}?`,
                    options: methods,
                    signal: interaction.signal
                      ? AbortSignal.any([signal, interaction.signal])
                      : signal,
                  }),
                catch: ensureError,
              });
        const method = methods.find((candidate) => candidate.id === selected);
        if (!method) return yield* Effect.fail(new Error("No authentication method selected."));
        type = method.id;
      }
      if (type === "oauth") {
        // OpenAI's Sign in with ChatGPT Terms ask for express consent before background use.
        interaction.notify({
          type: "info",
          message:
            "The Runner will make its jobs' model calls on this sign-in in the background, without asking each time. Run only your own jobs on it.",
        });
      }
      let supplied = false;
      // The key and URL are the Runner's; Pi's login gets only its own options.
      const { apiKey: _apiKey, baseUrl: _baseUrl, ...loginOptions } = options;
      return yield* Effect.tryPromise({
        try: (signal) => {
          const operationSignal = interaction.signal
            ? AbortSignal.any([signal, interaction.signal])
            : signal;
          return models.login(
            provider,
            type,
            {
              ...interaction,
              signal: operationSignal,
              prompt: async (prompt) => {
                const promptSignal = prompt.signal
                  ? AbortSignal.any([operationSignal, prompt.signal])
                  : operationSignal;
                promptSignal.throwIfAborted();
                if (options.apiKey === undefined) {
                  return interaction.prompt({ ...prompt, signal: promptSignal });
                }
                // Pi owns the flow. A single piped key cannot answer provider-specific selections,
                // account IDs, or a second secret; refusing leaves the previous credential untouched.
                if (prompt.type !== "secret" || supplied) {
                  throw new Error(
                    `Provider "${provider}" requires additional input. Run login interactively; --with-api-key supplies one secret only.`,
                  );
                }
                supplied = true;
                return options.apiKey;
              },
            },
            loginOptions,
          );
        },
        catch: ensureError,
      }).pipe(Effect.asVoid);
    }),

    /** Configuration only: no OAuth refresh, token validation or credential values. */
    status: Effect.fn(function* (provider: string) {
      const auth = yield* Effect.tryPromise({
        try: (signal) => models.checkAuth(provider, { signal }),
        catch: ensureError,
      });
      return auth === undefined
        ? { provider, configured: false as const }
        : { provider, configured: true as const, type: auth.type, source: auth.source };
    }),

    logout: Effect.fn(function* (provider: string) {
      // An unused data directory has no credential file or lock parent. Removing nothing is a
      // successful logout; existing credentials still use Pi's locked deletion alongside refresh.
      const saved = yield* Effect.tryPromise({
        try: (signal) => credentials.read(provider, { signal }),
        catch: ensureError,
      });
      if (saved !== undefined) {
        yield* Effect.tryPromise({
          try: (signal) => models.logout(provider, { signal }),
          catch: ensureError,
        });
      }
    }),
  };
}
