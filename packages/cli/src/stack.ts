import { randomBytes } from "node:crypto";
import path from "node:path";

// The shared package avoids @effect/platform-node's required redis peer, which the CLI does not
// use.
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import { createORPCClient } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";
import { writeFile } from "atomically";
import { createAuthClient } from "better-auth/client";
import { setCookieToHeader } from "better-auth/cookies";
import {
  apiContract,
  asError,
  createProblemDetailsLink,
  KEY_PERMISSIONS,
  type KeyPermissions,
  problemOf,
  type Runner,
  type RunnerCapabilities,
} from "contract";
import {
  Array,
  Cause,
  Config,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Order,
  Path,
  Result,
  Runtime,
  Schedule,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner, CommandLine } from "effect/process";
import ensureError from "ensure-error";
import envPaths from "env-paths";
import lockfile from "proper-lockfile";
import { os } from "trpc-cli";
import * as z from "zod/mini";

// `elflodge stack`: a hub, a Runner and the hub's Postgres on this machine, from the images
// released with this version of the command, through Docker Compose (ADR 0034). The containers
// run in the background until stopped. Their volumes and the user's saved secrets and keys keep
// the same jobs, keys and Runner, with any sign-in the Runner holds, across starts.

/**
 * The Compose project, apart from the Compose deployment's `elflodge`, so neither touches the
 * other. `ELFLODGE_STACK_PROJECT` names another, so the repository's tests never touch a
 * contributor's own.
 */
const PROJECT = process.env["ELFLODGE_STACK_PROJECT"] ?? "elflodge-stack";

/** The dashboard owner the hub creates on its first start. */
const OWNER_EMAIL = "owner@example.com";

/**
 * Where the state lives: the user's data folder, never the working directory, where it could be
 * committed.
 */
const STATE_DIR = path.join(envPaths("elflodge").data, "stack");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const COMPOSE_FILE = path.join(STATE_DIR, "compose.json");
const RUNNER_CONFIG_LABEL = "com.elflodge.runner-config";
/** The AppArmor profile the Runner's image carries for Ubuntu, as its file explains. */
const RUNNER_PROFILE = "elflodge-runner";

/** A model as `--provider` and `--model` name it. */
const modelSchema = z.object({
  provider: z.string(),
  id: z.string(),
});
type Model = z.infer<typeof modelSchema>;

/**
 * What a start keeps for the next: the secrets the database and hub were created with, and the keys
 * made on them.
 */
const stateSchema = z.object({
  postgresPassword: z.string(),
  betterAuthSecret: z.string(),
  ownerPassword: z.string(),
  port: z.int(),
  /**
   * The model last given, which fills in a flag left out and is made the Organization's default
   * where it has none. The default itself is the hub's, where an owner can change it.
   */
  model: modelSchema,
  /**
   * The providers earlier starts were given, whose keys forwarded variables may still hold
   * (`modelProviders`), so a new default takes no provider away from Batches already on it. Only of
   * starts that finished: the Runner refuses to start on a provider Pi does not know.
   */
  providers: z._default(z.array(z.string()), []),
  /** Names only: their external values are required again when creating a Runner. */
  env: z._default(z.array(z.string()), []),
  /**
   * The providers jobs may search the web through, as `RUNNER_WEB_SEARCH`; none, the Runner's
   * default, at first.
   */
  search: z._default(z.array(z.string()), []),
  /** The AppArmor profile the Runner's jobs' sandboxes last started under. */
  apparmor: z._default(z.enum(["unconfined", RUNNER_PROFILE]), "unconfined"),
  /** The key Runners register with, which the Runner uses on its first start only. */
  registrationKey: z.optional(z.string()),
  /** The key for submitting and controlling jobs, which other commands use when no other is set. */
  apiKey: z.optional(z.string()),
  /** The Runner listing key: the jobs key on a new stack, a separate key on an upgraded stack. */
  runnerReadKey: z.optional(z.string()),
});
type State = z.infer<typeof stateSchema>;

/** The first model: free, so a first job costs nothing but an OpenRouter account. */
const DEFAULT_MODEL = { provider: "openrouter", id: "openrouter/free" };

/** The error for a state file that is not as this command wrote it. */
function corruptState() {
  return new Error(
    `${STATE_FILE} is not as elflodge stack wrote it; elflodge stack delete deletes it with the data it belongs to`,
  );
}

/** The state of an earlier start, if any. */
function readState(): Effect.Effect<State | undefined, Error> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs
      .readFileString(STATE_FILE)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
    if (text === undefined) return undefined;
    const json: unknown = yield* Effect.try({ try: () => JSON.parse(text), catch: corruptState });
    const parsed = z.safeParse(stateSchema, json);
    if (!parsed.success) return yield* Effect.fail(corruptState());
    return parsed.data;
  }).pipe(Effect.mapError(ensureError), Effect.provide(NodeFileSystem.layer));
}

/** Makes the state's folder, which only the user may enter. */
const makeStateDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(STATE_DIR, { recursive: true, mode: 0o700 });
});

/**
 * Writes `contents` to `file` in the state's folder, readable only by the user, whole or not at
 * all: the state holds the keys and the database's password, which a torn write would lose.
 */
function writeStateFile(file: string, contents: string) {
  return makeStateDir.pipe(
    Effect.andThen(
      Effect.tryPromise({
        try: () => writeFile(file, contents, { mode: 0o600 }),
        catch: ensureError,
      }),
    ),
    Effect.mapError(ensureError),
    Effect.provide(NodeFileSystem.layer),
  );
}

