import path from "node:path";

import { hook, ToolTask } from "@earendil-works/pi-durable";
import {
  type ExtensionHost,
  type PreparedExtensions,
  prepareExtensions,
  startExtensionHost,
} from "@elflodge/pi-durable-extension-adapter";
import type { RunnerCapabilities } from "contract";
import { Data, Effect, FileSystem, Option, Path, Result, Schema, Struct } from "effect";
import type { NonEmptyReadonlyArray } from "effect/Array";
import { ChildProcess } from "effect/process";
import ensureError from "ensure-error";
import { hashElement } from "folder-hash";

import { HttpUrl } from "./network.ts";
import { NodeServices, runCommand } from "./sandbox.ts";
import {
  CHATGPT_PROVIDER,
  describeWebSearch,
  planWebSearch,
  WEB_SEARCH_EXTENSION,
  WEB_SEARCH_SETTINGS,
  type JobsNetwork,
  type WebSearchCapability,
  withNetwork,
} from "./web-search.ts";

// Pi coding-agent extensions in jobs, through `@elflodge/pi-durable-extension-adapter` (ADR 0038):
// installed and bundled once as the Runner starts, run in a few worker threads the Runner's jobs
// share, and attached to each job's conversation while its agent runs.

/**
 * The directory in the Runner's data directory that holds the installed extensions: one folder per
 * set, named after what it installs, which holds the npm project npm installs them in, and what the
 * adapter writes as it bundles them (its `bundle` folder).
 */
const EXTENSIONS_DIR = "extensions";

/**
 * The folder of an installed set that holds the copy of the operator's npm project, apart from the
 * adapter's own output, which would otherwise replace a local package at the same path.
 */
const PROJECT_DIR = "project";

/**
 * Pi's agent directory for the extensions, in the Runner's data directory, which they are told of as
 * Pi tells extensions (`PI_CODING_AGENT_DIR`): where they read their settings, such as
 * pi-web-access's `web-search.json`, kept apart from the Runner's own files.
 */
const PI_AGENT_DIR = "pi-agent";

/**
 * The parts of an extensions folder that are not what npm installs: what an earlier install left
 * there, and the extensions' settings, which change without a new install.
 */
const NOT_INSTALLED = new Set(["node_modules", PI_AGENT_DIR]);

