import { excludeCidr } from "cidr-tools";
import type { RunnerCapabilities } from "contract";
import { Array, Option, Predicate, Result, Schema } from "effect";
import type { NonEmptyReadonlyArray } from "effect/Array";
import { apply as applyMergePatch } from "tiny-merge-patch";

import { isSingleAddress, type NetworkSettings } from "./network.ts";

// What the Runner reads and changes in pi-web-access's settings file, as of the version the image's
// folder pins: whether web search is on, through which providers, and with which credentials, and
// what its requests may reach. Checked on each upgrade of that version (ADR 0039).

/** The extension package jobs search the web through. */
export const WEB_SEARCH_EXTENSION = "pi-web-access";

/** pi-web-access's settings file in the extensions' agent directory. */
export const WEB_SEARCH_SETTINGS = "web-search.json";

/**
 * The Pi provider whose sign-in is always a ChatGPT subscription, which pi-web-access can search
 * through. Not `openai` signed in with ChatGPT: `login --with-api-key` can replace that sign-in with a
 * key while the Runner runs, and its searches would then be billed to the key until it restarts.
 */
export const CHATGPT_PROVIDER = "openai-codex";

/** pi-web-access's name for search through OpenAI, by a sign-in or a key. */
const OPENAI_SEARCH = "openai";

const TURN_ON =
  "To turn it on for every job, name the providers jobs may use in RUNNER_WEB_SEARCH, such as brave, with their keys in the Runner's environment (apps/runner/README.md).";

type Settings = { readonly [key: string]: unknown };

export interface WebSearchInput {
  /** The settings the extensions would read: the set's defaults, or the operator's own file. */
  readonly settings: Settings;
  /** Whether the operator gave these settings, in the settings folder, rather than the set's defaults. */
  readonly chosen: boolean;
  /** The providers `RUNNER_WEB_SEARCH` names, if it is set. */
  readonly providers: NonEmptyReadonlyArray<string> | undefined;
  /** Whether the Runner holds a ChatGPT sign-in as it starts. */
  readonly signedInToChatGpt: boolean;
}

export interface WebSearchPlan {
  /** Settings to write in place of the defaults, when the Runner turns search on. */
  readonly settings?: Settings;
  /** What the Runner reports jobs can do with these settings. */
  readonly capability: WebSearchCapability;
  /** What the operator is told as the Runner starts. */
  readonly message: string;
  /** Whether the operator is warned rather than told. */
  readonly warning?: boolean;
}

/**
 * What the Runner does with pi-web-access's settings and says about them, or why it refuses to
 * start. `RUNNER_WEB_SEARCH` and the operator's own file each choose where jobs search, so both
 * together are refused rather than one silently ignored. Without either, search is off, except for
 * jobs whose model runs on a ChatGPT subscription, which search through it (`withheldTools`): no
 * money per search, and queries go to the company that already answers the jobs, as pi-web-access
 * itself does by default. That holds whether or not the Runner is signed in yet, as it can be while it
 * runs and only a job on that sign-in's models searches.
 */
export function planWebSearch(input: WebSearchInput): Result.Result<WebSearchPlan, string> {
  const { settings, chosen, providers, signedInToChatGpt } = input;
  if (providers !== undefined) {
    if (chosen) {
      return Result.fail(
        "RUNNER_WEB_SEARCH and web-search.json in RUNNER_EXTENSION_SETTINGS_DIR both choose where jobs search: remove one",
      );
    }
    const also =
      signedInToChatGpt && !providers.includes(OPENAI_SEARCH)
        ? ` The ChatGPT subscription the Runner is signed in to can also search: add ${OPENAI_SEARCH} to RUNNER_WEB_SEARCH.`
        : "";
    return Result.succeed({
      ...searchThrough(settings, providers, signedInToChatGpt),
      message: `Web search is on through ${providers.join(", ")}.${also}`,
    });
  }
  if (!chosen && !isOn(settings)) {
    const { settings: pinned, capability } = searchThrough(settings, [OPENAI_SEARCH], true);
    return Result.succeed({
      // Every job gets pi-web-access's tools from its first request. On models that take tools
      // mid-conversation it would start with `web_enable` alone, which offers search and answers with
      // an error in a job without the tools that search. Deferred tools need that loader too.
      settings: patched(pinned, { toolActivation: "eager", toolExposure: null }),
      capability: { ...capability, onlyForModelsOf: CHATGPT_PROVIDER },
      message: `Web search is off, except for jobs whose model runs on a ChatGPT subscription (${CHATGPT_PROVIDER}), which search through it and use its limits. ${TURN_ON}`,
    });
  }
  const source = chosen ? " web-search.json in RUNNER_EXTENSION_SETTINGS_DIR chooses it." : "";
  const capability = describeWebSearch(settings);
  if (!capability.enabled) {
    return Result.succeed({
      capability,
      message: `Web search is off.${chosen ? source : ` ${TURN_ON}`}`,
    });
  }
  const allowed = capability.allowedProviders;
  return Result.succeed(
    allowed === undefined
      ? {
          capability,
          warning: true,
          message:
            "Web search may use any provider pi-web-access finds a key for, keyless ones included: name the providers jobs may use in webSearch.allowedProviders in web-search.json.",
        }
      : { capability, message: `Web search is on through ${allowed.join(", ")}.${source}` },
  );
}

