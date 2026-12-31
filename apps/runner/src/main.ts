import { randomUUID } from "node:crypto";
import path from "node:path";

import type { AuthInteraction } from "@earendil-works/pi-ai";
import { CredentialSynchronizationError } from "@earendil-works/pi-coding-agent";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
// The shared package rather than `@effect/platform-node`, whose required `redis` peer the Runner
// would install without using.
import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";
import * as NodeTerminal from "@effect/platform-node-shared/NodeTerminal";
import { getDotPath } from "@standard-schema/utils";
import {
  Array,
  Config,
  ConfigProvider,
  Data,
  Effect,
  FileSystem,
  Layer,
  Latch,
  Option,
  Redacted,
  Runtime,
  Schema,
  SchemaGetter,
  SchemaIssue,
  Terminal,
} from "effect";
import { Command, Flag } from "effect/cli";
import * as Prompt from "effect/cli/Prompt";

import packageJson from "../package.json" with { type: "json" };
import { createRunnerAuth, howToOffer, providerAtUrl, readApiKey } from "./auth.ts";
import { fileCredentialStore } from "./credentials.ts";
import { DEFAULT_NETWORK_SETTINGS, DEFAULT_SANDBOX_SETTINGS, runRunner } from "./index.ts";
import { acquireJobModels, acquireModelRuntime, offeredModels } from "./models.ts";
import { formatException, NETWORK_MODES, NetworkException, parseException } from "./network.ts";
import { checkSandbox } from "./sandbox.ts";

// Runs a Runner from the environment; `register` discards its own key and registers it again, and
// `login` signs in to a model provider. A stop signal interrupts
// a Runner: it closes its connection, so the hub drops it at once, and stops its jobs. Effect's Node
// runtime logs a failure's cause and sets the exit code. Providers and models are named as Pi names
// them; Pi reads a provider's key from the environment, or uses what `login` saved.

/**
 * What `error`, a missing or malformed setting, finds wrong with the settings, on one line, as the
 * hub and the CLI report their own: each setting it names, then the problem. Each of the three
 * keeps a copy, as the contract they share has no Effect (ADR 0022).
 */
function settingsProblems(error: Config.ConfigError): string {
  if (!Schema.isSchemaError(error.cause)) return error.message;
  const { issues } = SchemaIssue.makeFormatterStandardSchemaV1()(error.cause.issue);
  return issues
    .map((issue) => {
      const setting = getDotPath(issue);
      return setting === null ? issue.message : `${setting}: ${issue.message}`;
    })
    .join("; ");
}

/** The file in the Runner's data directory holding its provider credentials. */
const CREDENTIALS_FILE = "auth.json";

/** The file in the Runner's data directory holding the ID a provider knows this installation by. */
const INSTALLATION_FILE = "installation_id";

/** Where the Runner keeps what must survive restarts. */
const dataDirSetting = Config.String("RUNNER_DATA_DIR").pipe(Config.withDefault("data"));

/**
 * `RUNNER_MODEL_BASE_URL`: where the Runner calls the models of the one provider
 * `RUNNER_MODEL_PROVIDERS` names instead of the provider's own URL, if anywhere (`providerAtUrl`).
 */
const modelBaseUrlSetting = Config.schema(
  Schema.URL.check(
    Schema.makeFilter((url) => url.protocol === "http:" || url.protocol === "https:", {
      message: "Not an http: or https: URL",
    }),
  ),
  "RUNNER_MODEL_BASE_URL",
).pipe(Config.option);

/**
 * `RUNNER_EXTENSIONS_DIR`: the folder of the Pi extensions every job runs with, an npm project
 * listing them as dependencies with its lockfile, and their default settings in `pi-agent`; none
 * unless given. `RUNNER_EXTENSION_SETTINGS_DIR`: the operator's own settings files for them, which
 * need the extensions.
 */
const extensionsSetting = Config.all({
  extensions: Config.NonEmptyString("RUNNER_EXTENSIONS_DIR").pipe(Config.option),
  settings: Config.NonEmptyString("RUNNER_EXTENSION_SETTINGS_DIR").pipe(Config.option),
});

/**
 * Providers' names separated by commas. Split here rather than by `Config.Array`, which also accepts
 * a structured array and so adds "Expected array" to every error in an environment value.
 */