/** Saves `state`. */
function writeState(state: State) {
  return writeStateFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

/** A random secret, as `openssl rand -hex 24` makes one. */
function secret() {
  return randomBytes(24).toString("hex");
}

/** The local hub and the key for the requested permissions, defaulting to the jobs key. */
export function savedHub(
  permissions?: KeyPermissions,
): Effect.Effect<{ url: URL; apiKey: string } | undefined, Error> {
  return Effect.gen(function* () {
    const state = yield* readState();
    if (state?.apiKey === undefined) return undefined;
    const apiKey =
      permissions && "runner" in permissions && permissions.runner.includes("read")
        ? state.runnerReadKey
        : state.apiKey;
    if (apiKey === undefined) {
      return yield* Effect.fail(
        new Error(
          "The local stack has no Runner read key. Run elflodge stack start to try creating it.",
        ),
      );
    }
    return { url: new URL(hubUrl(state.port)), apiKey };
  });
}

function hubUrl(port: number) {
  return `http://localhost:${port}`;
}

/** `value` as Compose reads it literally: it interpolates `$` in a Compose file's values. */
function literal(value: string) {
  return value.replaceAll("$", "$$$$");
}

/** The Runner's image released as `version`. */
function runnerImage(version: string) {
  return `ghcr.io/elflodge/elflodge-runner:${version}`;
}

/** What each job's sandbox needs in the Runner's container, as `compose.yaml` explains. */
function securityOptions(apparmor: State["apparmor"]) {
  return ["seccomp=unconfined", "systempaths=unconfined", `apparmor=${apparmor}`];
}

/** The Runner declaration contains forwarding names, never their external values. */
function runnerService(state: State, version: string) {
  return {
    image: runnerImage(version),
    // The image's healthcheck reports the Runner healthy once it has finished starting.
    depends_on: { hub: { condition: "service_healthy" } },
    security_opt: securityOptions(state.apparmor),
    mem_limit: "8g",
    environment: {
      ...Object.fromEntries(state.env.map((name) => [name, null])),
      HUB_URL: "http://hub:8787",
      RUNNER_REGISTRATION_KEY: literal(state.registrationKey ?? ""),
      // Only a forwarded key needs its provider named. A login's models are offered anyway, and
      // naming its provider would replace a running Runner, and stop its jobs, for nothing.
      ...(state.env.length === 0
        ? {}
        : { RUNNER_MODEL_PROVIDERS: literal(modelProviders(state).join(",")) }),
      RUNNER_DATA_DIR: "/data",
      RUNNER_EXTENSIONS_DIR: IMAGE_EXTENSIONS,
      ...(state.search.length === 0 ? {} : { RUNNER_WEB_SEARCH: literal(state.search.join(",")) }),
    },
    volumes: ["runner-data:/data"],
    restart: "unless-stopped",
  };
}

/**
 * The providers whose keys the forwarded variables may hold: with a model URL, which serves one
 * provider, the last one given alone.
 */
function modelProviders({ env, model, providers }: State) {
  return env.includes("RUNNER_MODEL_BASE_URL")
    ? [model.provider]
    : [...new Set([...providers, model.provider])].toSorted();
}

/**
 * The image's folder of the Runner's extensions: pi-web-access, which reads web pages and searches
 * where allowed.
 */
const IMAGE_EXTENSIONS = "/app/extensions";

function runnerConfiguration(state: State, version: string) {
  const runner = runnerService(state, version);
  // Compose's hash includes resolved external values. This label compares the declaration
  // without reading retained secrets. The label travels with the container, so it describes the
  // Runner that exists; the file on disk is rewritten before each start and can describe one that
  // never launched. Registration is used only to initialize the Runner's
  // identity in its volume, so making the initial key does not change this declaration.
  return JSON.stringify({
    ...runner,
    environment: { ...runner.environment, RUNNER_REGISTRATION_KEY: undefined },
  });
}

/** The repository's Compose deployment with the stack's settings and a localhost-only hub. */
function composeFile(state: State, version: string) {
  const database = {
    user: "elflodge",
    password: literal(state.postgresPassword),
    name: "elflodge",
  };
  return {
    name: PROJECT,
    services: {
      database: {
        image: "postgres:19-alpine",
        environment: {
          POSTGRES_USER: database.user,
          POSTGRES_PASSWORD: database.password,
          POSTGRES_DB: database.name,
        },
        volumes: ["database:/var/lib/postgresql"],
        shm_size: "128mb",
        healthcheck: {
          test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U $${POSTGRES_USER} -d $${POSTGRES_DB}"],
          start_period: "30s",
          start_interval: "2s",
        },
        restart: "unless-stopped",
      },
      hub: {
        image: `ghcr.io/elflodge/elflodge-hub:${version}`,
        depends_on: { database: { condition: "service_healthy" } },
        environment: {
          DATABASE_URL: `postgres://${database.user}:${database.password}@database:5432/${database.name}`,
          HUB_URL: hubUrl(state.port),
          BETTER_AUTH_SECRET: literal(state.betterAuthSecret),
          ADMIN_EMAIL: OWNER_EMAIL,
          ADMIN_PASSWORD: literal(state.ownerPassword),
        },
        ports: [`127.0.0.1:${state.port}:8787`],
        restart: "unless-stopped",
      },
      runner: {
        ...runnerService(state, version),
        labels: {
          [RUNNER_CONFIG_LABEL]: literal(runnerConfiguration(state, version)),
        },
      },
    },
    volumes: { database: {}, "runner-data": {} },
  };
}

/** Writes the stack's deployment declaration, with forwarding names but never their values. */
function writeComposeFile(state: State, version: string) {
  // JSON is YAML, which Compose reads.
  return writeStateFile(COMPOSE_FILE, JSON.stringify(composeFile(state, version), null, 2));
}

/** A scoped declaration keeps credential commands from changing the selected deployment. */
function writeTemporaryComposeFile(declaration: object) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* makeStateDir;
    const file = yield* fs.makeTempFileScoped({ directory: STATE_DIR, prefix: "compose-" });
    yield* writeStateFile(file, JSON.stringify(declaration, null, 2));
    return file;
  });
}

/**
 * Pulls the Runner's image unless it is here, showing the progress: `checkSandbox` captures what
 * Docker prints, and before 5.7 `compose run` printed each line anew (docker/compose@72f134f).
 */
function pullRunnerImage(version: string) {
  return Effect.gen(function* () {
    const file = yield* writeTemporaryComposeFile({
      name: PROJECT,
      services: { runner: { image: runnerImage(version) } },
    });
    yield* compose(["pull", "--policy", "missing", "runner"], { file });
  });
}

