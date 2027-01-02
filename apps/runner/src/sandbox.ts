import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  type FilterRequestCallback,
  type SandboxRuntimeConfig,
  SandboxManager,
} from "@anthropic-ai/sandbox-runtime";
import { awaitWithContext, BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type BinaryReader,
  type DirReader,
  err,
  type ExecutionEnv,
  ExecutionError,
  FileError,
  type FileWatcher,
  ok,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
} from "@earendil-works/pi-durable/env";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { Data, Effect, Equal, FileSystem, Layer, Predicate, Record, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import ensureError from "ensure-error";

import runnerPackage from "../package.json" with { type: "json" };
import {
  DEFAULT_NETWORK_SETTINGS,
  describeNetwork,
  hostAddresses,
  type NetworkSettings,
  sandboxNetwork,
} from "./network.ts";

// A job's Execution environment (ADR 0027): pi-env's daemon, started inside an OS sandbox of the
// job's own by Anthropic's sandbox-runtime, carries out the job's file operations and runs its
// commands, and the Runner reaches it through pi-env's `RemoteExecutionEnv`. So every file access
// and every command of the job meets the same rules, enforced by the kernel: the job reads the
// system's programs and libraries, any folders the operator adds, and its own Workspace and temp
// directory, writes only the last two, and reaches the network only through sandbox-runtime's
// proxies, which hold it to the Runner's network policy (`network.ts`). Where the host has a user
// systemd manager, the sandbox runs in a systemd scope that caps the job's memory.

/**
 * What a job may read of the host besides its own folders: Codex CLI's "platform defaults", the
 * system paths it keeps readable when reads are restricted, "intentionally system-level paths only
 * … so `include_platform_defaults` does not silently widen access to user data"
 * (`codex-rs/linux-sandbox/src/bwrap.rs`, and the paths of
 * `codex-rs/sandboxing/src/seatbelt_read_only_platform_defaults.sbpl` for macOS). sandbox-runtime
 * skips those that do not exist on the host, as Codex does.
 */
const SYSTEM_READ_PATHS: Partial<Record.ReadonlyRecord<NodeJS.Platform, readonly string[]>> = {
  linux: [
    "/bin",
    "/sbin",
    "/usr",
    "/etc",
    "/lib",
    "/lib64",
    "/nix/store",
    "/run/current-system/sw",
  ],
  darwin: [
    // Codex's profile grants some paths less than a read: only loading code, or only reading
    // metadata. sandbox-runtime has only read grants, so this list departs from Codex in three
    // ways. /System/Library/Extensions (Codex: loading code only) and /System/Library/CoreServices
    // (Codex: the folder and two files in it) are readable in full; both hold Apple's system files,
    // not user data, and Gemini CLI's strict profile reads all of /System. Codex's metadata-only
    // rules are left out, as sandbox-runtime allows reading every folder's metadata when reads
    // are denied. Two paths Codex's profile lacks are added, as jobs on macOS 15 need them:
    // /private/var/select, the system's choice of shell, which /bin/sh reads before every command,
    // and /System/Library/OpenSSL, the OpenSSL configuration, without which a job's `node` cannot
    // start.
    "/bin",
    "/sbin",
    "/usr/bin",
    "/usr/sbin",
    "/usr/lib",
    "/usr/libexec",
    "/usr/share",
    "/usr/local/lib",
    "/etc",
    "/private/etc",
    "/opt/homebrew/lib",
    "/Library/Apple",
    "/Library/Filesystems/NetFSPlugins",
    "/Library/Preferences",
    "/private/var/db/timezone",
    "/private/var/db/DarwinDirectory/local/recordStore.data",
    "/private/var/select",
    "/var/db",
    "/private/var/db",
    "/System/Library/Extensions",
    "/System/Library/Frameworks",
    "/System/Library/PrivateFrameworks",
    "/System/Library/SubFrameworks",
    "/System/Library/CoreServices",
    "/System/Library/OpenSSL",
    "/System/iOSSupport/System/Library/Frameworks",
    "/System/iOSSupport/System/Library/PrivateFrameworks",
    "/System/iOSSupport/System/Library/SubFrameworks",
  ],
};

/**
 * sandbox-runtime's seccomp helpers, which run inside the sandbox it starts: under
 * `denyRead: ["/"]` a job must be granted them. The package does not export their path, so it is
 * found next to its main module.
 */
const SECCOMP_HELPERS = fileURLToPath(
  new URL("../vendor/seccomp", import.meta.resolve("@anthropic-ai/sandbox-runtime")),
);

/**
 * The variables of the Runner's environment a job's daemon keeps, with every `LC_*`; everything
 * else, keys included, stays out. They describe the user and the locale, as POSIX defines them (XBD
 * chapter 8), and sudo's `env_reset` and systemd's services keep them too. `HOME` and `TMPDIR` are
 * the job's own, set inside the sandbox; terminal variables such as `TERM` are left out, since
 * commands run without a terminal.
 */
const KEPT_VARIABLES = ["PATH", "SHELL", "LOGNAME", "USER", "LANG", "LANGUAGE", "TZ"];

/**
 * The `oom_score_adj` of every job's processes on Linux: the most a process can have, so that when
 * the host runs out of memory the kernel kills a job's process rather than the Runner, which holds
 * every job. The kernel picks the process with the most memory once this score is added, in
 * thousandths of the host's memory, so at a lower score the Runner, the largest process, could
 * still be picked: at 500 against a user service's 200, whenever it held 30% of the host's memory
 * more than a job's largest process; at 1000, only past 80%. A job survives losing a process, as
 * when it goes over its own limit. The score is set as the daemon starts, before its sandbox, so
 * everything it starts inherits it; a systemd scope cannot set one (`OOMScoreAdjust=` is a service
 * setting), and raising a process's own score needs no privilege.
 */
const JOB_OOM_SCORE_ADJ = 1000;

/** `command`, run with the score of a job's processes where the platform has one. */
function withJobOomScore(command: readonly string[]): string[] {
  return process.platform === "linux"
    ? ["choom", "-n", String(JOB_OOM_SCORE_ADJ), "--", ...command]
    : [...command];
}

/**
 * The shell sandbox-runtime runs the commands it wraps in: the startup check and the start of a
 * job's daemon. Its default is bash, which it looks up by name on every wrap with a blocking
 * `which` spawn: under load that took about a tenth of the Runner's thread and, past its 1 s
 * timeout, failed wraps (anthropics/sandbox-runtime#548). Both commands are plain sh, like the
 * Runner's own around them, so any `/bin/sh` serves, dash in the Runner's Debian image included.
 * The daemon's start `exec`s it, and the daemon runs the agent's commands in a shell of its own
 * choosing, bash where the host has it. Given an absolute path, sandbox-runtime skips the spawn
 * only with the patch in `patches/`, which goes once a release includes
 * anthropics/sandbox-runtime#594, whose lookup searches `PATH` without spawning.
 */
const JOB_SHELL = "/bin/sh";

/** How the Runner runs every job's sandbox. */
export interface SandboxSettings {
  /** Folders a job may read besides the system's, such as tools installed in a home folder. */
  extraReadPaths: readonly string[];
  /** Each job's memory limit, in systemd's notation such as `1G`. */
  jobMemoryLimit: string;
  /** Runs jobs without a sandbox where none can start, instead of refusing to run them. */
  runWithoutSandbox: boolean;
}

/**
 * A job's own folders, by their real paths: its Workspace, and its temp directory, which may not
 * exist yet. sandbox-runtime grants them at their real paths, and its macOS profile denies a job
 * reading a symbolic link on the way, such as `/var` in `/var/folders/…`, macOS's temp folder.
 */
export interface JobDirs {
  workspace: string;
  temp: string;
}

/** A job's environment, and how to stop everything it started. */
export interface JobEnvironment {
  /** Each of its operations ends as soon as the context it is given is aborted (`endingOnAbort`). */
  env: ExecutionEnv;
  /**
   * Tells the job's daemon to stop, which stops every process it started. Resolves without waiting
   * for it; its sandbox is released once it is gone.
   */
  close(): Promise<void>;
}

/** What the host offers jobs, found once when the Runner starts. */
export interface JobEnvironments {
  /** Why jobs run without a sandbox, if they do; only with `runWithoutSandbox`. */
  unsandboxedBecause: string | undefined;
  /** Why jobs run without a memory cap, if they do. */
  uncappedBecause: string | undefined;
  /** What the agent is told about its commands' network, unless they run without a sandbox. */
  networkNote: string | undefined;
  /**
   * sandbox-runtime's HTTP proxy, with its credentials, for requests the Runner makes for jobs
   * from outside their sandboxes, which it then holds to jobs' network; only with a sandbox.
   */
  jobsProxy: string | undefined;
  /**
   * Opens the environment of the job `jobId`, whose files are in `workspace` and `temp`: nothing
   * starts until its first operation, and a daemon lost, as when it ran out of memory, starts
   * again. A job with Secrets gives its `variables`, which its commands find beside the kept ones,
   * and the `sandbox` whose proxy knows them, in place of the one other jobs share.
   */
  open(
    jobId: string,
    dirs: JobDirs,
    secrets?: { variables: Record.ReadonlyRecord<string, string>; sandbox: JobSandbox },
  ): JobEnvironment;
}

/** Starts a job's daemon in a sandbox of sandbox-runtime's. */
export interface JobSandbox {
  /** The shell command that starts the daemon in a sandbox. It may give up once `signal` is aborted. */
  wrap(dirs: JobDirs, readable: readonly string[], signal: AbortSignal): Promise<string>;
  /** Releases one wrap, once its daemon is gone. */
  release(): void;
}

/** Jobs cannot run in a sandbox on this host, and the operator has not allowed running without one. */
export class SandboxUnavailable extends Data.TaggedError("SandboxUnavailable")<{
  message: string;
}> {}

/**
 * Finds what the host offers jobs: starts a sandboxed command to prove the sandbox works, and a
 * systemd scope with the job's memory limit to prove memory can be capped. Without a sandbox it
 * fails with `SandboxUnavailable` naming what is missing, unless `settings.runWithoutSandbox` is
 * set and `network` is the default: the sandbox is what holds jobs to any other network. Every
 * job's commands get the network `network` describes, which is the same for every call in a
 * process, as `initializeSandboxRuntime` explains; a call with another one is a defect.
 */
export function prepareJobEnvironments(
  settings: SandboxSettings,
  network: NetworkSettings,
): Effect.Effect<JobEnvironments, SandboxUnavailable> {
  return Effect.gen(function* () {
    const daemon = localDaemon();
    const readable = [
      ...(SYSTEM_READ_PATHS[process.platform] ?? []),
      ...settings.extraReadPaths,
      path.dirname(daemon),
      SECCOMP_HELPERS,
    ];
    // Checked before the setup, whose failures read as the host lacking a sandbox, so that a
    // Runner allowed to run without one would not take this for a reason to.
    if (configuredNetwork !== undefined && !Equal.equals(configuredNetwork, network)) {
      return yield* Effect.die(
        new Error(
          "Jobs' network is set once per process: another Runner in it started with other network settings",
        ),
      );
    }
    configuredNetwork = network;
    const unsandboxedBecause = yield* setUpSandboxRuntime(daemon, readable, network);
    if (unsandboxedBecause && !settings.runWithoutSandbox) {
      return yield* new SandboxUnavailable({
        message: `Jobs cannot run in a sandbox on this host: ${unsandboxedBecause}. Install what is missing (see the runner's README), or set RUNNER_RUN_WITHOUT_SANDBOX=true to run them without one.`,
      });
    }
    if (unsandboxedBecause && !Equal.equals(network, DEFAULT_NETWORK_SETTINGS)) {
      return yield* new SandboxUnavailable({
        message: `Jobs cannot run in a sandbox on this host: ${unsandboxedBecause}. Without one, their commands reach every address, so RUNNER_NETWORK=none and RUNNER_NETWORK_EXCEPTIONS cannot apply: install what is missing (see the runner's README), or unset them to run jobs without a sandbox.`,
      });
    }
    const uncappedBecause = yield* tryMemoryCap(settings.jobMemoryLimit);
    return {
      jobsProxy: unsandboxedBecause === undefined ? yield* jobsProxy : undefined,
      unsandboxedBecause,
      uncappedBecause,
      networkNote: unsandboxedBecause === undefined ? describeNetwork(network) : undefined,
      open: (jobId: string, dirs: JobDirs, secrets?: Parameters<JobEnvironments["open"]>[2]) =>
        openJobEnvironment({
          jobId,
          daemon,
          dirs,
          readable,
          sandbox:
            unsandboxedBecause === undefined ? (secrets?.sandbox ?? SHARED_SANDBOX) : undefined,
          variables: secrets?.variables ?? {},
          memoryLimit: uncappedBecause === undefined ? settings.jobMemoryLimit : undefined,
        }),
    };
  }).pipe(Effect.provide(NodeServices));
}

/** Fails as a starting Runner does when jobs cannot run in a sandbox here. */
export function checkSandbox(settings: SandboxSettings): Effect.Effect<void, SandboxUnavailable> {
  return prepareJobEnvironments(settings, DEFAULT_NETWORK_SETTINGS).pipe(
    // sandbox-runtime otherwise keeps the process from ending.
    Effect.ensuring(Effect.promise(() => SandboxManager.reset())),
    Effect.asVoid,
  );
}

/**
 * The URL of the HTTP proxy sandbox-runtime started, which listens on the host's loopback and asks
 * for its token as the password; any user name will do. It is up once a sandbox has started.
 */
const jobsProxy = Effect.suspend(() => {
  const port = SandboxManager.getProxyPort();
  const token = SandboxManager.getProxyAuthToken();
  return port === undefined || token === undefined
    ? Effect.die(new Error("sandbox-runtime's proxy is not running"))
    : Effect.succeed(`http://runner:${token}@127.0.0.1:${port}`);
});

/** Node's implementations of the process and file-system services the Runner's checks use. */
export const NodeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
);