const ProviderNames = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Array(
      Schema.Trim.pipe(
        Schema.check(Schema.isNonEmpty({ message: "Expected a provider's name between commas" })),
      ),
    ).pipe(Schema.refine(Array.isReadonlyArrayNonEmpty, { message: "Expected a provider's name" })),
    {
      decode: SchemaGetter.split(),
      encode: SchemaGetter.transform((names: readonly string[]) => names.join(",")),
    },
  ),
);

/**
 * `RUNNER_MODEL_PROVIDERS`: the model providers the Runner offers beside those it is signed in to
 * with `login`, as Pi names them, such as `openrouter`: those whose keys are in its environment.
 */
const modelProvidersSetting = Config.schema(ProviderNames, "RUNNER_MODEL_PROVIDERS").pipe(
  Config.map((names): readonly string[] => Array.dedupe(names)),
  Config.withDefault([]),
);

/**
 * `RUNNER_WEB_SEARCH`: the providers jobs may search the web through, such as `brave,exa`,
 * lowercased as pi-web-access reads them, and each named once.
 */
const webSearchSetting = Config.schema(ProviderNames, "RUNNER_WEB_SEARCH").pipe(
  Config.map((names) => Array.dedupe(Array.map(names, (name) => name.toLowerCase()))),
  Config.option,
);

/**
 * Reads `RUNNER_WEB_SEARCH` from the process's environment, keeping an empty value, which Effect
 * otherwise reads as unset: an empty value, such as a template's unfilled variable, may be meant as
 * "off", and unset leaves search on for jobs on a ChatGPT subscription, so the Runner refuses it
 * instead.
 * Unlike the other settings, it ignores a `ConfigProvider` the caller provides: keeping empty
 * values is an option of the provider, not of one setting, and keeping them for every setting
 * would change how the others read.
 */
const readWebSearch = webSearchSetting.parse(
  ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
);

/**
 * An entry of `RUNNER_NETWORK_EXCEPTIONS`, read as `parseException` reads it, or the issue naming
 * what is wrong with it.
 */
const NetworkExceptionEntry = Schema.Trim.pipe(
  Schema.decodeTo(NetworkException, {
    decode: SchemaGetter.transformEffect((entry: string, options) =>
      parseException(entry).pipe(
        Effect.mapError(
          (invalid) => new SchemaIssue.InvalidValue({ message: invalid.message }, entry, options),
        ),
      ),
    ),
    encode: SchemaGetter.transform(formatException),
  }),
);

/**
 * `RUNNER_NETWORK_EXCEPTIONS`: the address ranges jobs may reach although they are local or
 * private, separated by commas, such as `10.20.0.0/16,192.168.1.10:8080`, a range on every port
 * and a single address, a `/32` or `/128`, on every port or the one it names. Split as
 * `ProviderNames` is, for the same reason.
 */
const networkExceptionsSetting = Config.schema(
  Schema.String.pipe(
    Schema.decodeTo(Schema.Array(NetworkExceptionEntry), {
      decode: SchemaGetter.split(),
      encode: SchemaGetter.transform((ranges: readonly string[]) => ranges.join(",")),
    }),
  ),
  "RUNNER_NETWORK_EXCEPTIONS",
).pipe(Config.map(Array.dedupe), Config.withDefault(DEFAULT_NETWORK_SETTINGS.exceptions));