/** Runs only the Runner command, sharing its data volume without starting the hub. */
function runRunnerCommand(
  state: State,
  version: string,
  args: readonly string[],
  interactive = false,
  terminal = false,
) {
  return Effect.gen(function* () {
    // Compose prepares every declared volume even with --no-deps. Authentication needs only
    // Runner data; it must not initialize the database as a side effect of logging in.
    // Authentication starts no sandbox and never reaches the hub, so the container gets neither the
    // sandbox's security options nor the hub's address and registration key. Its command opens no
    // listener, so the image's healthcheck is off rather than reporting it unhealthy.
    const { image, environment } = runnerService(state, version);
    const { HUB_URL: _hub, RUNNER_REGISTRATION_KEY: _key, ...authEnvironment } = environment;
    const volumes = ["runner-data:/data"];
    const file = yield* writeTemporaryComposeFile({
      name: PROJECT,
      services: {
        runner: { image, environment: authEnvironment, volumes, healthcheck: { disable: true } },
      },
      volumes: { "runner-data": {} },
    });
    yield* pullRunnerImage(version);
    yield* compose(
      [
        "run",
        "--rm",
        "--no-deps",
        ...(terminal ? [] : ["-T"]),
        "runner",
        "node",
        "dist/main.mjs",
        ...args,
      ],
      { file, interactive },
    );
  });
}

/**
 * Starts a job's sandbox in a temporary Runner container under `apparmor`, as the Runner does when
 * it starts. Returns what was printed and the exit code: 0 when it started, `NO_SANDBOX` when it
 * did not, and any other when that could not be found out.
 */
function checkSandbox(version: string, apparmor: State["apparmor"]) {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make("docker", [
        "run",
        "--rm",
        "--network=none",
        ...securityOptions(apparmor).map((option) => `--security-opt=${option}`),
        runnerImage(version),
        "node",
        "dist/main.mjs",
        "sandbox-check",
      ]),
    );
    const [printed, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
      { concurrency: "unbounded" },
    );
    return { printed: printed.trim(), exitCode };
  }).pipe(Effect.scoped, Effect.mapError(ensureError));
}

/**
 * Finds the AppArmor profile under which jobs' sandboxes start on Docker's machine, or fails saying
 * what to do. Trying is the only check that holds for every distribution and for a Docker on
 * another machine (ADR 0027).
 */
function findApparmorProfile(state: State, version: string) {
  return Effect.gen(function* () {
    const unconfined = yield* checkSandbox(version, "unconfined");
    if (unconfined.exitCode === 0) return "unconfined";
    // No answer, as from an image older than the check: starting the Runner shows what is wrong.
    if (unconfined.exitCode !== NO_SANDBOX) return state.apparmor;
    const profiled = yield* checkSandbox(version, RUNNER_PROFILE);
    if (profiled.exitCode === 0) return RUNNER_PROFILE;
    const problem =
      profiled.exitCode === NO_SANDBOX
        ? profiled.printed
        : // Docker does not start a container whose profile is not loaded.
          `${unconfined.printed}

On Ubuntu 24.04 or later, install the Runner's AppArmor profile once, on the machine Docker runs on, then run elflodge stack stop and elflodge stack start:

  docker run --rm ${runnerImage(version)} cat /app/apparmor/${RUNNER_PROFILE} | sudo tee /etc/apparmor.d/${RUNNER_PROFILE} >/dev/null
  sudo apparmor_parser -r /etc/apparmor.d/${RUNNER_PROFILE}`;
    if (!state.env.includes("RUNNER_RUN_WITHOUT_SANDBOX")) {
      return yield* Effect.fail(new Error(problem));
    }
    // The Runner reads the setting's value and decides whether jobs run without a sandbox.
    yield* say(problem);
    return "unconfined";
  });
}

/** The exit code of the Runner's `sandbox-check` where no sandbox starts. */
const NO_SANDBOX = 3;

const NodeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
);

/**
 * Runs `docker compose` with `args` on the project, printing what it prints, and fails unless it
 * succeeds. It reads only the stack's Compose file, never a deployment in the working directory.
 * `interactive` inherits the terminal's input, for a command that reads it. `errorsOnly` leaves
 * out Compose's warnings, such as that there was nothing to remove. Another `file` declares only
 * part of the project, so Compose would call the stack's other services orphans and suggest
 * --remove-orphans, which would remove them.
 */
function compose(
  args: readonly string[],
  options: {
    interactive?: boolean;
    errorsOnly?: boolean;
    file?: string;
  } = {},
) {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const file = options.file ?? COMPOSE_FILE;
    if (!(yield* fs.exists(file))) {
      yield* say("elflodge stack has not started a hub yet");
      return;
    }
    const logLevel = options.errorsOnly ? ["--log-level", "error"] : [];
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make(
        "docker",
        [...logLevel, "compose", "--project-name", PROJECT, "--file", file, ...args],
        {
          stdin: options.interactive ? "inherit" : "ignore",
          stdout: "inherit",
          stderr: "inherit",
          // Ctrl-C must also reach Compose, including while following logs.
          detached: false,
          ...(options.file ? { env: { COMPOSE_IGNORE_ORPHANS: "true" }, extendEnv: true } : {}),
        },
      ),
    );
    if (exitCode !== 0) {
      yield* Effect.fail(new Error(`docker compose ${args[0]} exited with ${exitCode}`));
    }
  }).pipe(
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.fail(
        new Error("elflodge stack runs the hub and a Runner with Docker: install Docker"),
      ),
    ),
    Effect.mapError(ensureError),
  );
}

/** What `docker` with `args` prints, failing unless it succeeds. */
function dockerOutput(args: readonly string[]) {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make("docker", args, {
        stderr: "inherit",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) {
      return yield* Effect.fail(new Error(`docker ${args[0]} exited with ${exitCode}`));
    }
    return stdout;
  }).pipe(
    Effect.scoped,
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.fail(
        new Error("elflodge stack runs the hub and a Runner with Docker: install Docker"),
      ),
    ),
    Effect.mapError(ensureError),
  );
}