/**
 * A job's sandbox's own network lists. sandbox-runtime's proxies decide every destination by its
 * process-wide network configuration (`initializeSandboxRuntime`), so these lists add nothing; a
 * sandbox given an `allowedDomains`, even an empty one, has no network of its own and reaches
 * the network only through the proxies.
 */
const THROUGH_PROXIES = { allowedDomains: [], deniedDomains: [] };

/** The network settings the process's jobs have, once a Runner in it has started. */
let configuredNetwork: NetworkSettings | undefined;

/**
 * Configures this thread's copy of sandbox-runtime once: it keeps its configuration and network
 * proxies in module state. Every job's sandbox gets its own filesystem policy, so the one given here
 * applies to none of them; its network policy, made from `network`, applies to all that this copy
 * wraps, as do its proxies. With `filterRequest`, its proxy opens those jobs' HTTPS to ask it about
 * each request, as the copy for jobs with Secrets does (ADR 0060).
 *
 * Initializing also adds sandbox-runtime's one-time `SIGINT` and `SIGTERM` listeners, which reset
 * the sandbox but do not exit, and a listener on a signal turns off Node's exit on it. So the
 * process hosting the Runner exits on those signals itself, as `NodeRuntime.runMain` makes
 * `main.ts` do; otherwise it outlives the first one with its sandbox reset. This is not reported to
 * sandbox-runtime yet (`registerCleanup` in 0.0.80).
 */