const ExtensionsManifest = Schema.fromJsonString(
  Schema.Struct({ dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
);

/**
 * pi-web-access's tools that take a proxy URL, `proxy`, which it checks for its scheme only, so a
 * model could route their requests through any host, past its guard against private addresses, and
 * `""` past a proxy the operator configured. Its `lockProxy` setting stops that only where a proxy
 * is configured: without one it fails every call. Checked on each upgrade of the pinned version.
 */
const PROXY_TOOLS = new Set(["web_search", "fetch_content", "source_check"]);

/** What a `fetch_content` call may name. pi-web-access skips a blank, which models send as filler. */
const FetchTarget = Schema.Trim.pipe(Schema.decodeTo(Schema.Union([Schema.Literal(""), HttpUrl])));
const decodeFetchTargets = Schema.decodeUnknownOption(
  Schema.Struct({
    url: Schema.optional(FetchTarget),
    urls: Schema.optional(Schema.Array(FetchTarget)),
  }),
);

/**
 * Refuses calls to pi-web-access's tools that would go past what the Runner holds jobs to, telling
 * the model what to do instead. The tools are known by name, so `planWebSearch` refuses settings
 * that rename them.
 *
 * - A call that names a proxy; one the operator configures for the extension still applies.
 * - A `fetch_content` of anything but web URLs: it reads local PDFs, and videos if the operator
 *   turns them on, in the Runner's process, outside the job's sandbox, and has no setting that stops
 *   that for local PDFs alone.
 * - A search that fetches its results' pages itself (`includeContent`, `source_check`'s
 *   `fetchContent`), which would open a local path given as a result's URL the same way; the model
 *   can fetch the results it wants with `fetch_content`.
 * - A search that asks for a summary (`workflow` other than `none`), which pi-web-access writes with
 *   a model through the Runner's credentials, outside the job's budget, and one that names the search
 *   provider's model (`model`): the operator's settings choose both, and the model may not spend
 *   beyond them.
 */
export const webAccessGuard = hook(ToolTask, {
  beforeTool: (call) => {
    if (PROXY_TOOLS.has(call.name) && call.arguments["proxy"] !== undefined)
      return { block: "Choosing a proxy is not allowed here: call the tool without `proxy`." };
    if (call.name === "fetch_content" && Option.isNone(decodeFetchTargets(call.arguments)))
      return {
        block:
          "fetch_content fetches only http and https URLs here: read local files with commands.",
      };
    const pages = { web_search: "includeContent", source_check: "fetchContent" }[call.name];
    if (pages !== undefined && call.arguments[pages])
      return {
        block: `Searches do not fetch pages here: call the tool without \`${pages}\`, then fetch the results you need with fetch_content.`,
      };
    const workflow = call.arguments["workflow"];
    if (call.name === "web_search" && workflow !== undefined && workflow !== "none")
      return { block: "Search summaries are not allowed here: call the tool without `workflow`." };
    if (call.name === "web_search" && call.arguments["model"] !== undefined)
      return {
        block: "Choosing the search model is not allowed here: call the tool without `model`.",
      };
    return undefined;
  },
});

/** An extension the Runner was told to load could not be installed or bundled. */
export class ExtensionsUnavailable extends Data.TaggedError("ExtensionsUnavailable")<{
  message: string;
}> {}

/** Where a Runner's extensions and their settings come from. */
export interface ExtensionFolders {
  /**
   * The extensions: an npm project that lists them as dependencies, with its `package-lock.json`,
   * and their default settings in `pi-agent`.
   */
  readonly extensions: string;
  /** The operator's own settings files, each in place of the default of the same name. */
  readonly settings?: string;
}

/** Where jobs may search, and on what the jobs' model runs, which `planWebSearch` decides from. */
export interface WebSearchSetting {
  /** The providers `RUNNER_WEB_SEARCH` names, if it is set. */
  readonly providers?: NonEmptyReadonlyArray<string>;
  /** The jobs' model's Pi provider. */
  readonly modelProvider: string;
}

/** The extensions the Runner prepared, and what it reports about them. */
export interface RunnerExtensions {
  /** The bundled extensions for the host, unless there are none. */
  readonly prepared?: PreparedExtensions;
  /** The packages installed, at their installed versions. */
  readonly packages: RunnerCapabilities["extensions"];
  /** What web search comes to, unless the Runner cannot tell: pi-web-access is not among them. */
  readonly webSearch?: WebSearchCapability;
}

/** No extensions, so no search. */
const NO_EXTENSIONS: RunnerExtensions = { packages: [], webSearch: { enabled: false } };

/**
 * Installs and bundles the extensions in `folders.extensions` as the Runner starts, and gives them
 * their settings: the set's defaults, each replaced by the operator's file of the same name, with
 * web search as `planWebSearch` decides and pi-web-access held to `network`, the jobs' network.
 *
 * npm installs the set once, with `npm ci`, which installs exactly the lockfile's versions and
 * checks each package's hash, into a folder of the data directory named after the set, so a Runner
 * restarted with the same set starts without the registry, and a changed set installs beside
 * nothing: earlier sets are removed. The folder is copied first, so it may be read-only and local
 * packages inside it keep their relative paths. The settings are copied at every start, so the
 * folders stay their only source; what extensions wrote in their agent directory does not survive a
 * restart. Fails, naming each extension and why, when any cannot be installed or bundled: a Runner
 * whose jobs lack an extension it was told to load would fail them in ways the operator never sees.
 */
export function prepareRunnerExtensions(
  dataDir: string,
  folders: ExtensionFolders | undefined,
  search: WebSearchSetting,
  network: JobsNetwork,
): Effect.Effect<RunnerExtensions, ExtensionsUnavailable> {
  if (folders === undefined) {
    return search.providers === undefined
      ? Effect.succeed(NO_EXTENSIONS)
      : Effect.fail(
          new ExtensionsUnavailable({
            message:
              "RUNNER_WEB_SEARCH is set, but no extensions search: RUNNER_EXTENSIONS_DIR is not set",
          }),
        );
  }
  const folder = folders.extensions;
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const realPath = (dir: string) =>
      fs
        .realPath(dir)
        .pipe(Effect.mapError((error) => unavailable(`${dir} cannot be read`, error)));
    // The Runner replaces what it keeps in its data directory, so a folder there, or one holding
    // it, would lose its files or be copied with the data; their real paths, as a symbolic link
    // could hide either inside the other.
    const source = yield* realPath(folder);
    const settings = folders.settings === undefined ? undefined : yield* realPath(folders.settings);
    const data = yield* fs.makeDirectory(dataDir, { recursive: true }).pipe(
      Effect.andThen(fs.realPath(dataDir)),
      Effect.mapError((error) => unavailable(`${dataDir} cannot be read`, error)),
    );
    const contains = (parent: string, child: string) =>
      Option.isSome(paths.resolveWithin(parent, paths.relative(parent, child)));
    for (const [name, dir] of [
      ["extensions folder", source],
      ["extension settings folder", settings],
    ] as const) {
      if (dir !== undefined && (contains(dir, data) || contains(data, dir)))
        return yield* new ExtensionsUnavailable({
          message: `The ${name} ${dir} and RUNNER_DATA_DIR ${data} must not contain one another`,
        });
    }
    const manifest = yield* fs.readFileString(path.join(source, "package.json")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ExtensionsManifest)),
      Effect.mapError((error) => unavailable(`${source}/package.json cannot be read`, error)),
    );
    const names = Object.keys(manifest.dependencies ?? {});
    const agentDir = path.resolve(dataDir, PI_AGENT_DIR);
    yield* replaceSettings(source, settings, agentDir).pipe(
      Effect.mapError((error) => unavailable("Their settings cannot be copied", error)),
    );
    const webSearch = yield* configureWebSearch(agentDir, settings, search, {
      network,
      installed: names.includes(WEB_SEARCH_EXTENSION),
    });
    // Given jobs' proxy, pi-web-access sends every request through curl (`withNetwork`), and
    // without it each would fail in the job.
    if (names.includes(WEB_SEARCH_EXTENSION) && network.proxy && network.settings.mode === "open") {
      // `curl --version` fails only when curl is missing, which its error says less plainly.
      const { failure } = yield* runCommand(ChildProcess.make("curl", ["--version"]));
      if (failure !== undefined)
        return yield* new ExtensionsUnavailable({
          message:
            "pi-web-access sends its requests through curl, which is not installed. Install curl (see the runner's README)",
        });
    }
    if (names.length === 0) return NO_EXTENSIONS;
    const installed = yield* installReplacingOthers(source, path.resolve(dataDir, EXTENSIONS_DIR));
    const packageDir = (name: string) => path.join(installed, PROJECT_DIR, "node_modules", name);
    const sourceOf = new Map(names.map((name) => [packageDir(name), name]));
    const prepared = yield* Effect.tryPromise({
      try: (signal) =>
        prepareExtensions({
          sources: [...sourceOf.keys()],
          // Their bundled entries are written beside their sources, inside `dir`, so files a package
          // reads relative to itself are where it looks; the adapter's own output goes beside the
          // project.
          dir: installed,
          signal,
        }),
      catch: (error) => unavailable("The extensions cannot be prepared", error),
    });
    if (prepared.failures.length > 0) {
      return yield* new ExtensionsUnavailable({
        message: `These extensions cannot be prepared: ${describeFailures(
          prepared.failures.map((failure) => ({
            ...failure,
            source: sourceOf.get(failure.source) ?? failure.source,
          })),
        )}`,
      });
    }
    // The versions npm installed, which the manifest may give as ranges or paths. A package without
    // one, as a local folder may be, is named alone.
    const versions = yield* Effect.forEach(names, (name) =>
      fs.readFileString(path.join(packageDir(name), "package.json")).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(InstalledPackage)),
        Effect.map(({ version }) => (version === undefined ? { name } : { name, version })),
        Effect.mapError((error) => unavailable(`${name}'s package.json cannot be read`, error)),
      ),
    );
    // Without its settings file, pi-web-access runs on its own defaults.
    const searching = names.includes(WEB_SEARCH_EXTENSION)
      ? (webSearch ?? describeWebSearch({}))
      : undefined;
    return {
      prepared,
      packages: versions,
      ...(searching === undefined ? {} : { webSearch: searching }),
    };
  }).pipe(Effect.provide(NodeServices));
}