/** The Runner's settings, read from the environment by Effect's default `Config` source. */
const runnerSettings = Config.all({
  hubUrl: Config.URL("HUB_URL"),
  registrationKey: Config.Redacted("RUNNER_REGISTRATION_KEY"),
  dataDir: dataDirSetting,
  maxJobs: Config.Int("RUNNER_MAX_JOBS").pipe(Config.option),
  modelProviders: modelProvidersSetting,
  modelBaseUrl: modelBaseUrlSetting,
  // Separated as `PATH` is, by `:` (`;` on Windows).
  extraReadPaths: Config.String("RUNNER_JOB_READ_PATHS").pipe(
    Config.map((paths) => paths.split(path.delimiter).filter(Boolean)),
    Config.withDefault(DEFAULT_SANDBOX_SETTINGS.extraReadPaths),
  ),
  jobMemoryLimit: Config.NonEmptyString("RUNNER_JOB_MEMORY_LIMIT").pipe(
    Config.withDefault(DEFAULT_SANDBOX_SETTINGS.jobMemoryLimit),
  ),
  runWithoutSandbox: Config.Boolean("RUNNER_RUN_WITHOUT_SANDBOX").pipe(
    Config.withDefault(DEFAULT_SANDBOX_SETTINGS.runWithoutSandbox),
  ),
  extensions: extensionsSetting,
  network: Config.all({
    mode: Config.Literals(NETWORK_MODES, "RUNNER_NETWORK").pipe(
      Config.withDefault(DEFAULT_NETWORK_SETTINGS.mode),
    ),
    exceptions: networkExceptionsSetting,
  }),
});

/**
 * The Runner refused to start, having told the operator why. It fails the program, so Effect's
 * `runMain` ends the process with a failing exit code, even with sandbox-runtime's proxies running.
 */
class Refused extends Data.TaggedError("Refused")<{ readonly exitCode: number }> {
  // Told already, in the operator's words, so `runMain` does not log it again.
  readonly [Runtime.errorReported] = false;
  readonly [Runtime.errorExitCode] = this.exitCode;
}

/** Tells the operator why the Runner cannot start, and ends it with a failing exit code. */
function refuse(message: string, exitCode = 1) {
  return Effect.sync(() => console.error(message)).pipe(
    Effect.andThen(Effect.fail(new Refused({ exitCode }))),
  );
}

/**
 * The Runner's credential store, and its startup check and credential commands, kept until the
 * scope closes. They run on Pi's models as a job's are made, but without the model URL override,
 * which would hide from the check a saved sign-in it must refuse.
 */
const runnerAuth = (dataDir: string) =>
  Effect.gen(function* () {
    const credentials = fileCredentialStore(path.join(dataDir, CREDENTIALS_FILE));
    const models = yield* acquireModelRuntime(credentials);
    return { credentials, auth: createRunnerAuth(models, credentials) };
  });

/**
 * The ID a provider knows this installation by, such as OpenAI's agent host ID: made on the first
 * sign-in and kept, so signing in again, or registering again, stays the same installation.
 */
const loadOrCreateInstallationId = (dataDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = path.join(dataDir, INSTALLATION_FILE);
    const load = fs
      .readFileString(file)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(installationIdSchema)));
    return yield* load.pipe(
      Effect.catchReason("PlatformError", "NotFound", () => {
        const id = randomUUID();
        return fs.writeFileString(file, id, { flag: "wx" }).pipe(
          Effect.as(id),
          // Another sign-in made it first: this one uses its ID.
          Effect.catchReason("PlatformError", "AlreadyExists", () => load),
        );
      }),
    );
  });

/** `installation_id`, the ID alone, as Codex keeps its own: Pi passes it on as a UUID. */
const installationIdSchema = Schema.Trim.check(Schema.isUUID());

/**
 * Asks the operator in the terminal, for a sign-in: the sign-in's page, opened in a browser on any
 * device, ends on a redirect to this host that a remote host never receives, so the operator pastes
 * its address here.
 */
const terminalInteraction = (): AuthInteraction => ({
  prompt: (prompt) => {
    const ask =
      prompt.type === "select"
        ? Prompt.Select({
            message: prompt.message,
            choices: prompt.options.map((option) => ({ title: option.label, value: option.id })),
          })
        : prompt.type === "secret"
          ? Prompt.Hidden({
              message: prompt.message,
              // Pi persists the returned value; an accidental empty submission must not replace
              // an existing credential. Provider-specific optional fields use text prompts.
              validate: (value) =>
                value.trim().length === 0
                  ? Effect.fail("Enter a nonempty credential.")
                  : Effect.succeed(value.trim()),
            }).pipe(Prompt.map(Redacted.value))
          : Prompt.String({ message: prompt.message });
    return Effect.runPromise(
      Prompt.run(ask).pipe(
        Effect.provide(Layer.mergeAll(NodeTerminal.layer, NodeFileSystem.layer, NodePath.layer)),
      ),
      { signal: prompt.signal },
    );
  },
  notify: (event) => {
    switch (event.type) {
      case "auth_url":
        console.log(`Open this page in a browser, on any device:\n${event.url}`);
        if (event.instructions) console.log(event.instructions);
        break;
      case "device_code":
        console.log(`Open ${event.verificationUri} and enter the code ${event.userCode}`);
        break;
      case "info":
      case "progress":
        console.log(event.message);
        break;
    }
  },
});

