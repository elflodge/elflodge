import { randomUUID } from "node:crypto";
import path from "node:path";

import type { AuthInteraction } from "@earendil-works/pi-ai";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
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
import { createRunnerAuth, readApiKey } from "./auth.ts";
import { fileCredentialStore } from "./credentials.ts";
import { DEFAULT_NETWORK_SETTINGS, DEFAULT_SANDBOX_SETTINGS, runRunner } from "./index.ts";
import { acquireJobModels, acquireModelRuntime } from "./models.ts";
import { formatException, NETWORK_MODES, NetworkException, parseException } from "./network.ts";
import { checkSandbox } from "./sandbox.ts";

// Runs a Runner from the environment; `register` discards its own key and registers it again, and
// `login` signs in to the model's provider. A stop signal interrupts
// a Runner: it closes its connection, so the hub drops it at once, and stops its jobs. Effect's Node
// runtime logs a failure's cause and sets the exit code. The model is named as Pi names it; Pi reads
// the provider's key from the environment, or uses the sign-in `login` saved.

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

/** How hard the model thinks unless `RUNNER_THINKING_LEVEL` says otherwise: Pi's coding agent's default. */
const DEFAULT_THINKING_LEVEL = "medium";

/** The file in the Runner's data directory holding its provider credentials. */
const CREDENTIALS_FILE = "auth.json";

/** The file in the Runner's data directory holding the ID a provider knows this installation by. */
const INSTALLATION_FILE = "installation_id";

/** Where the Runner keeps what must survive restarts. */
const dataDirSetting = Config.String("RUNNER_DATA_DIR").pipe(Config.withDefault("data"));

/** Where the Runner calls its provider's models instead of the provider's own URL, if anywhere. */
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
 * `RUNNER_WEB_SEARCH`: the providers jobs may search the web through, separated by commas, such as
 * `brave,exa`, lowercased as pi-web-access reads them, and each named once. Split here rather than
 * by `Config.Array`, which also accepts a structured array and so adds "Expected array" to every
 * error in an environment value.
 */
const webSearchSetting = Config.schema(
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.Array(
        Schema.Trim.pipe(
          Schema.check(Schema.isNonEmpty({ message: "Expected a provider's name between commas" })),
        ),
      ).pipe(
        Schema.refine(Array.isReadonlyArrayNonEmpty, { message: "Expected a provider's name" }),
      ),
      {
        decode: SchemaGetter.split(),
        encode: SchemaGetter.transform((names: readonly string[]) => names.join(",")),
      },
    ),
  ),
  "RUNNER_WEB_SEARCH",
).pipe(
  Config.map((names) => Array.dedupe(Array.map(names, (name) => name.toLowerCase()))),
  Config.option,
);

/**
 * Reads `RUNNER_WEB_SEARCH` from the process's environment, keeping an empty value, which Effect
 * otherwise reads as unset: an empty value, such as a template's unfilled variable, may be meant as
 * "off", and on a ChatGPT subscription unset turns search on, so the Runner refuses it instead.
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
 * `RUNNER_WEB_SEARCH` is, for the same reason.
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
  provider: Config.NonEmptyString("RUNNER_MODEL_PROVIDER"),
  modelId: Config.NonEmptyString("RUNNER_MODEL_ID"),
  modelBaseUrl: modelBaseUrlSetting,
  thinkingLevel: Config.Literals(MODEL_THINKING_LEVELS, "RUNNER_THINKING_LEVEL").pipe(
    Config.withDefault(DEFAULT_THINKING_LEVEL),
  ),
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
class Refused extends Data.TaggedError("Refused") {
  // Told already, in the operator's words, so `runMain` does not log it again.
  readonly [Runtime.errorReported] = false;
}

/** Tells the operator why the Runner cannot start, and ends it with a failing exit code. */
function refuse(message: string) {
  return Effect.sync(() => console.error(message)).pipe(Effect.andThen(Effect.fail(new Refused())));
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
  provider: Config.NonEmptyString("RUNNER_MODEL_PROVIDER"),
});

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

const login = (withApiKey: boolean) =>
  Effect.gen(function* () {
    const settings = yield* authSettings;
    const baseUrl = Option.getOrUndefined(yield* modelBaseUrlSetting);
    const { auth } = yield* runnerAuth(settings.dataDir);
    yield* loginProvider(auth, { ...settings, baseUrl }, withApiKey);
  }).pipe(Effect.scoped);