let initialized: Promise<void> | undefined;
export function initializeSandboxRuntime(
  network: NetworkSettings,
  filterRequest?: FilterRequestCallback,
): Promise<void> {
  if (initialized) return initialized;
  const policy = sandboxNetwork(network, hostAddresses);
  initialized = SandboxManager.initialize(
    {
      network: {
        ...policy.network,
        ...(filterRequest && {
          filterRequest,
          // Every job with Secrets shares these tunnels, and past the default of 256 the next is
          // refused: a judgement, enough for dozens of jobs that each keep dozens open.
          tlsTerminate: { maxTunnels: 4096 },
          // Addresses go on as the job wrote them, as they do for other jobs: a Secret is held to a
          // host, not to a path.
          ambiguousRequestTarget: "asSpelled" as const,
        }),
      },
      filesystem: { denyRead: ["/"], allowRead: [], allowWrite: [], denyWrite: [] },
    },
    policy.askCallback,
  );
  return initialized;
}

/** How to let the Runner start sandboxes on Ubuntu. */
const UBUNTU_SETUP = `https://github.com/elflodge/elflodge/blob/v${runnerPackage.version}/apps/runner/README.md#ubuntu`;

/**
 * Sets up sandbox-runtime and runs a sandboxed command to prove it works. Returns why jobs cannot
 * run in a sandbox here, or `undefined` when the command ran.
 */