const terminalLayer = Layer.mergeAll(NodeTerminal.layer, NodeFileSystem.layer, NodePath.layer);
const hasTerminal = () => process.stdin.isTTY && process.stdout.isTTY;

const authSettings = Config.all({
  dataDir: dataDirSetting,
  modelProviders: modelProvidersSetting,
  modelBaseUrl: modelBaseUrlSetting,
});

/** The URL the Runner calls `provider`'s models at instead of its own, if its settings give one. */
function baseUrlOf(provider: string, settings: Config.Success<typeof authSettings>) {
  const atUrl = providerAtUrl(
    settings.modelProviders,
    Option.getOrUndefined(settings.modelBaseUrl),
  );
  return atUrl?.provider === provider ? atUrl.baseUrl : undefined;
}

/**
 * Whether `error` is Pi's report that a login or logout changed the saved credentials, after which
 * only updating this command's own models failed. The change stands, and every job makes its models
 * afresh, reading it, so the command succeeds with a note; Pi's own `pi auth login` and `logout`
 * fail instead.
 */
const isUnsynchronizedChange = (error: Error) => error instanceof CredentialSynchronizationError;

const noteUnsynchronizedChange = () =>
  console.log("Pi saved the change but could not update this command's own list of models.");

/** The same login operation serves explicit login and confirmed first-start setup. */
function loginProvider(
  auth: ReturnType<typeof createRunnerAuth>,
  settings: { dataDir: string; provider: string; baseUrl?: URL },
  withApiKey = false,
) {
  return Effect.gen(function* () {
    if (withApiKey && process.stdin.isTTY) {
      yield* refuse("Pipe the API key to login --with-api-key, or use login for masked entry.");
    }
    if (!withApiKey && !hasTerminal()) {
      yield* refuse(
        "Interactive login needs a terminal. To save a provider API key, pipe it to elflodge stack login --with-api-key.",
      );
    }
    const apiKey = withApiKey
      ? yield* readApiKey(process.stdin).pipe(Effect.catch((error) => refuse(error.message)))
      : undefined;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(settings.dataDir, { recursive: true });
    const id = yield* loadOrCreateInstallationId(settings.dataDir);
    yield* auth
      .login(settings.provider, terminalInteraction(), {
        apiKey,
        baseUrl: settings.baseUrl,
        // The provider sees this app's name. A returning sign-in reuses this installation's ID;
        // Pi otherwise creates a new client each time (earendil-works/pi#10670).
        agentName: "elflodge",
        getDeviceId: () => id,
      })
      .pipe(
        Effect.catchIf(isUnsynchronizedChange, () => Effect.sync(noteUnsynchronizedChange)),
        Effect.catch((error) =>
          Terminal.isQuitError(error)
            ? refuse("Login cancelled.")
            : refuse(`Could not log in: ${error.message}`),
        ),
      );
    console.log("Authentication saved. The Runner uses it from its next model call.");
  }).pipe(
    Effect.catchTag("PlatformError", () =>
      refuse("Could not prepare the Runner's credential directory."),
    ),
    Effect.catchTag("SchemaError", () => refuse("The Runner's installation ID is invalid.")),
    Effect.provide(NodeFileSystem.layer),
  );
}

const login = (provider: string, withApiKey: boolean) =>
  Effect.gen(function* () {
    const settings = yield* authSettings;
    const { auth } = yield* runnerAuth(settings.dataDir);
    const { dataDir } = settings;
    yield* loginProvider(
      auth,
      { dataDir, provider, baseUrl: baseUrlOf(provider, settings) },
      withApiKey,
    );
  }).pipe(Effect.scoped);