/**
 * Reads only lifecycle metadata and our nonsecret declaration, never retained environment values.
 */
function existingRunner() {
  return Effect.gen(function* () {
    const output = yield* dockerOutput([
      "ps",
      "--all",
      "--filter",
      `label=com.docker.compose.project=${PROJECT}`,
      "--filter",
      "label=com.docker.compose.service=runner",
      "--filter",
      "label=com.docker.compose.oneoff=False",
      "--format",
      `{{json .State}}\t{{json (.Label "${RUNNER_CONFIG_LABEL}")}}`,
    ]);
    if (output.trim() === "") return undefined;
    const containers = output.trim().split("\n");
    if (containers.length !== 1) {
      return yield* Effect.fail(
        new Error(
          "The stack has more than one Runner container; inspect it with docker compose before starting",
        ),
      );
    }
    return yield* Effect.try({
      try: () => {
        const [running, configuration] = containers[0].split("\t");
        return {
          running: z.parse(z.string(), JSON.parse(running)) === "running",
          configuration: z.parse(z.string(), JSON.parse(configuration)),
        };
      },
      catch: ensureError,
    });
  });
}

/**
 * Holds the lock while a mutating command runs, so starts, stops, deletes and sign-ins cannot
 * race over the state or containers. After a command is killed, proper-lockfile takes the lock
 * over once its holder stops refreshing it, by default after 10 seconds.
 */
const lockState = Effect.acquireRelease(
  makeStateDir.pipe(
    Effect.provide(NodeFileSystem.layer),
    Effect.andThen(
      Effect.tryPromise({
        try: () =>
          lockfile.lock(STATE_DIR, {
            lockfilePath: path.join(STATE_DIR, "lock"),
            // Without it, proper-lockfile throws from a timer, outside any fiber, and the process
            // ends outside the command's error handling.
            onCompromised: (error) =>
              process.stderr.write(
                `elflodge stack lost its lock (${error.message}), so another command could change the stack\n`,
              ),
          }),
        catch: (caught) => {
          const error = ensureError(caught);
          return "code" in error && error.code === "ELOCKED"
            ? new Error(
                "Another elflodge stack command is changing the stack; if it was killed, its lock expires after 10 seconds",
              )
            : error;
        },
      }),
    ),
    Effect.mapError(ensureError),
  ),
  // Releasing a lock that was lost fails, and changes nothing.
  (release) => Effect.tryPromise(() => release()).pipe(Effect.ignore),
);

function stackClient(
  port: number,
  headers: Record<string, string>,
): ContractRouterClient<typeof apiContract> {
  return createORPCClient(
    createProblemDetailsLink(apiContract, { origin: hubUrl(port), url: "/", headers }),
  );
}

/** Signs in as the owner, for what only a member may do: making keys and setting the default model. */
function signIn(state: State) {
  // Setup or the first start after an upgrade normally signs in at most twice as the hub comes up,
  // before anyone uses the dashboard, so a 429 from Better Auth's sign-in rate limit waits for the
  // next start instead of an immediate retry.
  return Effect.tryPromise({
    try: async (signal) => {
      const url = hubUrl(state.port);
      // Better Auth's origin check applies to this sign-in even though it runs in Node.
      const headers = new Headers({ origin: url });
      const auth = createAuthClient({ baseURL: url, fetchOptions: { headers } });
      await auth.signIn.email(
        { email: OWNER_EMAIL, password: state.ownerPassword },
        {
          signal,
          onSuccess: setCookieToHeader(headers),
          onResponse: async ({ response }) => {
            if (!response.ok) {
              throw new Error(
                `The hub refused the owner's sign-in (HTTP ${response.status}): ${await response.text()}`,
              );
            }
          },
        },
      );
      return stackClient(state.port, { cookie: headers.get("cookie") ?? "" });
    },
    catch: asError,
  });
}

type StateWithReadKey = State & { runnerReadKey: string };

function hasReadKey(state: State): state is StateWithReadKey {
  return state.runnerReadKey !== undefined;
}

/** Creates missing keys, saving a new registration key before asking the hub for the next key. */
function createMissingKeys(state: State) {
  return Effect.gen(function* () {
    if (state.registrationKey && state.apiKey && hasReadKey(state)) return state;
    const client = yield* signIn(state);
    const create = (input: Parameters<typeof client.apiKeys.create>[0]) =>
      Effect.tryPromise({
        try: (signal) => client.apiKeys.create(input, { signal }),
        catch: asError,
      }).pipe(Effect.tapError(() => say(`Could not create the "${input.name}" key.`)));
    if (state.registrationKey === undefined) {
      const { key } = yield* create({
        name: "elflodge stack runners",
        permissions: { runner: ["register"] },
      });
      state = { ...state, registrationKey: key };
      yield* writeState(state);
    }
    if (state.apiKey === undefined) {
      const { key } = yield* create({
        name: "elflodge stack jobs",
        permissions: {
          job: [...KEY_PERMISSIONS.job],
          runner: ["read"],
        },
      });
      return { ...state, apiKey: key, runnerReadKey: key };
    }
    if (hasReadKey(state)) return state;
    // Grants are fixed, and stack env may already have given the jobs key to other clients.
    const { key } = yield* create({
      name: "elflodge stack runner listing",
      permissions: { runner: ["read"] },
    });
    return { ...state, runnerReadKey: key };
  });
}

/**
 * Makes `state.model` the Organization's default model when this start was `given` it, or when there
 * is no default yet, as on a first start. Another default stays: an owner may have set it since.
 * Answers the default that then holds and whether a connected Runner offers any model.
 */