function setUpSandboxRuntime(
  daemon: string,
  readable: readonly string[],
  network: NetworkSettings,
): Effect.Effect<
  string | undefined,
  never,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> {
  // sandbox-runtime's Windows backend grants folders for a whole session, not per job.
  if (process.platform === "win32")
    return Effect.succeed("native Windows is not supported yet; run the Runner in WSL");
  if (!SandboxManager.isSupportedPlatform())
    return Effect.succeed(`${process.platform} has no supported sandbox`);
  return Effect.gen(function* () {
    // Initializing checks for the programs the sandbox needs, but not for AppArmor denying
    // bubblewrap its user namespaces, as on Ubuntu 24.04 and later, so a command proves the sandbox
    // starts, with the score every job's daemon starts with.
    yield* Effect.tryPromise({ try: () => initializeSandboxRuntime(network), catch: ensureError });
    const scratch = yield* FileSystem.FileSystem.use((fs) =>
      fs.makeTempDirectoryScoped({ prefix: "elflodge-sandbox-check-" }),
    );
    const wrapped = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          SandboxManager.wrapWithSandbox(
            `test -x "$ELFLODGE_DAEMON"`,
            JOB_SHELL,
            jobPolicy({ workspace: scratch, temp: scratch }, readable),
          ),
        catch: ensureError,
      }),
      () => Effect.sync(() => SandboxManager.cleanupAfterCommand()),
    );
    const [command, ...args] = withJobOomScore(["/bin/sh", "-c", wrapped]);
    const { failure } = yield* runCommand(
      ChildProcess.make(command, args, {
        env: { ...keptEnvironment(), ELFLODGE_DAEMON: daemon },
      }),
    );
    if (failure === undefined) return undefined;
    // Only Ubuntu's kernels have this setting. Its value does not matter: 26.04's profile for
    // bubblewrap stops the sandbox even with the setting off.
    const ubuntu = yield* FileSystem.FileSystem.use((fs) =>
      fs.exists("/proc/sys/kernel/apparmor_restrict_unprivileged_userns"),
    );
    return `a sandboxed command failed: ${failure}${ubuntu ? `. On Ubuntu, the Runner needs an AppArmor profile of its own (${UBUNTU_SETUP})` : ""}`;
  }).pipe(
    Effect.scoped,
    Effect.catch((error) => Effect.succeed(`the sandbox could not be set up: ${error.message}`)),
  );
}