const logout = (provider: string) =>
  Effect.gen(function* () {
    const { dataDir } = yield* authSettings;
    const { auth } = yield* runnerAuth(dataDir);
    yield* auth.logout(provider).pipe(
      Effect.catchIf(isUnsynchronizedChange, () => Effect.sync(noteUnsynchronizedChange)),
      Effect.catch(() => refuse("Could not remove saved provider authentication.")),
    );
    console.log(
      `Saved authentication removed for "${provider}". The Runner still offers its models where RUNNER_MODEL_PROVIDERS names it and its environment authenticates it.`,
    );
  }).pipe(Effect.scoped);

const authStatus = Effect.gen(function* () {
  const { dataDir, modelProviders } = yield* authSettings;
  const { auth, credentials } = yield* runnerAuth(dataDir);
  const saved = yield* Effect.tryPromise(() => credentials.list()).pipe(
    Effect.catch(() => refuse("Could not read the saved provider authentication.")),
  );
  const providers = Array.dedupe([...modelProviders, ...saved.map(({ providerId }) => providerId)]);
  if (providers.length === 0) console.log(NOTHING_OFFERED);
  yield* Effect.forEach(providers, (provider) =>
    auth.status(provider).pipe(
      Effect.catch(() => refuse(`Could not inspect authentication for provider "${provider}".`)),
      Effect.map((status) =>
        console.log(
          status.configured
            ? `Provider ${status.provider}: configured (${status.type}; source: ${status.source ?? "unspecified"}). Not validated.`
            : `Provider ${status.provider}: no authentication configured.`,
        ),
      ),
    ),
  );
}).pipe(Effect.scoped);

/** What an operator whose Runner offers no models is told. */
const NOTHING_OFFERED =
  "The Runner offers no models, so it gets no new jobs. Sign in to a provider with login, or name one whose key is in the Runner's environment in RUNNER_MODEL_PROVIDERS.";

/**
 * What a Runner with `settings` offers, for its start and for the check before one, so both go by
 * the same rule. Refuses settings no Runner starts with.
 */
const offerOf = (settings: Config.Success<typeof authSettings>) =>
  Effect.gen(function* () {
    const { modelProviders } = settings;
    const baseUrl = Option.getOrUndefined(settings.modelBaseUrl);
    const { credentials, auth } = yield* runnerAuth(settings.dataDir);
    const unreadable = () => refuse("Pi cannot read the saved provider authentication.");
    const problem = yield* auth
      .settingsProblem(modelProviders, baseUrl)
      .pipe(Effect.catch(unreadable));
    if (problem) return yield* refuse(problem);
    const atUrl = providerAtUrl(modelProviders, baseUrl);
    const jobModels = acquireJobModels(credentials, atUrl);
    const offered = offeredModels(yield* jobModels, credentials, modelProviders);
    return { auth, jobModels, offered, offeredNow: offered.pipe(Effect.catch(unreadable)) };
  });

const authCheck = (options: {
  provider: Option.Option<string>;
  model: Option.Option<string>;
  keep: readonly string[];
  login: boolean;
}) =>
  Effect.gen(function* () {
    const settings = yield* authSettings;
    const { auth, offeredNow } = yield* offerOf(settings);
    const offered = yield* offeredNow;
    const lost = options.keep.filter((provider) => !(provider in offered));
    if (lost.length > 0) {
      yield* refuse(
        `The Runner would no longer offer the models of ${lost.join(" and ")}, and running jobs on them would fail. ${howToOffer(...lost)}. To retire a provider on purpose, run elflodge stack stop first.`,
      );
    }
    const selected = Option.all({ provider: options.provider, modelId: options.model });
    if (Option.isNone(selected)) {
      if (Option.isSome(options.provider) || Option.isSome(options.model)) {
        yield* refuse("Give --provider and --model together.");
      }
      return;
    }
    const { provider, modelId } = selected.value;
    let problem = yield* auth.prepareModel(selected.value);
    if (problem?.kind === "missing" && options.login && hasTerminal()) {
      const confirmed = yield* Prompt.run(
        Prompt.Confirm({ message: `No authentication for ${provider}. Log in now?` }),
      ).pipe(
        // A terminal of its own, closed with this prompt. The command line's shared one would leave
        // raw mode a moment later, when the login's prompt already reads keys in it.
        Effect.provide(terminalLayer, { local: true }),
        Effect.catch(() => refuse("Login cancelled.")),
      );
      if (confirmed) {
        const baseUrl = baseUrlOf(provider, settings);
        yield* loginProvider(auth, { dataDir: settings.dataDir, provider, baseUrl });
        problem = yield* auth.prepareModel(selected.value);
      }
    }
    if (problem) yield* refuse(problem.message);
    // Such as a key in the environment whose provider the settings do not name.
    if (!(yield* offeredNow)[provider]?.includes(modelId)) {
      yield* refuse(
        `Pi can call the model "${modelId}" of provider "${provider}", but the Runner would not offer it. ${howToOffer(provider)}`,
      );
    }
  }).pipe(Effect.scoped);