const logout = Effect.gen(function* () {
  const { dataDir, provider } = yield* authSettings;
  const { auth } = yield* runnerAuth(dataDir);
  yield* auth.logout(provider).pipe(
    Effect.catchIf(isUnsynchronizedChange, () => Effect.sync(noteUnsynchronizedChange)),
    Effect.catch(() => refuse("Could not remove saved provider authentication.")),
  );
  console.log(
    `Saved authentication removed for "${provider}". Environment authentication, if configured, still applies.`,
  );
}).pipe(Effect.scoped);

const authStatus = Effect.gen(function* () {
  const { dataDir, provider } = yield* authSettings;
  const { auth } = yield* runnerAuth(dataDir);
  const status = yield* auth
    .status(provider)
    .pipe(
      Effect.catch(() => refuse(`Could not inspect authentication for provider "${provider}".`)),
    );
  console.log(
    status.configured
      ? `Provider ${status.provider}: configured (${status.type}; source: ${status.source ?? "unspecified"}). Not validated.`
      : `Provider ${status.provider}: no authentication configured.`,
  );
}).pipe(Effect.scoped);

const authCheck = (offerLogin: boolean) =>
  Effect.gen(function* () {
    const settings = yield* authSettings;
    const modelId = yield* Config.NonEmptyString("RUNNER_MODEL_ID");
    const baseUrl = Option.getOrUndefined(yield* modelBaseUrlSetting);
    const { auth } = yield* runnerAuth(settings.dataDir);
    const selection = { provider: settings.provider, modelId, baseUrl };
    let problem = yield* auth.prepareModel(selection);
    if (problem?.kind === "missing" && offerLogin && hasTerminal()) {
      const confirmed = yield* Prompt.run(
        Prompt.Confirm({ message: `No authentication for ${settings.provider}. Log in now?` }),
      ).pipe(
        Effect.provide(terminalLayer),
        Effect.catch(() => refuse("Login cancelled.")),
      );
      if (confirmed) {
        yield* loginProvider(auth, { ...settings, baseUrl });
        problem = yield* auth.prepareModel(selection);
      }
    }
    if (problem) yield* refuse(problem.message);
  }).pipe(Effect.scoped);

/** No sandbox starts here, as `sandbox-check` told the operator. */
class NoSandbox extends Data.TaggedError("NoSandbox") {
  readonly [Runtime.errorReported] = false;
  // Its own code, so `elflodge stack start` can tell this answer from Docker's failures and from
  // images without the command.
  readonly [Runtime.errorExitCode] = 3;
}

const sandboxCheck = checkSandbox(DEFAULT_SANDBOX_SETTINGS).pipe(
  Effect.andThen(Effect.sync(() => console.log("Jobs can run in a sandbox here."))),
  Effect.catchTag("SandboxUnavailable", (error) =>
    Effect.sync(() => console.error(error.message)).pipe(
      Effect.andThen(Effect.fail(new NoSandbox())),
    ),
  ),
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
    const { credentials, auth } = yield* runnerAuth(settings.dataDir);
    const selection = {
      provider: settings.provider,
      modelId: settings.modelId,
      baseUrl: Option.getOrUndefined(settings.modelBaseUrl),
    };
    const problem = yield* auth.prepareModel(selection);
    if (problem) return yield* refuse(problem.message);
    const ready = yield* Latch.make(false);
    const running = runRunner({
      hubUrl: settings.hubUrl,
      registrationKey: Redacted.value(settings.registrationKey),
      dataDir: settings.dataDir,
      jobModels: acquireJobModels(credentials, selection),
      model: {
        provider: settings.provider,
        modelId: settings.modelId,
        thinkingLevel: settings.thinkingLevel,
      },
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
        withApiKey: Flag.Boolean("with-api-key").pipe(
          Flag.withDefault(false),
          Flag.withDescription("Read a provider API key from stdin instead of asking for it."),
        ),
      },
      ({ withApiKey }) => login(withApiKey),
    ).pipe(Command.withDescription("Sign in to the model's provider, or save its API key.")),
    Command.make("logout", {}, () => logout).pipe(
      Command.withDescription("Remove the provider authentication login saved."),
    ),
    Command.make(
      "auth-check",
      {
        login: Flag.Boolean("login").pipe(
          Flag.withDefault(false),
          Flag.withDescription("Offer to log in when no authentication is configured."),
        ),
      },
      (flags) => authCheck(flags.login),
    ).pipe(
      Command.withDescription(
        "Resolve the model's authentication as startup does, without starting the Runner.",
      ),
    ),
    Command.make("sandbox-check", {}, () => sandboxCheck).pipe(
      Command.withDescription(
        "Start a sandbox as startup does, without starting the Runner, and say why if it fails.",
      ),
    ),
    Command.make("auth-status", {}, () => authStatus).pipe(
      Command.withDescription(
        "Show how the model's provider is authenticated, without validating it.",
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