/**
 * Starts a systemd scope with the job's memory limit, as every job's daemon starts, to prove it
 * can. Returns why jobs' memory cannot be capped here, such as no user systemd manager or a limit
 * systemd does not read, or `undefined` when the scope started.
 */
function tryMemoryCap(
  memoryLimit: string,
): Effect.Effect<string | undefined, never, ChildProcessSpawner.ChildProcessSpawner> {
  if (process.platform !== "linux") return Effect.succeed(`${process.platform} has no systemd`);
  const [command, ...args] = cappedScope(`elflodge-check-${randomUUID()}.scope`, memoryLimit, [
    "true",
  ]);
  return runCommand(ChildProcess.make(command, args)).pipe(
    Effect.map(({ failure }) =>
      failure === undefined
        ? undefined
        : `no user systemd manager could start a scope with the job's memory limit of ${memoryLimit}: ${failure}`,
    ),
  );
}

/**
 * Runs `command` until it ends and returns what it printed, or why it failed: here a command
 * failing is an answer, such as no user systemd manager, not an error. A command given an `env`
 * gets only that environment, not the Runner's.
 */
export function runCommand(
  command: ChildProcess.Command,
): Effect.Effect<
  { stdout: string; failure: string | undefined },
  never,
  ChildProcessSpawner.ChildProcessSpawner
> {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(command);
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    // A command that ran says why in its stderr; one that could not start, only in its error.
    const failure = exitCode === 0 ? undefined : stderr.trim() || `exit code ${exitCode}`;
    return { stdout, failure };
  }).pipe(
    Effect.scoped,
    Effect.catch((error) => Effect.succeed({ stdout: "", failure: error.message })),
  );
}

/** Runs `command` in a new systemd scope named `scope` whose processes may use `memoryLimit` in all. */
function cappedScope(scope: string, memoryLimit: string, command: readonly string[]): string[] {
  return [
    "systemd-run",
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    // The job's command is shell text full of `$`, which systemd would otherwise expand.
    "--expand-environment=no",
    `--unit=${scope}`,
    "-p",
    `MemoryMax=${memoryLimit}`,
    "-p",
    "MemorySwapMax=0",
    // Only the process that went over is killed; by default systemd stops the whole scope.
    "-p",
    "OOMPolicy=continue",
    "--",
    ...command,
  ];
}

/** The Runner's variables a job's daemon keeps: `KEPT_VARIABLES` and every `LC_*`. */
function keptEnvironment(): Record.ReadonlyRecord<string, string> {
  return Record.filter(
    process.env,
    (value, name): value is string =>
      value !== undefined && (KEPT_VARIABLES.includes(name) || name.startsWith("LC_")),
  );
}

/**
 * A job's sandbox: reading the system's paths, `readable` and its own folders, writing only its own
 * folders, reaching the network through sandbox-runtime's proxies. sandbox-runtime also denies
 * writes to shell and tool settings, such as `.bashrc` and `.git/hooks`, but finds them only under
 * the Runner's working directory, so in its own folders a job may write those too; the README warns
 * against running git there unsandboxed.
 */
function jobPolicy(dirs: JobDirs, readable: readonly string[]): Partial<SandboxRuntimeConfig> {
  // On Linux the sandbox reaches the proxies through sockets of sandbox-runtime's in `/tmp`, which
  // `denyRead: ["/"]` hides, so every request through them would fail
  // (anthropics/sandbox-runtime#750). They exist once sandbox-runtime is initialized.
  const proxySockets = [
    SandboxManager.getLinuxHttpSocketPath(),
    SandboxManager.getLinuxSocksSocketPath(),
  ].filter((socket) => socket !== undefined);
  return {
    network: THROUGH_PROXIES,
    filesystem: {
      denyRead: ["/"],
      allowRead: [...readable, ...proxySockets, dirs.workspace, dirs.temp].map(asPath),
      allowWrite: [dirs.workspace, dirs.temp].map(asPath),
      denyWrite: [],
    },
  };
}

/**
 * A grant of `dir` itself: sandbox-runtime reads a plain string that holds `*`, `?`, `[` or `]` as
 * a glob too, so a folder such as `runner[1]` would also grant `runner1`.
 */
function asPath(dir: string) {
  return { path: dir, literal: true as const };
}

/**
 * The destinations a job's commands reach without the proxies: its own loopback. sandbox-runtime's
 * `NO_PROXY` also lists private and link-local ranges, which a client would then dial directly,
 * into a sandbox with no route to them, rather than through the proxies, which refuse them with a
 * reason or reach an exception (anthropics/sandbox-runtime#769). Set by the daemon's command, after
 * sandbox-runtime sets its own; without a sandbox no proxy is set, so it changes nothing.
 */
const JOB_NO_PROXY = "localhost,127.0.0.1,::1";