function ensureDefaultModel(state: State, given: boolean) {
  return Effect.gen(function* () {
    const { provider, id: modelId } = state.model;
    const jobs = stackClient(state.port, { "x-api-key": state.apiKey ?? "" });
    const { models, defaultModel } = yield* Effect.tryPromise({
      try: (signal) => jobs.models.list(undefined, { signal }),
      catch: asError,
    });
    const offersAny = models.some((model) => model.connected);
    const isDefault = defaultModel?.provider === provider && defaultModel.modelId === modelId;
    // With nothing on offer the hub would refuse any default, and the missing login is what to say.
    if (isDefault || (!given && (defaultModel !== null || !offersAny))) {
      return { defaultModel, offersAny };
    }
    const owner = yield* signIn(state);
    const set = yield* Effect.tryPromise({
      try: (signal) => owner.models.setDefault({ defaultModel: { provider, modelId } }, { signal }),
      catch: asError,
    }).pipe(
      // The hub refuses a model it has not heard is offered, and a Runner that was running already
      // reports a login just made seconds later.
      Effect.retry({
        while: (error) => problemOf(error)?.status === 400,
        schedule: Schedule.spaced("1 second"),
        times: 10,
      }),
    );
    return { defaultModel: set.defaultModel, offersAny };
  }).pipe(
    Effect.mapError(
      (error) =>
        new Error(
          `The default model was not set: ${error.message}\nIf you changed the owner's password, set the default model in the dashboard.`,
          { cause: error },
        ),
    ),
  );
}

/** The model for this start: the flags given, else the last start's, else the first model. */
function chooseModel(
  flags: { provider?: string; model?: string },
  saved: Model | undefined,
): Model {
  const provider = flags.provider ?? saved?.provider ?? DEFAULT_MODEL.provider;
  const sameProvider = provider === saved?.provider;
  const id =
    flags.model ??
    (sameProvider ? saved?.id : undefined) ??
    (provider === DEFAULT_MODEL.provider ? DEFAULT_MODEL.id : undefined);
  if (id === undefined) throw new Error(`Give the model of ${provider} with --model`);
  return { provider, id };
}

type StartFlags = {
  port?: number;
  env?: string[];
  clearEnv?: boolean;
  search?: string[];
  resetSearch?: boolean;
} & Parameters<typeof chooseModel>[0];

/** Proposes settings without committing a failed start's selection or endpoint. */
function stateForStart(flags: StartFlags, saved: State | undefined) {
  return Effect.gen(function* () {
    if (flags.env !== undefined && flags.clearEnv) {
      return yield* Effect.fail(new Error("Use either --env or --clear-env, not both"));
    }
    if (flags.search !== undefined && flags.resetSearch) {
      return yield* Effect.fail(new Error("Use either --search or --reset-search, not both"));
    }
    const model = yield* Effect.try({
      try: () => chooseModel(flags, saved?.model),
      catch: ensureError,
    });
    const state: State = saved ?? {
      postgresPassword: secret(),
      betterAuthSecret: secret(),
      ownerPassword: secret(),
      port: 8787,
      model,
      providers: [],
      env: [],
      search: [],
      apparmor: "unconfined",
    };
    const env = flags.clearEnv ? [] : (flags.env ?? state.env);
    const search = flags.resetSearch ? [] : (flags.search ?? state.search);
    return {
      ...state,
      port: flags.port ?? state.port,
      model,
      providers:
        saved?.apiKey !== undefined
          ? [...new Set([...saved.providers, saved.model.provider])].toSorted()
          : [],
      env: [...new Set(env)].toSorted(),
      // In the order given: the Runner tries the providers in that order.
      search: [...new Set(search)],
    };
  });
}

/**
 * Explicit forwarding must not replace the stack's endpoint, model providers or volume location.
 */
const environmentName = z.string().check(
  z.regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Give an environment variable name, without a value"),
  z.refine(
    (name) =>
      ![
        "HUB_URL",
        "RUNNER_REGISTRATION_KEY",
        "RUNNER_MODEL_PROVIDERS",
        "RUNNER_DATA_DIR",
        "RUNNER_EXTENSIONS_DIR",
        "RUNNER_WEB_SEARCH",
      ].includes(name),
    "This variable is configured by the stack",
  ),
);

function requireForwardedEnvironment(names: readonly string[]) {
  return Effect.gen(function* () {
    const missing = names.filter((name) => process.env[name] === undefined);
    if (missing.length > 0) {
      yield* Effect.fail(
        new Error(
          `Creating the Runner requires these forwarded variables: ${missing.join(", ")}. Set them again, or use --clear-env and elflodge stack login for persistent authentication`,
        ),
      );
    }
  });
}

/** The version of the images to run: this command's, unless `ELFLODGE_VERSION` names another. */
function imageVersion(version: string) {
  return Config.String("ELFLODGE_VERSION").pipe(Config.withDefault(version));
}

function say(message: string) {
  return Effect.sync(() => process.stderr.write(`${message}\n`));
}

const modelFlags = {
  provider: z.optional(
    z
      .string()
      .check(
        z.describe(
          "The provider of the model to make the Organization's default, as Pi names it, such as openrouter; openrouter at first, then the last one given.",
        ),
      ),
  ),
  model: z.optional(
    z
      .string()
      .check(
        z.describe(
          "The model to make the Organization's default, which Batches that name none run on, as Pi names it, such as openrouter/free; openrouter/free at first, then the last one given. Without --provider and --model, a default already set stays.",
        ),
      ),
  ),
};