/** What the Runner reports about web search. */
export type WebSearchCapability = NonNullable<RunnerCapabilities["webSearch"]>;

/**
 * The bounds of web search under settings the Runner did not write: whether jobs can search, and
 * the only providers they may reach. Which provider or credential a search uses depends on each
 * search (the job's model may name providers, defaults and routing fall back on failures), so none
 * is predicted. An OpenAI search is reported as possibly billed to a key: only the Runner's own
 * confinement to a ChatGPT subscription rules that out (`planWebSearch`).
 */
export function describeWebSearch(settings: Settings): WebSearchCapability {
  if (!isOn(settings)) return { enabled: false };
  const allowedProviders = providerList(fieldsOf(settings["webSearch"])["allowedProviders"]);
  if (allowedProviders === undefined) return { enabled: true, openai: { mayUseApiKey: true } };
  return {
    enabled: true,
    allowedProviders,
    ...(allowedProviders.includes(OPENAI_SEARCH) ? { openai: { mayUseApiKey: true } } : {}),
  };
}

/** Search providers as pi-web-access reads a list of them: trimmed and lowercased. */
const providerList = (value: unknown) =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.Array(Schema.String))(value).pipe(
      Option.map((names) => Array.dedupe(names.map((name) => name.trim().toLowerCase()))),
    ),
  );

/**
 * Whether jobs can search, as pi-web-access decides for each of its two searching tools,
 * `web_search` and `source_check`: the tool's own switch, else the shared one, else on. A value
 * that is not a boolean counts as unset, as it does there.
 */
function isOn(settings: Settings) {
  return (["webSearch", "sourceCheck"] as const).some(
    (tool) =>
      flag(fieldsOf(fieldsOf(settings["tools"])[tool])["enabled"]) ??
      flag(fieldsOf(settings["webSearch"])["enabled"]) ??
      true,
  );
}

/** `value`'s fields, or none when it is not an object, as a mistyped setting may be. */
const fieldsOf = (value: unknown): Settings => (Predicate.isObject(value) ? value : {});

const flag = (value: unknown) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Boolean)(value));

/**
 * `settings` changed by `patch`, a JSON Merge Patch (RFC 7396): objects merge, other values replace,
 * `null` removes a setting, and one that is not an object where the patch has one, as a mistyped
 * setting may be, becomes one. The result shares the settings it leaves unchanged with `settings`.
 */
const patched = (settings: Settings, patch: Settings): Settings => applyMergePatch(settings, patch);

/**
 * `settings` with search on through exactly `providers`, and what the Runner reports of them. The
 * report says no key pays exactly when these settings pin OpenAI searches to the subscription, so
 * both come from one decision.
 */
function searchThrough(
  settings: Settings,
  providers: readonly string[],
  onSubscription: boolean,
): { settings: Settings; capability: WebSearchCapability } {
  const openai = providers.includes(OPENAI_SEARCH);
  const pinned = openai && onSubscription;
  return {
    settings: withSearch(settings, providers, pinned),
    capability: {
      enabled: true,
      allowedProviders: [...providers],
      ...(openai ? { openai: { mayUseApiKey: !pinned } } : {}),
    },
  };
}