/**
 * The job's processes can read the daemon's environment, so it holds only the kept variables.
 * pi-env's `Connection` takes a command but no environment, so the command clears it: `env -i` sits
 * inside `systemd-run`, which needs the Runner's own variables to reach the user's systemd manager.
 * The temp directory is set inside the sandbox, since sandbox-runtime sets `TMPDIR` there itself;
 * it is also `HOME`, so tools that keep caches and settings in a home folder keep them with the
 * job. pi-env's connection adds `serve --token <hex>` to the command, which the outer shell passes
 * in as `$3`.
 */
const START_DAEMON = `export PI_ENV_TOKEN="$3"; exec /bin/sh -c "$0"`;
const DAEMON_IN_SANDBOX = `token="$PI_ENV_TOKEN"; daemon="$ELFLODGE_DAEMON"; export TMPDIR="$ELFLODGE_TEMP" HOME="$ELFLODGE_TEMP" NO_PROXY=${JOB_NO_PROXY} no_proxy=${JOB_NO_PROXY}; unset PI_ENV_TOKEN ELFLODGE_DAEMON ELFLODGE_TEMP; exec "$daemon" serve --token "$token"`;

/** Wraps a job's daemon in a sandbox of this thread's copy of sandbox-runtime. */
export function wrapDaemon(dirs: JobDirs, readable: readonly string[], signal?: AbortSignal) {
  return SandboxManager.wrapWithSandbox(
    DAEMON_IN_SANDBOX,
    JOB_SHELL,
    jobPolicy(dirs, readable),
    signal,
  );
}

/** Releases one of this thread's wraps. */
export const releaseWrap = () => SandboxManager.cleanupAfterCommand();

/** Stops this thread's copy of sandbox-runtime and its proxies. */
export const resetSandboxRuntime = () => SandboxManager.reset();

/** The sandbox of every job without Secrets, from the copy of sandbox-runtime on this thread. */
const SHARED_SANDBOX: JobSandbox = { wrap: wrapDaemon, release: releaseWrap };

function openJobEnvironment(options: {
  jobId: string;
  daemon: string;
  dirs: JobDirs;
  readable: readonly string[];
  /** Undefined to run without one. */
  sandbox: JobSandbox | undefined;
  variables: Record.ReadonlyRecord<string, string>;
  memoryLimit: string | undefined;
}): JobEnvironment {
  const { daemon, dirs, memoryLimit, sandbox } = options;
  /**
   * Sandboxes wrapped for this job, each to be released once: one per start of its daemon. Counted
   * by hand rather than in an Effect `Scope`, as this runs in pi-env's Promise callbacks: there an
   * `acquireRelease` would leak a wrap that resolves after the abort if made interruptible, or make
   * `close()` wait on a stuck wrap if forked into the scope.
   */
  let wraps = 0;
  /** The systemd scope of the daemon's latest start, if memory is capped. */
  let scope: string | undefined;
  const connection = new Connection({
    // `signal` is aborted when the connection closes, which ends a start still wrapping its sandbox.
    command: async (signal) => {
      await mkdir(dirs.temp, { recursive: true });
      let inner = DAEMON_IN_SANDBOX;
      if (sandbox) {
        inner = await sandbox.wrap(dirs, options.readable, signal);
        // A wrap that ends after the environment closed never starts its daemon, so it is released
        // here.
        if (signal.aborted) {
          sandbox.release();
          signal.throwIfAborted();
        }
        wraps += 1;
      }
      const daemonEnv = Record.collect(
        {
          ...options.variables,
          ...keptEnvironment(),
          ELFLODGE_DAEMON: daemon,
          ELFLODGE_TEMP: dirs.temp,
        },
        (name, value) => `${name}=${value}`,
      );
      const start = withJobOomScore([
        "env",
        "-i",
        ...daemonEnv,
        "/bin/sh",
        "-c",
        START_DAEMON,
        inner,
      ]);
      if (memoryLimit === undefined) return start;
      scope = `elflodge-job-${randomUUID()}.scope`;
      return cappedScope(scope, memoryLimit, start);
    },
  });
  const env = new MemoryReportingEnv({
    connection,
    jobId: options.jobId,
    id: `job:${dirs.workspace}`,
    cwd: dirs.workspace,
    memoryLimit,
    scope: () => scope,
  });
  return {
    env: endingOnAbort<ExecutionEnv>(env),
    async close() {
      // Not awaited: it resolves only once the daemon's process has exited after one `SIGTERM`,
      // which a stopped or stuck process never does, and the job would keep its slot. The wraps are
      // released only then, as releasing the last one lifts deny rules of a sandbox still running.
      void connection.close().then(() => {
        for (; wraps > 0; wraps -= 1) sandbox?.release();
      });
    },
  };
}