/** Starts the stack in the background, waiting for the hub and the Runner's completed startup. */
function start(version: string, flags: StartFlags) {
  return Effect.gen(function* () {
    yield* lockState;
    const saved = yield* readState();
    let state = yield* stateForStart(flags, saved);
    const images = yield* imageVersion(version);
    // Save initial secrets even if Docker is unavailable, and before preflight can create a
    // volume. An existing deployment's settings stay authoritative until its hub is healthy.
    if (saved === undefined) yield* writeState(state);
    const runner = yield* existingRunner();
    const needsReplacing = (proposed: State) =>
      runner === undefined ||
      flags.env !== undefined ||
      runner.configuration !== runnerConfiguration(proposed, images);
    // Before any sign-in, which would be for nothing where no sandbox starts. A stopped Runner is
    // checked again, as the machine may have changed since it last ran.
    if (needsReplacing(state) || !runner?.running) {
      yield* pullRunnerImage(images);
      state = { ...state, apparmor: yield* findApparmorProfile(state, images) };
    }
    const replaceRunner = needsReplacing(state);
    const interactive = process.stdin.isTTY && process.stdout.isTTY;
    if (replaceRunner) yield* requireForwardedEnvironment(state.env);
    const modelGiven = flags.provider !== undefined || flags.model !== undefined;
    // Only a model about to become the default is checked: a start that keeps the default works with
    // whatever the Runner is signed in to, which need not include the last provider given.
    const checksModel = modelGiven || saved?.apiKey === undefined;
    const authCheck = [
      "auth-check",
      "--provider",
      state.model.provider,
      "--model",
      state.model.id,
      ...(interactive ? ["--login"] : []),
    ];
    // Temporary preflight is valid only when it has the same authentication inputs as the Runner
    // being started. A replacement uses its proposed environment. For reuse, a matching image and
    // the shared credential volume establish equivalence when no variables are forwarded.
    // Docker-retained inputs must be checked inside the existing Runner.
    if (checksModel && (replaceRunner || (!runner?.running && state.env.length === 0))) {
      yield* runRunnerCommand(state, images, authCheck, interactive, interactive);
    } else if (checksModel && runner?.running) {
      // Validate against the retained environment, not the caller's current shell. A stopped
      // existing container starts with its own environment without requiring that shell again.
      yield* compose(
        ["exec", ...(interactive ? [] : ["-T"]), "runner", "node", "dist/main.mjs", ...authCheck],
        { interactive },
      ).pipe(
        Effect.mapError(
          (error) =>
            new Error(
              `${error.message}. The existing Runner was not stopped. Check elflodge stack logs; to repair provider authentication, run ${CommandLine.display(["elflodge", "stack", "login", "--provider", state.model.provider])}, then elflodge stack start.`,
            ),
        ),
      );
    }
    yield* writeComposeFile(state, images);
    // The first Runner needs a registration key from the healthy hub before it can start.
    yield* compose(["up", "-d", "--wait", "--wait-timeout", "60", "hub"]);
    yield* writeState(state);
    const keys = yield* Effect.result(createMissingKeys(state));
    if (Result.isSuccess(keys)) {
      if (keys.success !== state) yield* writeState(keys.success);
      if (keys.success.registrationKey !== state.registrationKey) {
        yield* writeComposeFile(keys.success, images);
      }
      state = keys.success;
    } else if (state.registrationKey === undefined || state.apiKey === undefined) {
      // A fresh stack still needs its registration and jobs keys to be usable.
      yield* say("The Runner has not started. The next stack start will try again.");
      yield* Effect.fail(keys.failure);
    }
    yield* compose([
      "up",
      "-d",
      "--wait",
      "--wait-timeout",
      "60",
      "--no-deps",
      replaceRunner ? "--force-recreate" : "--no-recreate",
      "runner",
    ]).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          const launched = replaceRunner || !runner?.running;
          // Cleanup must also finish on interruption, before the mutation lock is released.
          // Preserve the container and environment for repair, and leave existing work alone.
          const disposition = launched
            ? yield* compose(["stop", "--timeout", "10", "runner"]).pipe(
                Effect.match({
                  onSuccess: () => "The Runner was stopped",
                  onFailure: (error) =>
                    `Stopping the Runner failed: ${error.message}. It may still be running or restarting`,
                }),
              )
            : "The existing Runner was not stopped";
          yield* say(
            `Runner startup did not complete. ${disposition}; the hub and saved data remain. Check elflodge stack status and elflodge stack logs.`,
          );
        }),
      ),
    );
    const capabilities = yield* Effect.fromResult(keys).pipe(
      Effect.flatMap(readRunnerCapabilities),
      Effect.result,
    );
    yield* say(webSearchStatus(state, capabilities));
    const settled = yield* Effect.result(ensureDefaultModel(state, modelGiven));
    yield* say(
      [
        `The hub is at ${hubUrl(state.port)}. The stack runs in the background.`,
        `Sign in to the dashboard at ${hubUrl(state.port)}/dashboard/ as ${OWNER_EMAIL}. elflodge stack initial-password prints the initial password.`,
        "elflodge commands use it while ELFLODGE_URL and ELFLODGE_API_KEY are unset;",
        "elflodge stack env prints them for other clients.",
        "Use elflodge stack status or elflodge stack logs to check it, and elflodge stack stop to stop it.",
      ].join("\n"),
    );
    if (Result.isFailure(settled)) {
      // The stack runs all the same, so only a start asked for this default fails.
      if (modelGiven) yield* Effect.fail(settled.failure);
      yield* say(settled.failure.message);
      return;
    }
    const { defaultModel, offersAny } = settled.success;
    if (!offersAny) {
      yield* say(
        `The Runner offers no models, so no new job starts. Sign in to a provider with ${CommandLine.display(["elflodge", "stack", "login", "--provider", state.model.provider])}.`,
      );
    }
    if (defaultModel !== null) {
      yield* say(
        `Batches that name no model run on ${defaultModel.modelId} from ${defaultModel.provider}. elflodge models list shows what else the Runner offers.`,
      );
    }
  }).pipe(Effect.scoped);
}

/**
 * Reads the capabilities of the stack's Runner, which reports its container hostname in its hello.
 * If several Runners used that name, take the one heard from most recently. Null means the hub
 * has no readable capabilities for it; undefined means no Runner had that name.
 */
function readRunnerCapabilities({ port, runnerReadKey }: StateWithReadKey) {
  return Effect.gen(function* () {
    const client = stackClient(port, { "x-api-key": runnerReadKey });
    const name = (yield* dockerOutput([
      "compose",
      "--project-name",
      PROJECT,
      "--file",
      COMPOSE_FILE,
      "exec",
      "-T",
      "runner",
      "hostname",
    ])).trim();
    const runners = yield* Effect.tryPromise({
      try: (signal) => client.runners.list(undefined, { signal }),
      catch: asError,
    });
    const ours = runners.filter((runner) => runner.name === name);
    return Array.isReadonlyArrayNonEmpty(ours)
      ? Array.max(
          ours,
          Order.mapInput(Order.Date, (runner: Runner) => runner.lastSeenAt),
        ).capabilities
      : undefined;
  });
}