/**
 * `sandbox-check`'s own exit code for a refusal, so `elflodge stack start` can tell it from Docker's
 * failures and from images without the command.
 */
const NO_SANDBOX_EXIT_CODE = 3;

const sandboxCheck = checkSandbox(DEFAULT_SANDBOX_SETTINGS).pipe(
  Effect.andThen(Effect.sync(() => console.log("Jobs can run in a sandbox here."))),
  Effect.catchTag("SandboxUnavailable", (error) => refuse(error.message, NO_SANDBOX_EXIT_CODE)),
);

const run = (options: { register: boolean; healthcheck: boolean }) =>
  Effect.gen(function* () {
    const settings = yield* runnerSettings;
    const webSearch = yield* readWebSearch;
    const { extensions, settings: extensionSettings } = settings.extensions;
    if (Option.isNone(extensions) && Option.isSome(extensionSettings)) {
      return yield* refuse("RUNNER_EXTENSION_SETTINGS_DIR is set without RUNNER_EXTENSIONS_DIR.");
    }
    if (settings.network.mode === "none" && settings.network.exceptions.length > 0) {
      return yield* refuse(
        "RUNNER_NETWORK_EXCEPTIONS is set with RUNNER_NETWORK=none, which gives jobs no network to open ranges in.",
      );
    }
    const { jobModels, offered, offeredNow } = yield* offerOf(settings);
    let lastOffered = yield* offeredNow;
    // Started all the same: a login offers models without a restart, and the jobs the Runner holds
    // still end, are paused and are deleted.
    if (Object.keys(lastOffered).length === 0) yield* Effect.logWarning(NOTHING_OFFERED);
    // As it runs (`RunnerOptions`), a read that fails changes nothing: the jobs' own model calls,
    // which read the same credentials, say what is wrong.
    const availableModels = offered.pipe(
      Effect.tap((models) => Effect.sync(() => (lastOffered = models))),
      Effect.orElseSucceed(() => lastOffered),
    );
    const ready = yield* Latch.make(false);
    const running = runRunner({
      hubUrl: settings.hubUrl,
      registrationKey: Redacted.value(settings.registrationKey),
      dataDir: settings.dataDir,
      jobModels,
      availableModels,
      maxJobs: Option.getOrUndefined(settings.maxJobs),
      sandbox: {
        extraReadPaths: settings.extraReadPaths,
        jobMemoryLimit: settings.jobMemoryLimit,
        runWithoutSandbox: settings.runWithoutSandbox,
      },
      network: settings.network,
      extensions: Option.match(extensions, {
        onNone: () => undefined,
        onSome: (dir) => ({ extensions: dir, settings: Option.getOrUndefined(extensionSettings) }),
      }),
      webSearch: Option.getOrUndefined(webSearch),
      register: options.register,
      onReady: ready.open,
    }).pipe(
      Effect.catchTag(["SandboxUnavailable", "ExtensionsUnavailable"], (error) =>
        refuse(error.message),
      ),
      Effect.catchTag("RegistrationRefused", () =>
        refuse(
          'The hub refused RUNNER_REGISTRATION_KEY (401): it may have expired, been revoked or lack runner: ["register"]; if a proxy in front of the hub asks for authentication, the 401 may be its own. Otherwise, ask an owner or admin of the Organization for a new registration key, then start the Runner with it as before; a container must be created again to take it.',
        ),
      ),
      Effect.catchTag("Removed", () =>
        // FIXME: re-registering belongs to the CLI. Once it exists, this message names its command
        // (such as `elflodge runner register`) and `register` moves out of this entry point.
        refuse(
          "This Runner was removed from the hub, or the hub no longer knows it (for example after a reset). To add it again, start it once with `register`.",
        ),
      ),
    );
    if (!options.healthcheck) return yield* running;
    // Only this process owns the listener: a restart cannot inherit a stale ready signal.
    // It records startup, not ongoing provider validity or hub connectivity.
    const healthcheck = Effect.gen(function* () {
      yield* ready.await;
      const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 8790 });
      return yield* server.run((socket) => socket.reader.pipe(Effect.asVoid, Effect.scoped));
    }).pipe(Effect.scoped);
    return yield* Effect.all([running, healthcheck], { concurrency: "unbounded", discard: true });
  }).pipe(Effect.scoped);