/** The operations of an environment and of the handles it opens. */
type Operation =
  | keyof ExecutionEnv
  | keyof TextLineReader
  | keyof BinaryReader
  | keyof DirReader
  | keyof FileWatcher;

/** The operations of an environment that open a handle with operations of its own. */
const OPENERS: ReadonlySet<PropertyKey> = new Set([
  "openTextLineReader",
  "openBinaryReader",
  "openDirReader",
  "watch",
] satisfies Operation[]);

/**
 * The operations that release what an environment or a handle holds. They are started even under an
 * aborted context, as a tool closes its reader once it is cut off, but not waited for then, since
 * the daemon may never answer; they give back nothing.
 */
const RELEASES: ReadonlySet<PropertyKey> = new Set([
  "close",
  "cleanup",
  "stop",
] satisfies Operation[]);

/**
 * What an operation named `name` gives back once aborted, as pi's environments do: a command's
 * failure, nothing from a release, and a file operation's failure from the rest.
 */
function abortedResult(name: PropertyKey) {
  if (name === "exec") return err(new ExecutionError("aborted", "aborted"));
  if (RELEASES.has(name)) return undefined;
  return err(new FileError("aborted", "aborted"));
}

// Pi returns readers with close() and file watchers with stop().
const method = Schema.declare(Predicate.isFunction);
const isOpenedReader = Schema.is(
  Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Struct({ close: method }),
  }),
);
const isOpenedWatcher = Schema.is(
  Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Struct({ stop: method }),
  }),
);

/**
 * `target`, an environment or a handle it opened, whose every operation ends as soon as the context
 * it is given is aborted, rather than when the daemon answers. pi aborts a tool call's context when
 * the call is cut off, by an abort of its conversation or by the journal closing, and waits for the
 * call to end before either is done. pi-env stops waiting for its connection when aborted and gives
 * a sent request a second to have its cancel answered, but it sends most file operations without
 * the signal, so they wait for the daemon's reply. That can take indefinitely, as opening a FIFO
 * waits for a writer, while the daemon's pings keep the connection alive. Job timeouts, pauses,
 * cancellations and Runner shutdown must therefore proceed without a reply, and without the
 * second's wait. Once a call is cut off, pi takes nothing more from
 * it: an abort records the call as aborted, and a close leaves it pending, for recovery to give it
 * an interrupted result. An operation left running carries on until the sandbox closes, which stops
 * the daemon. pi-env has no option for this, so it is done here, around
 * its public `ExecutionEnv`; every operation takes its context last.
 */
function endingOnAbort<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, key) {
      const member: unknown = Reflect.get(object, key);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every operation's last argument is its context
        const context = args.at(-1) as Context;
        if (context.abortSignal?.aborted && !RELEASES.has(key)) return abortedResult(key);
        const operation = Promise.resolve(Reflect.apply(member, object, args));
        // An operation the abort left behind may still fail, with nobody waiting for it.
        operation.catch(() => {});
        const result: unknown = await awaitWithContext(operation, context).catch(
          (error: unknown) => {
            if (!context.abortSignal?.aborted) throw error;
            // A handle opened once its caller was cut off reaches no caller to close it, as pi-env
            // closes one opened after an abort.
            if (OPENERS.has(key)) {
              operation
                .then((opened) => {
                  if (key === "watch") {
                    if (isOpenedWatcher(opened)) return opened.value.stop(BACKGROUND_CONTEXT);
                  } else if (isOpenedReader(opened)) {
                    return opened.value.close(BACKGROUND_CONTEXT);
                  }
                  return undefined;
                })
                .catch(() => {});
            }
            return abortedResult(key);
          },
        );
        const isOpened = key === "watch" ? isOpenedWatcher : isOpenedReader;
        return OPENERS.has(key) && isOpened(result) ? ok(endingOnAbort(result.value)) : result;
      };
    },
  });
}

/**
 * The job's environment, which tells the agent when a command was stopped for want of memory. A
 * command the kernel stops for that ends with signal 9 like any other kill, so the job's scope's
 * counts in its cgroup's `memory.events` tell them apart: `oom_kill` counts the job's processes the
 * kernel killed for memory, and `oom` the times the job reached its own limit, so a kill without
 * the latter was the host running short (or a slice above the job reaching its limit). Each kill the
 * counts show is logged with the job's ID, so operators see a host running short without reading
 * conversations; a kill between commands is logged once the next command reads the counts.
 */
class MemoryReportingEnv extends RemoteExecutionEnv {
  readonly #jobId: string;
  readonly #memoryLimit: string | undefined;
  readonly #scope: () => string | undefined;

  constructor(options: {
    connection: Connection;
    jobId: string;
    id: string;
    cwd: string;
    memoryLimit: string | undefined;
    scope: () => string | undefined;
  }) {
    super({ connection: options.connection, id: options.id, cwd: options.cwd });
    this.#jobId = options.jobId;
    this.#memoryLimit = options.memoryLimit;
    this.#scope = options.scope;
  }