function capabilityReadFailure(state: State, error: Error) {
  const message = `The hub could not be asked what web search does (${error.message}). See elflodge stack logs for the Runner's search settings.`;
  return state.runnerReadKey === undefined
    ? `${message} If the owner's initial password has changed, the stack cannot create its Runner read key. Your jobs and data are still in place.`
    : message;
}

/** What web search does on the stack's Runner, from what it reported, and how to change it. */
function webSearchStatus(
  state: State,
  reported: Result.Result<RunnerCapabilities | null | undefined, Error>,
) {
  const search = Result.isSuccess(reported) ? reported.success?.webSearch : undefined;
  const status = Result.isFailure(reported)
    ? capabilityReadFailure(state, reported.failure)
    : search === undefined
      ? "The Runner did not report what web search does: see elflodge stack logs."
      : !search.enabled
        ? "Web search is off."
        : [
            search.onlyForModelsOf !== undefined
              ? `Web search is on only for jobs on a model of ${search.onlyForModelsOf}.`
              : search.allowedProviders === undefined
                ? "Web search may use any provider the Runner finds a key for, keyless ones included."
                : `Web search is on through ${search.allowedProviders.join(", ")}.`,
            ...(search.openai === undefined
              ? []
              : [
                  search.openai.mayUseApiKey
                    ? "OpenAI searches may be billed to an API key."
                    : "OpenAI searches go only through the ChatGPT subscription, within its limits.",
                ]),
          ].join(" ");
  return [
    status,
    "elflodge stack start --search <provider> sets RUNNER_WEB_SEARCH, with its key forwarded by --env; --reset-search unsets it.",
  ].join("\n");
}

function runCredentialCommand(
  version: string,
  command: "login" | "logout",
  input: { provider?: string; withApiKey?: boolean },
) {
  return Effect.gen(function* () {
    // The container reads the key through `run -T`, where stdin is never a terminal, so only this
    // process can tell that a key would be typed, echoed, into the terminal.
    if (input.withApiKey && process.stdin.isTTY) {
      yield* Effect.fail(
        new Error(
          "Pipe the API key to elflodge stack login --with-api-key, or use elflodge stack login for hidden entry.",
        ),
      );
    }
    yield* lockState;
    const saved = yield* readState();
    const state = saved ?? (yield* stateForStart({}, undefined));
    if (saved === undefined) yield* writeState(state);
    // Authentication never imports the deployment's forwarded environment or changes the last
    // provider given. The isolated container shares only the Runner's existing data volume.
    yield* runRunnerCommand(
      { ...state, env: [] },
      yield* imageVersion(version),
      [
        command,
        "--provider",
        input.provider ?? state.model.provider,
        ...(input.withApiKey ? ["--with-api-key"] : []),
      ],
      command === "login",
      command === "login" && !input.withApiKey && process.stdin.isTTY && process.stdout.isTTY,
    );
  }).pipe(Effect.scoped);
}

/**
 * Runs a command's `work` to its end, its failure an `Error` for trpc-cli to print, with the exit
 * code Effect's teardown gives it: 130 when a signal interrupted it, and an error's own
 * `Runtime.errorExitCode`, else 1.
 */
export function runToEnd(
  work: Effect.Effect<
    void,
    unknown,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >,
) {
  // runMain interrupts on signals and waits for scoped Compose children before releasing the
  // mutation lock. Its teardown leaves ordinary failures to trpc-cli's error formatter.
  return new Promise<void>((resolve, reject) => {
    NodeRuntime.runMain(work.pipe(Effect.provide(NodeServices)), {
      disableErrorReporting: true,
      teardown: (exit, onExit) => {
        if (Exit.isSuccess(exit)) resolve();
        else if (Cause.hasInterruptsOnly(exit.cause)) Runtime.defaultTeardown(exit, onExit);
        else {
          // Set before trpc-cli exits, as `runElflodgeCli` keeps a code already set: 124 for a
          // timed-out wait, say, rather than trpc-cli's 1.
          process.exitCode = Runtime.getErrorExitCode(Cause.squash(exit.cause));
          reject(asError(Cause.squash(exit.cause)));
        }
      },
    });
  });
}