// Declared on both the Runner and `register`: effect/cli does not pass a command's flags to its
// subcommands.
const healthcheck = Flag.Boolean("healthcheck").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Once started, listen on 127.0.0.1:8790 for the container's healthcheck, which the Runner image enables.",
  ),
);

const providerFlag = Flag.String("provider").pipe(
  Flag.withDescription("The model provider, as Pi names it, such as openrouter."),
);

const runner = Command.make("runner", { healthcheck }, (flags) =>
  run({ register: false, ...flags }),
).pipe(
  Command.withDescription(
    "Run a Runner from the environment: it connects to the hub and runs the jobs the hub places on it.",
  ),
  Command.withSubcommands([
    Command.make("register", { healthcheck }, (flags) => run({ register: true, ...flags })).pipe(
      Command.withDescription("Discard this Runner's key, register it again, then run it."),
    ),
    Command.make(
      "login",
      {
        provider: providerFlag,
        withApiKey: Flag.Boolean("with-api-key").pipe(
          Flag.withDefault(false),
          Flag.withDescription("Read a provider API key from stdin instead of asking for it."),
        ),
      },
      ({ provider, withApiKey }) => login(provider, withApiKey),
    ).pipe(
      Command.withDescription(
        "Sign in to a model provider, or save its API key, and offer its models.",
      ),
    ),
    Command.make("logout", { provider: providerFlag }, ({ provider }) => logout(provider)).pipe(
      Command.withDescription("Remove the provider authentication login saved."),
    ),
    Command.make(
      "auth-check",
      {
        provider: providerFlag.pipe(Flag.optional),
        model: Flag.String("model").pipe(
          Flag.optional,
          Flag.withDescription("A model of the provider's the Runner must offer, as Pi names it."),
        ),
        keep: Flag.String("keep").pipe(
          Flag.atLeast(0),
          Flag.withDescription(
            "A provider the Runner offers now and must go on offering; repeatable.",
          ),
        ),
        login: Flag.Boolean("login").pipe(
          Flag.withDefault(false),
          Flag.withDescription("Offer to log in when no authentication is configured."),
        ),
      },
      authCheck,
    ).pipe(
      Command.withDescription(
        "Check the Runner's model settings, and that it would offer what is named, without starting it.",
      ),
    ),
    Command.make("sandbox-check", {}, () => sandboxCheck).pipe(
      Command.withDescription(
        "Start a sandbox as startup does, without starting the Runner, and say why if it fails.",
      ),
    ),
    Command.make("auth-status", {}, () => authStatus).pipe(
      Command.withDescription(
        "Show how the providers the Runner offers are authenticated, without validating it.",
      ),
    ),
  ]),
);

/**
 * The Runner's command line, reading its arguments from `Stdio`. Exported for its tests, which run
 * it in-process with their own arguments, as starting a process for each list of arguments is slow.
 */
export const runnerCli = Command.run(runner, { version: packageJson.version }).pipe(
  Effect.catchTag("ConfigError", (error) =>
    refuse(`The Runner is not configured: ${settingsProblems(error)}`),
  ),
  Effect.provide(
    NodeChildProcessSpawner.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, NodeTerminal.layer)),
    ),
  ),
);

// Started as the entry point only, so the tests can import the command line without running it.
if (import.meta.main) NodeRuntime.runMain(runnerCli.pipe(Effect.provide(NodeStdio.layer)));