const InstalledPackage = Schema.fromJsonString(
  Schema.Struct({ version: Schema.optional(Schema.String) }),
);

/**
 * Applies `planWebSearch` and `access.network` to pi-web-access's settings in the agent directory,
 * logs what web search does and returns what it comes to. Without its settings file there is no
 * search to plan, and `RUNNER_WEB_SEARCH` then has no extension to go through; if the set
 * installs pi-web-access (`access.installed`), the network goes in a file of its own, which
 * pi-web-access completes with its defaults.
 */
function configureWebSearch(
  agentDir: string,
  settingsDir: string | undefined,
  search: WebSearchSetting,
  access: { readonly network: JobsNetwork; readonly installed: boolean },
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = path.join(agentDir, WEB_SEARCH_SETTINGS);
    if (!(yield* fs.exists(file))) {
      if (search.providers !== undefined)
        return yield* new ExtensionsUnavailable({
          message: `RUNNER_WEB_SEARCH is set, but the extensions have no ${WEB_SEARCH_SETTINGS} to search with`,
        });
      const held = access.installed ? yield* heldToNetwork({}, access.network) : undefined;
      if (held) yield* fs.writeFileString(file, JSON.stringify(held, undefined, 2));
      return undefined;
    }
    const settings = yield* fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(SettingsFile)),
      Effect.mapError((error) => unavailable(`${WEB_SEARCH_SETTINGS} cannot be read`, error)),
    );
    const chosen =
      settingsDir !== undefined && (yield* fs.exists(path.join(settingsDir, WEB_SEARCH_SETTINGS)));
    // A ChatGPT sign-in is the only way `openai-codex` signs in, and the Runner does not start
    // without one.
    const plan = planWebSearch({
      settings,
      chosen,
      providers: search.providers,
      subscription: search.modelProvider === CHATGPT_PROVIDER ? search.modelProvider : undefined,
    });
    if (Result.isFailure(plan)) return yield* new ExtensionsUnavailable({ message: plan.failure });
    const { settings: planned, capability, message, warning } = plan.success;
    const written = (yield* heldToNetwork(planned ?? settings, access.network)) ?? planned;
    if (written) yield* fs.writeFileString(file, JSON.stringify(written, undefined, 2));
    yield* warning ? Effect.logWarning(message) : Effect.logInfo(message);
    return capability;
  }).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.fail(unavailable(`${WEB_SEARCH_SETTINGS} cannot be applied`, error)),
    ),
  );
}