/** The `stack` commands, running the images of `version`. */
export function stackCommands(version: string) {
  return os.router({
    start: os
      .meta({
        default: true,
        description:
          "Run and manage a hub, a Runner and Postgres on this machine. Starts the stack in the background with Docker and returns once the hub is healthy and the Runner has initialized and synced with it. The first start creates the hub's owner and an API key, which elflodge commands use while ELFLODGE_URL and ELFLODGE_API_KEY are unset. Use stack login for persistent provider authentication, or --env to forward explicitly named variables to the Runner. An interactive first start offers login if authentication is missing. Batches that name no model run on the Organization's default, openrouter/free from openrouter until --provider and --model or an owner set another.",
      })
      .input(
        z.object({
          port: z.optional(
            z
              .int()
              .check(
                z.describe(
                  "The port on this machine the hub listens on; 8787 at first, then the last one given.",
                ),
              ),
          ),
          ...modelFlags,
          env: z.optional(
            z
              .array(environmentName)
              .check(
                z.minLength(1),
                z.describe(
                  "Forward named host variables to the Runner under the same names; repeatable. Saves names only. Omit to retain the list; supply a list to replace it and refresh values, requiring Runner recreation.",
                ),
              ),
          ),
          clearEnv: z.optional(
            z
              .boolean()
              .check(
                z.describe("Clear all forwarded variable names; cannot be combined with --env."),
              ),
          ),
          search: z.optional(
            z
              .array(z.string().check(z.minLength(1)))
              .check(
                z.minLength(1),
                z.describe(
                  "Let jobs search the web through the named provider, as pi-web-access names it, such as brave; repeatable. Sets the Runner's RUNNER_WEB_SEARCH. A key forwarded with --env alone turns on no provider. Omit to retain the list; supply a list to replace it.",
                ),
              ),
          ),
          resetSearch: z.optional(
            z
              .boolean()
              .check(
                z.describe(
                  "Forget the named providers: web search goes back to the Runner's default, only for jobs whose model runs on a ChatGPT subscription, through it. Cannot be combined with --search.",
                ),
              ),
          ),
        }),
      )
      .handler(({ input }) => runToEnd(start(version, input))),
    stop: os
      .meta({
        description:
          "Stops the stack, keeping the database, Runner data and saved credentials for the next start.",
      })
      // Without an input, trpc-cli offers a `--json` it cannot describe.
      .input(z.object({}))
      .handler(() => runToEnd(lockState.pipe(Effect.andThen(compose(["stop"])), Effect.scoped))),
    delete: os
      .meta({
        description:
          "Stops the stack and deletes its database and Runner volumes, including jobs and provider sign-ins, and its saved credentials file.",
      })
      // Without an input, trpc-cli offers a `--json` it cannot describe.
      .input(z.object({}))
      .handler(() =>
        runToEnd(
          Effect.gen(function* () {
            yield* lockState;
            const state = yield* readState();
            // Login can create the data volume before the first start writes a deployment.
            const file =
              state === undefined
                ? undefined
                : yield* writeTemporaryComposeFile(
                    composeFile({ ...state, env: [] }, yield* imageVersion(version)),
                  );
            yield* compose(["down", "--remove-orphans", "--volumes"], { errorsOnly: true, file });
            // Compose succeeds when a volume is still in use, and keeps it; its password is in the
            // state, so the state goes only with the volumes.
            const left = yield* dockerOutput([
              "volume",
              "ls",
              "--quiet",
              "--filter",
              `label=com.docker.compose.project=${PROJECT}`,
            ]);
            if (left.trim() !== "") {
              yield* Effect.fail(
                new Error(
                  `Docker kept volumes still in use, so the keys and secrets for them stay: ${left.trim().split("\n").join(", ")}`,
                ),
              );
            }
            const fs = yield* FileSystem.FileSystem;
            // Keep the directory and its lock until this command releases it.
            yield* fs.remove(STATE_FILE, { force: true });
            yield* fs.remove(COMPOSE_FILE, { force: true });
          }).pipe(Effect.scoped),
        ),
      ),
    status: os
      .meta({
        description:
          "Shows the stack's containers, health, image versions, hub URL and provider authentication source, without secrets or refreshing authentication.",
      })
      .input(z.object({}))
      .handler(() =>
        runToEnd(
          Effect.gen(function* () {
            const state = yield* readState();
            if (state !== undefined) yield* say(`Hub URL: ${hubUrl(state.port)}`);
            yield* compose(["ps", "--all"]);
            if (state === undefined) return;
            const runner = yield* existingRunner();
            if (runner?.running) {
              yield* compose(["exec", "-T", "runner", "node", "dist/main.mjs", "auth-status"]);
            } else {
              yield* say(
                "Provider authentication: runtime unavailable while the Runner is stopped or absent; credentials have not been validated.",
              );
              if (state.env.length > 0) {
                yield* say(
                  `Configured forwarding names: ${state.env.join(", ")}. Existing containers retain their creation-time environment; recreation requires the external values again.`,
                );
              }
            }
          }).pipe(Effect.scoped),
        ),
      ),
    logs: os
      .meta({ description: "Prints the stack's container logs." })
      .input(
        z.object({
          follow: z.optional(z.boolean().check(z.describe("Keep following new log output."))),
        }),
      )
      .handler(({ input }) => runToEnd(compose(["logs", ...(input.follow ? ["--follow"] : [])]))),
    login: os
      .meta({
        description:
          "Saves a provider API key or subscription sign-in in the Runner's data volume, without starting the stack. A running Runner then offers the provider's models. Interactive API key entry is hidden. See the Runner's README for what a sign-in allows.",
      })
      .input(
        z.object({
          provider: z.optional(
            z
              .string()
              .check(
                z.describe(
                  "The provider to authenticate to, as Pi names it, such as openrouter; defaults to the last one stack start was given. Does not change the default model.",
                ),
              ),
          ),
          withApiKey: z.optional(
            z
              .boolean()
              .check(
                z.describe(
                  "Read one provider API key from stdin and save it in the Runner's data volume, without interactive prompts.",
                ),
              ),
          ),
        }),
      )
      .handler(({ input }) => runToEnd(runCredentialCommand(version, "login", input))),
    logout: os
      .meta({
        description:
          "Removes a provider's stored credential from the Runner's data volume, without changing the deployment or forwarded environment.",
      })
      .input(
        z.object({
          provider: z.optional(
            z
              .string()
              .check(
                z.describe(
                  "The provider whose stored credential to remove; defaults to the last one stack start was given.",
                ),
              ),
          ),
        }),
      )
      .handler(({ input }) => runToEnd(runCredentialCommand(version, "logout", input))),
    "initial-password": os
      .meta({
        description:
          "Prints the initial password for the stack's dashboard owner. If you changed it, sign in with the password you chose.",
      })
      .input(z.object({}))
      .handler(() =>
        Effect.runPromise(
          Effect.gen(function* () {
            const state = yield* readState();
            if (!state) {
              return yield* Effect.fail(new Error("elflodge stack has not started a hub yet"));
            }
            return yield* Effect.sync(() => {
              process.stdout.write(`${state.ownerPassword}\n`);
            });
          }),
        ),
      ),
    env: os
      .meta({
        description:
          "Prints the hub's address and the API key elflodge stack made as shell exports, for clients other than elflodge.",
      })
      // Without an input, trpc-cli offers a `--json` it cannot describe.
      .input(z.object({}))
      .handler(() =>
        Effect.runPromise(
          Effect.gen(function* () {
            const hub = yield* savedHub();
            if (hub === undefined) {
              return yield* Effect.fail(new Error("elflodge stack has not started a hub yet"));
            }
            return yield* Effect.sync(() => {
              process.stdout.write(
                `export ELFLODGE_URL=${hub.url.origin}\nexport ELFLODGE_API_KEY=${hub.apiKey}\n`,
              );
            });
          }),
        ),
      ),
  });
}