/**
 * `settings` with search on through exactly `providers`, tried in that order, and OpenAI searches
 * pinned to the ChatGPT sign-in if `pinned`. pi-web-access's automatic choice skips the providers
 * it calls explicit-only even when they are allowed, so the list is its routing as well as its
 * allowlist; a single default provider would override the routing, so none is kept.
 */
function withSearch(settings: Settings, providers: readonly string[], pinned: boolean) {
  return patched(settings, {
    provider: null,
    searchProvider: null,
    tools: { webSearch: { enabled: true }, sourceCheck: { enabled: true } },
    webSearch: { allowedProviders: providers },
    searchRouting: {
      providers,
      // As pi-web-access's own routing example: on to the next provider when one is down, out of
      // quota, unreachable, answers badly or cannot serve the request, such as a domain filter.
      fallbackOn: ["transient", "quota", "network", "invalid-response", "unsupported"],
    },
    // Only the subscription's sign-in, never a key: with provider URL reuse, pi-web-access refuses
    // to search when that sign-in fails rather than fall back to `openaiApiKey` or `OPENAI_API_KEY`.
    // An explicit Responses URL turns that reuse off, so none is kept.
    ...(pinned
      ? {
          openaiResponsesUrl: null,
          openaiSearchProviders: [CHATGPT_PROVIDER],
          openaiUseProviderBaseUrl: true,
        }
      : {}),
  });
}

/** pi-web-access's tools that search. */
const SEARCH_TOOLS = ["web_search", "source_check"];

/**
 * The tools a job on `provider`'s models is not given: those that search, where only another
 * provider's jobs may (`onlyForModelsOf`). pi-web-access reads one settings file for every job, and
 * its own switch for this, `searchRouting.useCurrentModel`, neither covers a call that names a
 * provider nor tells a subscription from an API key.
 */
export function withheldTools(
  search: WebSearchCapability | undefined,
  provider: string,
): readonly string[] {
  const only = search?.onlyForModelsOf;
  return only === undefined || only === provider ? [] : SEARCH_TOOLS;
}

/** Jobs' network, as the Runner holds pi-web-access to it. */
export interface JobsNetwork {
  readonly settings: NetworkSettings;
  /** sandbox-runtime's proxy for the Runner's own requests, when jobs run in a sandbox. */
  readonly proxy: string | undefined;
}

/**
 * pi-web-access's own User-Agent for pages, `DEFAULT_FETCH_CONTENT_USER_AGENT` in its
 * `ssrf-protection.ts`, which it does not export: through `fetchContent.curl` it sends only
 * a configured one, so that curl-impersonate keeps its browser's, and pages would otherwise see
 * curl's.
 */
const PI_WEB_ACCESS_USER_AGENT = "OpenAI File Downloader, XaiImageApiFetch/1.0";

/**
 * The addresses pi-web-access fetches without its proxy, as `isProxyBypassedUrl` in its `utils.ts`
 * lists them, `metadata.google.internal` resolving to the last.
 */
const PROXY_BYPASSED = ["127.0.0.1/32", "::1/128", "169.254.169.254/32"];

