import {
  type CredentialStore,
  getSupportedThinkingLevels,
  type Models,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AvailableModels } from "contract";
import { Effect, Record, type Scope } from "effect";
import ensureError from "ensure-error";

// The Runner's Pi models: a Pi coding-agent `ModelRuntime` for each job, one for what the Runner
// offers, and one for its startup check and credential commands, all on the Runner's credential
// store.

/**
 * Pi's coding agent signs in to the Google AI Ultra plan, and renews the sign-in, with an OAuth
 * client Google approved for Pi only (`PI_GOOGLE_AI_ULTRA_CLIENT`), which `ModelRuntime.create`
 * always uses; other apps must register their own. Elflodge has none, so the Runner neither signs in
 * to the plan nor offers its models.
 */
export const GOOGLE_AI_ULTRA_PROVIDER = "google-ai-ultra";

/**
 * Makes Pi's coding-agent models on `credentials`, so a key or sign-in `login` saves, and a sign-in
 * Pi renews, reach every holder at its next model call. Kept until the scope closes, which retires
 * them, so they start no new sign-in renewal, and waits for the credential writes they started,
 * such as a renewed sign-in's, so a process that ends keeps the new tokens.
 */
export function acquireModelRuntime(
  credentials: CredentialStore,
): Effect.Effect<ModelRuntime, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.promise(() =>
      ModelRuntime.create({
        credentials,
        // No `models.json` from Pi's agent directory in the operator's home: the Runner is
        // configured by its environment, and a file Pi's own agent reads would change the Runner's
        // providers unseen. Without the file, Pi keeps its model catalog cache in memory too.
        modelsPath: null,
        // No model catalog from pi.dev as a runtime is made, which happens for every job: the
        // Runner offers Pi's built-in models, and a request would hold up each job's start.
        allowModelNetwork: false,
        // No availability snapshot as a runtime is made: it reads every provider's credentials, and
        // only `ModelRuntime`'s own snapshot readers use it (virtual-model routing, sign-in status),
        // which the Runner and pi-durable do not call, and the adapter only for a provider an
        // extension brings as an object, whose registration takes one; they ask for auth and
        // available models directly, which reads them fresh. Pi's own `auth-check` makes its
        // runtime so too.
        refreshOnCreate: false,
      }),
    ),
    (models) => Effect.promise(() => models.dispose()),
  );
}

/**
 * Has `models` call `provider`'s models at `baseUrl` with its API key alone, and keeps them there:
 * a sign-in, as one `login` saves while the Runner runs, never reaches that URL, and the extension
 * adapter refuses a job's extension that registers the provider. The startup check refuses what
 * the URL cannot serve, such as a saved sign-in, a provider that takes no API key, or Azure.
 */
export function pinProviderToUrlWithApiKey(models: ModelRuntime, provider: string, baseUrl: URL) {
  const definition = models.getProvider(provider);
  const apiKey = definition?.auth.apiKey;
  if (!definition || !apiKey) return;
  const url = baseUrl.href;
  const atUrl = <M extends { baseUrl: string }>(model: M): M => ({ ...model, baseUrl: url });
  // A native provider rather than settings through `registerProvider`: settings would keep the
  // provider's sign-in, and the extension adapter lets a job's extension replace settings for every
  // provider but a native one.
  models.registerNativeProvider({
    ...definition,
    baseUrl: url,
    auth: { apiKey },
    getModels: () => definition.getModels().map(atUrl),
    getAllModels: definition.getAllModels && (() => definition.getAllModels?.().map(atUrl) ?? []),
  });
}

/** The one provider whose models the Runner calls at another URL than its own. */
export interface ProviderAtUrl {
  provider: string;
  baseUrl: URL;
}

/**
 * Makes the models one job runs on, its own, so the providers its Pi extensions register reach no
 * other job, as Pi gives each session a runtime of its own; the models of `atUrl`'s provider, if
 * given, are pinned there (`pinProviderToUrlWithApiKey`). Kept until the scope closes, as
 * `acquireModelRuntime` keeps them.
 */
export function acquireJobModels(
  credentials: CredentialStore,
  atUrl?: ProviderAtUrl,
): Effect.Effect<ModelRuntime, never, Scope.Scope> {
  return acquireModelRuntime(credentials).pipe(
    Effect.tap((models) =>
      Effect.sync(() => {
        if (atUrl) pinProviderToUrlWithApiKey(models, atUrl.provider, atUrl.baseUrl);
      }),
    ),
  );
}

/**
 * The models the Runner offers now: every chat model of the providers `login` saved a credential
 * for, and of the providers its settings name (`named`), where Pi finds their authentication. A key
 * that is only in the environment offers nothing: it may be there for something else, and running
 * jobs on it spends money. Each comes with the thinking levels it has: given another, Pi would
 * change it at the call without saying so. Read afresh each time, and cheaply, as Pi renews no
 * sign-in for it, so a sign-in that no longer renews is still offered and fails its jobs.
 */
export function offeredModels(
  models: Models,
  credentials: CredentialStore,
  named: readonly string[],
): Effect.Effect<AvailableModels, Error> {
  return Effect.gen(function* () {
    const saved = yield* Effect.tryPromise({
      try: (signal) => credentials.list({ signal }),
      catch: ensureError,
    });
    const providers = new Set([...named, ...saved.map(({ providerId }) => providerId)]);
    providers.delete(GOOGLE_AI_ULTRA_PROVIDER);
    const offered = yield* Effect.forEach(providers, (provider) =>
      Effect.tryPromise({
        try: async (signal) => {
          const available = await models.getAvailable(provider, { signal });
          const levels = Record.fromIterableWith(available, (model) => [
            model.id,
            getSupportedThinkingLevels(model),
          ]);
          return [provider, levels] as const;
        },
        catch: ensureError,
      }),
    );
    return Object.fromEntries(offered.filter(([, levels]) => Object.keys(levels).length > 0));
  });
}