/** `withNetwork`, failing as the other extension checks do. */
const heldToNetwork = (settings: Record<string, unknown>, network: JobsNetwork) =>
  Effect.fromResult(withNetwork(settings, network)).pipe(
    Effect.mapError((message) => new ExtensionsUnavailable({ message })),
  );

const SettingsFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/**
 * Installs the npm project in `source` into a folder of `dir` named after it, in its `project`
 * folder, unless an earlier start installed the same set, and removes every other folder there.
 * Returns the folder.
 */
function installReplacingOthers(source: string, dir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const installed = path.join(dir, yield* installKey(source));
    yield* fs.makeDirectory(dir, { recursive: true });
    // Earlier sets, and an install a stop interrupted, which never got its final name.
    for (const entry of yield* fs.readDirectory(dir)) {
      if (path.join(dir, entry) !== installed)
        yield* fs.remove(path.join(dir, entry), { recursive: true });
    }
    if (yield* fs.exists(installed)) return installed;
    const partial = `${installed}.partial`;
    const project = path.join(partial, PROJECT_DIR);
    yield* fs.copy(source, project);
    for (const entry of NOT_INSTALLED)
      yield* fs.remove(path.join(project, entry), { recursive: true, force: true });
    // As Pi installs a package: without its development dependencies, nor the Pi packages
    // extensions declare as peers, which Pi supplies (the folder's `.npmrc` says so too, for the
    // lockfile). npm ci refuses a folder without a lockfile, naming it.
    const { failure } = yield* runCommand(
      ChildProcess.make(
        "npm",
        ["ci", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"],
        { cwd: project },
      ),
    );
    if (failure !== undefined)
      return yield* new ExtensionsUnavailable({
        message: `npm could not install the extensions: ${failure}`,
      });
    yield* fs.rename(partial, installed);
    return installed;
  }).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.fail(unavailable("The extensions cannot be installed", error)),
    ),
  );
}