/**
 * `settings` held to what jobs' sandboxes allow, or `undefined` when that changes nothing, or why
 * they cannot be. pi-web-access runs in the Runner's process, outside every sandbox.
 *
 * It reads no files for jobs (ADR 0039): it opens local PDFs and videos anywhere on the host, and
 * `pdf.enabled` and `video.enabled` are its only settings that stop it, whichever tool is given the
 * path, by the model or by a search result. The first turns off PDFs from the web too, which jobs
 * download and read in their sandbox. The rest is jobs' network (ADR 0041).
 *
 * In either mode, GitHub cloning and the `gh` lookups of issues and pull requests are off: `git`
 * and `gh` reach GitHub themselves, past any proxy and past the checks below, even for a URL whose
 * scheme pi-web-access does not fetch, such as `ftp://github.com/…`; pages on GitHub are fetched as
 * other pages are.
 *
 * With no network, pi-web-access fetches no page, while search, through providers the operator
 * chose, keeps working, with the page text a provider returns beside its results. `fetch_content`
 * is off, and `fetchContent.domainPolicy` allows only `invalid`, a name reserved never to resolve
 * (RFC 6761), and denies it too, as the allow list also matches names under it and the deny list
 * wins. That refuses every page before it is looked up or fetched, by pi-web-access or
 * through a fetching service: the pages `web_search` adds to what a provider returned
 * (`includeContent`), `source_check`'s, and those of `mode: "raw"`. It gets no proxy, which would
 * carry the providers' requests too, and refuse them.
 *
 * Open, with a sandbox, every request goes through sandbox-runtime's proxy, which refuses what it
 * refuses jobs' commands: `proxy` names it, `lockProxy` keeps a call from naming another, and
 * `ssrf.trustEnvProxy` lets the proxy, which checks the address it dials, judge a name in place of
 * pi-web-access's narrower check of its own resolution. IP literals and `localhost` are still
 * checked by pi-web-access first. With a proxy, pi-web-access sends every request through curl;
 * `fetchContent.curl` names it for pages too, so that curl stops at the PDF size limit
 * (`--max-filesize`) rather than download a page whole before Node rejects it, with
 * pi-web-access's own User-Agent unless the operator set one. An operator's own `proxy` would be
 * replaced, so it is refused; the Runner's `HTTPS_PROXY` reaches sandbox-runtime's proxy as its
 * upstream, which then resolves names itself, so the address checks on names no longer apply.
 *
 * The exception ranges are `ssrf.allowRanges`, the ranges pi-web-access's own guard lets through,
 * and `parseException` refused the `/0` that pi-web-access refuses. pi-web-access reaches some
 * addresses without jobs' proxy, so an exception opens them only as the proxy would and as
 * `allowRanges` can say: named alone, on every port. A range covering them leaves them out, as
 * they open to jobs only when named alone, and so does an address opened on one port, as
 * `allowRanges` has no ports; elsewhere jobs' proxy holds pi-web-access to an exception's port. An
 * operator's own `allowRanges` is refused, as pi-web-access would reach some of them, such as
 * `127.0.0.1`, without jobs' proxy.
 */
export function heldToSandbox(
  settings: Settings,
  network: JobsNetwork,
): Result.Result<Settings | undefined, string> {
  const { mode, exceptions } = network.settings;
  // Without a sandbox, jobs' commands reach every file and address, and the Runner refuses to start
  // with either network setting, so there is nothing to hold pi-web-access to.
  if (network.proxy === undefined) return Result.succeed(undefined);
  const always = {
    pdf: { enabled: false },
    video: { enabled: false },
    githubClone: { enabled: false },
    githubPrIssue: { enabled: false },
  };
  if (mode === "none") {
    return Result.succeed(
      patched(settings, {
        ...always,
        tools: { fetchContent: { enabled: false } },
        fetchContent: { domainPolicy: { allow: ["invalid"], deny: ["invalid"] } },
      }),
    );
  }
  if (Predicate.isNotNullish(settings["proxy"]))
    return Result.fail(
      `${WEB_SEARCH_SETTINGS} sets proxy, which the Runner replaces to hold pi-web-access to jobs' network; give the Runner HTTPS_PROXY instead, which jobs' proxy sends requests on to, and which then resolves names itself, so neither jobs' commands nor pi-web-access have their names checked against the refused addresses`,
    );
  const ssrf = fieldsOf(settings["ssrf"]);
  if (Predicate.isNotNullish(ssrf["allowRanges"]))
    return Result.fail(
      `${WEB_SEARCH_SETTINGS} sets ssrf.allowRanges, which would let pi-web-access past its own address checks, and reach some addresses, such as 127.0.0.1, without jobs' proxy; open ranges with RUNNER_NETWORK_EXCEPTIONS instead, which the Runner gives pi-web-access too`,
    );
  const opened = exceptions.flatMap(({ range, port }) =>
    port === undefined && isSingleAddress(range) ? [range] : excludeCidr([range], PROXY_BYPASSED),
  );
  const allowRanges = opened.length === 0 ? {} : { allowRanges: opened };
  const fetchContent = fieldsOf(settings["fetchContent"]);
  // pi-web-access reads a `null` as unset.
  const curl = Predicate.isNullish(fetchContent["curl"])
    ? { curl: ["curl"], userAgent: fetchContent["userAgent"] ?? PI_WEB_ACCESS_USER_AGENT }
    : {};
  return Result.succeed(
    patched(settings, {
      ...always,
      proxy: network.proxy,
      lockProxy: true,
      ssrf: { ...allowRanges, trustEnvProxy: true },
      fetchContent: curl,
    }),
  );
}