  override async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (this.#memoryLimit === undefined) return super.exec(command, options, context);
    // Starts the daemon, and with it the scope, if this is the job's first request.
    await this.connection.session().catch(() => {});
    const before = await this.#memoryEvents();
    if (before) this.#logKills(before);
    const result = await super.exec(command, options, context);
    const after = await this.#memoryEvents();
    if (after) this.#logKills(after);
    const advice = `Files written to /tmp count against it; write large files to $TMPDIR, which is on disk.`;
    // The counts are the whole job's, and the commands of one round run at once, so the message
    // names the job, not the command: every command that ended while they rose is told.
    if (before && after?.scope === before.scope && after.oomKill > before.oomKill) {
      const overLimit = after.oom > before.oom;
      options?.onOutput?.(
        overLimit
          ? `\nWhile this command ran, a process of this job was stopped because the job's processes went over their ${this.#memoryLimit} of memory; if this command failed, that is likely why. ${advice}\n`
          : `\nWhile this command ran, a process of this job was stopped because the host ran short of memory, not because of the job's own limit of ${this.#memoryLimit}; if this command failed, that is likely why, and running it again may work.\n`,
        context,
        { stream: "stderr" },
      );
    } else if (!result.ok && before !== undefined && after === undefined) {
      // The scope ends with the daemon, so a daemon lost to the limit leaves no count to read.
      options?.onOutput?.(
        `\nThe job's sandbox stopped, possibly because its processes used more than the job's ${this.#memoryLimit} of memory, and starts again with the next command; processes left running are gone. ${advice}\n`,
        context,
        { stream: "stderr" },
      );
    }
    return result;
  }

  /**
   * The counts of the daemon's latest scope last read, by any command: commands running at once
   * read them in turn, and each kill is logged by the first read that shows it. A new scope's
   * counts start at zero.
   */
  #seen: MemoryEvents | undefined;

  /** Logs the kills `events` shows since the counts last read. */
  #logKills(events: MemoryEvents): void {
    // A read of a scope the daemon has since left is stale.
    if (events.scope !== this.#scope()) return;
    const seen =
      this.#seen?.scope === events.scope ? this.#seen : { scope: events.scope, oom: 0, oomKill: 0 };
    // The counts only rise, so lower ones are from a read that finished after a later one.
    if (events.oomKill < seen.oomKill || events.oom < seen.oom) return;
    this.#seen = events;
    const kills = events.oomKill - seen.oomKill;
    if (kills === 0) return;
    const message =
      events.oom > seen.oom
        ? `The kernel killed ${kills} process(es) of a job that went over its ${this.#memoryLimit} of memory`
        : `The kernel killed ${kills} process(es) of a job because the host ran short of memory`;
    Effect.runSync(Effect.logWarning(message).pipe(Effect.annotateLogs({ jobId: this.#jobId })));
  }

  /**
   * The memory events of the daemon's latest scope, read from its cgroup: systemd's own `OOMKills`
   * property needs systemd 259, and it has no count of the times the job reached its limit.
   */
  async #memoryEvents(): Promise<MemoryEvents | undefined> {
    const scope = this.#scope();
    if (scope === undefined) return undefined;
    const cgroup = await this.#cgroupOf(scope);
    if (cgroup === undefined) return undefined;
    try {
      const read = await readFile(path.join("/sys/fs/cgroup", cgroup, "memory.events"), "utf8");
      // cgroup v2's flat-keyed format: a key and its value per line. A key the kernel has not
      // written yet counts as 0.
      const counts: Record<string, string> = Object.fromEntries(
        read
          .trim()
          .split("\n")
          .map((line) => line.split(" ")),
      );
      return {
        scope,
        oom: Number(counts.oom ?? 0),
        oomKill: Number(counts.oom_kill ?? 0),
      };
    } catch {
      // The scope has ended, and with it its cgroup.
      return undefined;
    }
  }

  /** The cgroup of the daemon's latest scope, asked of systemd once per scope. */
  #cgroup: { scope: string; path: string } | undefined;
  async #cgroupOf(scope: string): Promise<string | undefined> {
    if (this.#cgroup?.scope === scope) return this.#cgroup.path;
    const shown = await Effect.runPromise(
      runCommand(
        ChildProcess.make("systemctl", [
          "--user",
          "show",
          "--property=ControlGroup",
          "--value",
          scope,
        ]),
      ).pipe(Effect.provide(NodeServices)),
    );
    const cgroup = shown.stdout.trim();
    if (shown.failure !== undefined || !cgroup) return undefined;
    this.#cgroup = { scope, path: cgroup };
    return cgroup;
  }
}

/** A job's scope's counts in its cgroup's `memory.events`. */
interface MemoryEvents {
  scope: string;
  oom: number;
  oomKill: number;
}