/**
 * What identifies the set the npm project in `source` installs: a hash of its files, and the Node
 * ABI and platform its native add-ons were built for, so a Runner on another Node installs afresh.
 */
function installKey(source: string) {
  // The folders the install leaves out, at the top only, as a local package may hold its own.
  const left = new Set([...NOT_INSTALLED].map((entry) => path.join(source, entry)));
  return Effect.tryPromise({
    try: () =>
      hashElement(source, {
        algo: "sha256",
        encoding: "hex",
        folders: {
          exclude: (folder) => left.has(folder),
          matchBasename: false,
          matchPath: true,
          ignoreRootName: true,
        },
        files: { ignoreRootName: true },
      }),
    catch: (error) => unavailable("The extensions folder cannot be read", error),
  }).pipe(
    Effect.map(
      ({ hash }) =>
        `${hash.slice(0, 16)}-node${process.versions.modules}-${process.platform}-${process.arch}`,
    ),
  );
}

/**
 * Replaces the extensions' agent directory with a copy of the `pi-agent` folder in `source`, if any,
 * then each entry of `settings`, if given, in place of the one of the same name: an operator's file
 * is used as written, as in Pi, not merged with the default.
 */
function replaceSettings(source: string, settings: string | undefined, agentDir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(agentDir, { recursive: true, force: true });
    const defaults = path.join(source, PI_AGENT_DIR);
    if (yield* fs.exists(defaults)) yield* fs.copy(defaults, agentDir);
    else yield* fs.makeDirectory(agentDir, { recursive: true });
    if (settings === undefined) return;
    for (const entry of yield* fs.readDirectory(settings)) {
      yield* fs.remove(path.join(agentDir, entry), { recursive: true, force: true });
      yield* fs.copy(path.join(settings, entry), path.join(agentDir, entry));
    }
  });
}

function unavailable(what: string, error: unknown) {
  return new ExtensionsUnavailable({ message: `${what}: ${ensureError(error).message}` });
}

/** Each extension that failed, and why, in one line. */
export function describeFailures(failures: readonly { source: string; message: string }[]) {
  return failures.map(({ source, message }) => `${source}: ${message}`).join("; ");
}

/**
 * Runs `prepared`'s extensions for the Runner's jobs until the scope closes, which closes every
 * job's extensions still attached and stops their workers.
 */
export function startRunnerExtensions(dataDir: string, prepared: PreparedExtensions) {
  const agentDir = path.resolve(dataDir, PI_AGENT_DIR);
  return Effect.acquireRelease(
    Effect.sync(() =>
      startExtensionHost({
        prepared,
        // Extensions are the operator's code, as trusted as the Runner: they see its environment,
        // but for `NO_PROXY` and `GCE_METADATA_HOST`, whose hosts pi-web-access would reach
        // directly, past jobs' proxy (`withNetwork`).
        workerOptions: {
          env: {
            ...Struct.omit(process.env, ["NO_PROXY", "no_proxy", "GCE_METADATA_HOST"]),
            PI_CODING_AGENT_DIR: agentDir,
          },
        },
      }),
    ),
    (host: ExtensionHost) => Effect.promise(() => host.close()),
  );
}
