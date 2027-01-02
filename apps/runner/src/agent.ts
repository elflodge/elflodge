import { mkdir } from "node:fs/promises";
import path from "node:path";

import { awaitWithContext, BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type AssistantMessage, type Models } from "@earendil-works/pi-ai";
import {
  type AfterToolsDecision,
  configure,
  createRegistry,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  CompactionTask,
  GenerationTask,
  Harness,
  hook,
  hookTask,
  ROOT_CONVERSATION_ID,
  type SettledSubmissionRecord,
  type Submission,
  type UsageState,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { ExtensionHost } from "@elflodge/pi-durable-extension-adapter";
import type { ContractRouterClient } from "@orpc/contract";
import {
  type Artifact,
  type AvailableModels,
  type Failure,
  type Intent,
  type JobContent,
  jsonTextSchema,
  type ModelSettings,
  type Run,
  type runnerHttpContract,
} from "contract";
import {
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  type FileSystem,
  Latch,
  Number,
  type PlatformError,
  Record,
  Scope,
} from "effect";
import { ChildProcess } from "effect/process";
import ensureError from "ensure-error";
import { compileSchema } from "json-schema-library";
import * as z from "zod/mini";

import { ARTIFACT_LIMITS, ARTIFACTS_FOLDER, uploadArtifacts } from "./artifacts.ts";
import { describeFailures, webAccessGuard } from "./extensions.ts";
import {
  appendUnderRequest,
  closingRequest,
  failureMessage,
  JobCancelled,
  JobFailed,
  JobPaused,
  JobRecovered,
  JobResumed,
  JobStarted,
  JobSucceeded,
  openingRequest,
  holdsRecord,
  RUNNER_VERSION,
  submitClosing,
} from "./journal.ts";
import { type JobEnvironments, NodeServices, runCommand } from "./sandbox.ts";
import type { JobSecrets, RunSecrets } from "./secrets.ts";
import { type WebSearchCapability, withheldTools } from "./web-search.ts";

// Runs a job's agent with pi-durable: one Harness and SQLite journal per job, so purging a job
// deletes its file (pi-durable cannot delete a conversation) and the journal holds exactly the
// job's entries in order. The agent has pi-durable's coding tools on the job's Workspace, in
// the job's sandbox (ADR 0027), and `submit_output`, which checks the output against the Output
// contract, as the hub checks the contract itself (ADR 0025), and ends the run once an output is
// accepted (ADR 0009).

/** The Runner's HTTP calls to the hub; each client's link sends the key its calls need. */
export type HubHttpClient = ContractRouterClient<typeof runnerHttpContract>;

/** How the Runner runs every job's agent: where jobs keep their files, in which sandbox, and on which models. */
export interface AgentSettings {
  /** The directory holding one directory per job: its journal, its Workspace and its temp directory. */
  jobsDir: string;
  /** The Runner's file system, where it looks for jobs' journals. */
  fileSystem: FileSystem.FileSystem;
  /** The Runner's HTTP calls, made with its own key, which jobs' files are downloaded and uploaded with. */
  hubHttp: HubHttpClient;
  environments: JobEnvironments;
  /** The Secrets the Runner's jobs use. */
  secrets: JobSecrets;
  /** Makes the models a job's journal is opened with, kept until the scope closes (`RunnerOptions`). */
  jobModels: Effect.Effect<Models, never, Scope.Scope>;
  /** The models the Runner offers now, which a job's must be among to run (ADR 0013). */
  availableModels: Effect.Effect<AvailableModels>;
  /** The Pi extensions every job's agent runs with, if the Runner loads any. */
  extensionHost?: ExtensionHost;
  /** What web search through those extensions comes to, which some jobs' agents are not given. */
  webSearch?: WebSearchCapability;
}

/**
 * What a resumed job whose work pi had settled is told, as the user's message, so that it carries on;
 * the transcript before it is unchanged.
 */
const CONTINUATION_NOTE = "Carry on with the job from where you stopped.";

/**
 * What a job that gives no input, only its own files, is told as its first message in place
 * of an input: the model's API needs one. A fixed text, so that it is the same each time the run
 * opens and nothing about the job moves into the instructions every job of the Batch shares. It
 * names no files: the Runner receives the Batch's and the job's in one list, so a list could not
 * say which are the job's, and the agent finds them all in `inputs`. "Using" rather than "on" each
 * file, as some may be the Batch's, for reference.
 */
const FILES_ONLY_NOTE = "Follow your instructions, using your files in the `inputs` folder.";

/**
 * The output `submit_output` accepted first, committed in its own transaction before the call's
 * result, so a restart keeps it even when the call itself was cut off; absent until one is accepted,
 * since `null` is itself an output. With it, the artifacts uploaded for it.
 */
const AcceptedOutput = defineDoc<{ output?: JsonValue; artifacts?: Artifact[] }>({
  kind: "elflodge.output",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  // Written once, so there is no replay of changes to bound.
  checkpointWhen: () => false,
});

/**
 * Where a job's files are on the Runner: its journal, its Workspace with the Input files, its temp
 * directory, and the Input files while they download. Absolute, since the agent sees them at these
 * paths.
 */
export function jobPaths(jobsDir: string, jobId: string) {
  const dir = path.resolve(jobsDir, jobId);
  return {
    dir,
    journal: path.join(dir, "journal.sqlite"),
    workspace: path.join(dir, "workspace"),
    temp: path.join(dir, "tmp"),
    downloads: path.join(dir, "downloads"),
  };
}

/**
 * Deletes everything of the job `jobId` on this Runner: its journal, its Workspace, its temp
 * directory and any download. Nothing there and nothing to delete are the same.
 *
 * A command may leave folders nobody can write to, as Go does its module cache, and neither Node nor
 * `rm` removes what is in them. So when the removal fails, `chmod` first makes them the Runner's to
 * write; it follows no links out of the directory.
 */
export function deleteJobFiles(
  settings: AgentSettings,
  jobId: string,
): Effect.Effect<void, PlatformError.PlatformError> {
  const { dir } = jobPaths(settings.jobsDir, jobId);
  const remove = settings.fileSystem.remove(dir, { recursive: true, force: true });
  return remove.pipe(
    Effect.catch(() =>
      runCommand(ChildProcess.make("chmod", ["-R", "u+rwX", dir])).pipe(
        Effect.provide(NodeServices),
        Effect.andThen(remove),
      ),
    ),
  );
}

/**
 * A job's journal on this Runner that the job must not carry on from: missing, or without the last
 * record the hub holds, as after the job's files were lost or restored from an older backup. Its
 * entries since that record, completed tool calls among them, would run again. `message` says what
 * the Runner found.
 */
export class JournalLost extends Data.TaggedError("JournalLost")<{ message: string }> {}

/**
 * Whether the job has a journal on this Runner, as a job that started here has, failing with
 * `JournalLost` when the job must not carry on from it: there is none though the hub's `position` in
 * it is above 0, or it does not hold the record at that position, the last the hub stored. IDs have
 * gaps and are shared across pi's records, so a large enough last ID proves nothing. Fails too when
 * the journal cannot be looked up, as on a permission error.
 *
 * Checked before anything opens the journal to write: opening its Harness recovers, which writes,
 * and an entry written then could take the ID of one the hub holds. So the check opens the Harness
 * read-only, which recovers nothing, and closes it. The SQLite file itself opens to write, as pi's
 * storage cannot open read-only: it applies pi's schema migrations, which keep every record and its
 * ID, checkpoints its write-ahead log on closing, and creates an empty journal if it vanished after
 * the lookup, which then fails the check, as it does again at every later check.
 */
export function openAndCheckJournal(
  settings: AgentSettings,
  jobId: string,
  position: number,
): Effect.Effect<boolean, PlatformError.PlatformError | JournalLost> {
  const context = BACKGROUND_CONTEXT;
  const paths = jobPaths(settings.jobsDir, jobId);
  return Effect.gen(function* () {
    // Opening a journal that does not exist would create one.
    if (!(yield* settings.fileSystem.exists(paths.journal))) {
      if (position === 0) return false;
      return yield* new JournalLost({
        message: `The Runner has no journal; the hub holds events up to ID ${position}.`,
      });
    }
    // The hub holds none of the job's records, so any journal holds them all.
    if (position === 0) return true;
    const found = yield* Effect.gen(function* () {
      // A read-only Harness runs no model, but takes models all the same.
      const models = yield* settings.jobModels;
      const journal = yield* Effect.acquireRelease(
        Effect.promise(async () =>
          Harness.open(
            await openNodeSqliteStorage(paths.journal),
            { models, registry: createRegistry(), readOnly: true },
            context,
          ),
        ),
        (opened) => Effect.promise(() => opened.close(context)),
      );
      return yield* Effect.promise(() => holdsRecord(journal, position));
    }).pipe(Effect.scoped);
    if (found.held) return true;
    // In the words callers read: the journal's records are the job's events, known by their IDs.
    return yield* new JournalLost({
      message:
        found.last === 0
          ? `The Runner's journal holds no events; the hub holds events up to ID ${position}.`
          : `The Runner's journal lacks the last event the hub holds, ID ${position}; its last is ID ${found.last}.`,
    });
  });
}

/**
 * What the agent is told about the job, beside its input: the Runner's own text, the same for every
 * job, then the instructions of the job's Batch's agent, if any, which every job of the Batch shares.
 * Nothing that names the job, such as its Workspace's path, comes before its input, so every job of a
 * Batch is told the same instructions, which a model provider can cache with the tools before them. On
 * Linux the sandbox's `/tmp` is the job's own but held in memory, which counts against the job's memory
 * limit. The note on the network, from the Runner's settings, is the same for all of a Runner's jobs too.
 */
function instructions(
  job: JobContent,
  networkNote: string | undefined,
  secretsNote: string | undefined,
) {
  const notes = [networkNote, secretsNote].filter((note) => note !== undefined);
  const runner = runnerInstructions(notes.length === 0 ? undefined : notes.join(" "));
  return job.instructions === null ? runner : `${runner}\n\n${job.instructions}`;
}

/**
 * macOS's bare `mktemp` prefers the Darwin user temp directory, which a job cannot write, so the
 * agent there is told to give it a template. One Runner tells all its jobs the same, so this costs
 * no caching.
 */
const MKTEMP_ON_MACOS =
  process.platform === "darwin"
    ? ', and give `mktemp` a template in it, such as `mktemp "$TMPDIR/tmp.XXXXXX"`'
    : "";

/**
 * What the Runner tells every job's agent about running unattended. The Workspace is the current
 * directory, where commands run and relative paths resolve, rather than its path, which names the job.
 */
const runnerInstructions = (networkNote: string | undefined) =>
  `You are running a job unattended; nobody will answer questions. Your Workspace, where your files are and your commands run, is the current directory; the job's Input files, if any, are in its \`inputs\` folder. For temporary files, use the directory in $TMPDIR, not /tmp${MKTEMP_ON_MACOS}. To read a PDF, \`pdftotext\` extracts its text and \`pdftoppm\` renders its pages as images.${networkNote === undefined ? "" : ` ${networkNote}`}
To give the caller files along with the output, such as a report or an image, put them in a folder \`${ARTIFACTS_FOLDER}\` in the Workspace before you submit: ${ARTIFACT_LIMITS}. Files elsewhere are not delivered.
When the work is complete, call submit_output once with the complete output: as \`value\`, or, for a large output or one a script produced, as the \`path\` of a JSON file in the Workspace. The output is checked against the job's Output contract; if it is rejected, correct it and submit again. A reply in prose does not complete the job.`;

// Pi applies an afterTools decision through a child task after all calls in the round settle.
const finishOutput = defineTask<null, { phase: "finish" }, AfterToolsDecision>({
  name: "elflodge.finish-output",
  version: 1,
  initial: () => ({ phase: "finish" }),
  phases: {
    finish: (_task, runtime, context) =>
      runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: { terminate: true } },
        }),
        context,
      ),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

function submitOutputTool(hubHttp: HubHttpClient, jobId: string, schema: Record<string, unknown>) {
  const contract = compileSchema(schema);
  return defineTool({
    name: "submit_output",
    description: `Submit the job's output, which ends the job. Give exactly one of \`value\`, the output itself, or \`path\`, a JSON file in the Workspace holding it. The output must match this JSON Schema:\n${JSON.stringify(schema)}`,
    parameters: obj(
      {
        value: opt(unknown({ description: "The output" })),
        path: opt(str({ description: "A JSON file in the Workspace holding the output" })),
      },
      { open: true },
    ),
    execute: async ({ value: submittedValue, path: outputPath }, api, context) => {
      // Presence, not truthiness: `false`, `0` and `null` are outputs.
      const hasValue = submittedValue !== undefined;
      const hasPath = outputPath !== undefined;
      if (hasValue === hasPath) throw new Error("Give exactly one of `value` and `path`");
      const { env } = api;
      if (!env) throw new Error("The Workspace is not available");
      let input: unknown = submittedValue;
      if (hasPath) {
        const text = await env.readTextFile(outputPath, context);
        if (!text.ok) throw new Error(`Cannot read ${outputPath}: ${text.error.message}`);
        try {
          input = JSON.parse(text.value);
        } catch (error) {
          throw new Error(`${outputPath} is not JSON: ${ensureError(error).message}`, {
            cause: error,
          });
        }
      }
      const storable = z.safeParse(jsonTextSchema, input);
      if (!storable.success) {
        throw new Error(`The output cannot be stored:\n${z.prettifyError(storable.error)}`);
      }
      const value = storable.data;
      const { valid, errors } = contract.validate(value);
      if (!valid) {
        const problems = errors.map((error) => `- ${error.message}`).join("\n");
        throw new Error(`The output does not match the Output contract:\n${problems}`);
      }
      const artifacts = await uploadArtifacts(hubHttp, jobId, env, context);
      // The first accepted output is the job's, as when the model submits twice in one round.
      const first = await api.commit(async (tx) => {
        const accepted = await tx.doc(AcceptedOutput, api.conversationId);
        if (accepted.output !== undefined) return false;
        accepted.output = value;
        accepted.artifacts = artifacts;
        return true;
      }, context);
      const text = first
        ? `Output accepted${artifacts.length === 0 ? "" : `, with the files in \`${ARTIFACTS_FOLDER}\``}.`
        : "An output was already accepted; this one is ignored.";
      return { output: [{ type: "text", text }], control: { terminate: true } };
    },
  });
}

/**
 * Opens `job`'s journal and sandbox in `<jobsDir>/<jobId>`, and gives the journal to
 * `journalOpened` before anything is written to it. The journal stays open until the caller's scope
 * closes, and the sandbox until its agent stops. Records in the journal that the job started,
 * the first time, or that it was recovered: a journal that already holds the job, unless
 * `openedBefore` says this process opened it, is one the Runner left before it restarted, since the
 * hub places a started job on no other Runner, and not here again while it runs. A job whose
 * run has ended is not recovered.
 *
 * Gives back an Effect that runs the job's agent until it submits an accepted output or ends
 * without one, and records the job's end in the journal. Interrupting it, as a Runner that stops, a
 * run the hub drops, a pause and a cancel do, aborts none of the job's work: the caller's
 * scope then closes the journal and then the sandbox, which cuts the work off and leaves it pending
 * in the journal, so the job carries on from it when it is opened again, unless recording a pause or
 * cancel settles it (`recordStop`).
 */
export function openJob(
  jobId: string,
  job: JobContent,
  options: AgentSettings &
    Pick<Run, "runTimeoutSeconds" | "modelBudgetUsd"> & {
      runId: string;
      /** The run's Secrets, if it has any. */
      runSecrets: RunSecrets | undefined;
      /** Why the job cannot have its Secrets, if so, which fails it. */
      secretsRefused: string | undefined;
      openedBefore: boolean;
      journalOpened: (journal: Harness) => void;
      modelResponded: (message: AssistantMessage) => void;
    },
): Effect.Effect<Effect.Effect<void>, never, Scope.Scope> {
  const context = BACKGROUND_CONTEXT;
  const paths = jobPaths(options.jobsDir, jobId);
  return Effect.gen(function* () {
    let journal: Harness | undefined;
    // Opened once the job's model cost has reached its budget, which `runAgent` stops it for.
    // The cost is pi's floating-point sum, so a cost exactly at the budget can fall either way.
    const overBudget = Latch.makeUnsafe(false);
    // Each of the job's model calls is admitted only while its cost is below the budget, once the
    // last call's usage is recorded: a call admitted below it runs to its end and can take the cost
    // past it, as providers' budget limits allow, and none follows.
    const budgetSpent = async () =>
      journal !== undefined && spent(await journal.usage(context)) >= options.modelBudgetUsd;
    const registry = createRegistry();
    const runnerExtension = defineExtension({
      name: "elflodge",
      tools: [submitOutputTool(options.hubHttp, jobId, job.outputContract.schema)],
      tasks: [finishOutput],
      hooks: [
        hook(GenerationTask, {
          // Each response, failed attempts included, tells the Runner's prompt-cache warm-up
          // whether the prefix this job's requests share with other jobs' is cached.
          afterResponse: (message) => options.modelResponded(message),
          // Pi stops on tool controls only when every call in the round asks to stop. A sibling
          // tool may continue, or a restart can lose submit_output's control after the output is
          // saved. Using the accepted output for every round covers both cases.
          afterTools: async (_assistant, _results, api) => {
            const accepted = await api.snapshot(AcceptedOutput, api.conversationId, context);
            return accepted?.output !== undefined
              ? { tasks: [hookTask(finishOutput, null)] }
              : undefined;
          },
          // A request past the budget waits, so it is never made, until the job's work is aborted.
          beforeRequest: async (_request, _api, requestContext) => {
            if (!(await budgetSpent())) return;
            overBudget.openUnsafe();
            await awaitWithContext(new Promise<never>(() => {}), requestContext);
          },
        }),
        webAccessGuard,
        // Compaction summarizes with model calls of its own, outside generation's requests, so one
        // past the budget is declined. A blocking summary already admitted runs to its end, as a
        // request does; a background one is cut off when the job stops, and its usage is lost, as
        // pi records a summary's usage only once it completes, where a cut-off request keeps its
        // last saved partial's.
        hook(CompactionTask, {
          beforeCompact: async () => {
            if (!(await budgetSpent())) return undefined;
            overBudget.openUnsafe();
            return { kind: "decline" };
          },
        }),
      ],
    });
    registry.install(CodingTools);
    registry.install(runnerExtension);
    // A job's first run downloaded its Input files into the Workspace before this; a later one
    // keeps the agent's edits to them.
    yield* Effect.promise(() => mkdir(paths.workspace, { recursive: true }));
    // Made before the rest of the job, so they go after its journal and its extensions have closed.
    const models = yield* options.jobModels;
    // The sandbox has a scope of its own, which `runAgent` closes once the agent has stopped, while
    // the journal stays open for reporting. A Runner that stops closes the journal first and the
    // sandbox after it, so no tool call is left on a stopped daemon.
    const sandbox = yield* Scope.fork(yield* Effect.scope);
    const { env } = yield* Effect.acquireRelease(
      Effect.sync(() => options.environments.open(jobId, paths, options.runSecrets)),
      (opened) => Effect.promise(() => opened.close()),
    ).pipe(Scope.provide(sandbox));
    // The scope of the job's Pi extensions, attached once its conversation is open. Forked before
    // the journal opens, so on an interrupt they close after it, and nothing their
    // `session_shutdown` handlers do, such as a message that would start the agent again, reaches
    // the journal of a job that is to carry on.
    const extensionsScope = yield* Scope.fork(yield* Effect.scope);
    // Completed once the job's extensions are gone for good, as when their worker exits and they
    // cannot be reopened: the job's agent would carry on without tools it was meant to have, and
    // pi-web-access's gate, for one, blocks every tool once its own state is gone.
    const extensionsLost = Deferred.makeUnsafe<Error>();
    const harness = yield* Effect.acquireRelease(
      Effect.promise(async () =>
        Harness.open(
          await openNodeSqliteStorage(paths.journal),
          {
            models,
            registry,
            env: () => env,
            // Partial answers and command output are saved once a second rather than every 100 ms: the
            // saves run on the thread all jobs share (with 100 jobs streaming answers for about 10.6 s,
            // they took 3.3 s of CPU at 100 ms, 1.5 s at one second), and only a restart reads them,
            // losing at most a second of the output of a command it cut off.
            settings: {
              progress: { partialIntervalMs: 1_000, outputIntervalMs: 1_000 },
              // What a job's agent runs with, beside its own Pi extensions, which the conversation
              // selects as they are attached: pi-durable would otherwise select every extension in
              // the registry, and the extension adapter requires a default selection.
              extensions: [CodingTools, runnerExtension],
            },
          },
          context,
        ),
      ),
      (opened) => Effect.promise(() => opened.close(context)),
    );
    journal = harness;
    options.journalOpened(harness);
    const opening = () => ({
      timestamp: Date.now(),
      runId: options.runId,
      runnerVersion: RUNNER_VERSION,
    });
    let created = false;
    const jobInstructions = instructions(
      job,
      options.environments.networkNote,
      options.runSecrets?.note,
    );
    const root = yield* Effect.promise(() =>
      harness.root(context, {
        agent: {
          model: { provider: job.model.provider, modelId: job.model.modelId },
          thinkingLevel: job.model.thinkingLevel,
          instructions: jobInstructions,
          cwd: paths.workspace,
        },
        // The commit that creates the job's conversation, so the start is recorded exactly once.
        init: async (tx, conversationId) => {
          created = true;
          await appendUnderRequest(tx, conversationId, openingRequest(options.runId), () =>
            tx.appendEntry(JobStarted, conversationId, { data: opening() }),
          );
        },
      }),
    );
    // A journal that already holds the job is opened by the same run, which the Runner's restart
    // left, or by a new run that resumes the job. A run that has closed is not recovered,
    // nor run again, also when its pause or cancel was recorded before it opened: the stop settled
    // its work, and only a new run carries the job on. Whether it is a resume, and whether it has
    // closed.
    const closed =
      !created &&
      (yield* Effect.promise(() =>
        root.commit(async (tx) => {
          // Reads first: pi forbids reading the tables after a commit's first write.
          const opened = await tx.submissionByRequest(root.id, openingRequest(options.runId));
          if (await tx.submissionByRequest(root.id, closingRequest(options.runId))) {
            return true;
          }
          // `root()` sets the agent only as it creates the conversation. The instructions say
          // what this Runner's settings give the job, such as its network, which may have changed
          // since the job last ran; the rest of the agent stays as the job had it.
          await configure(tx, root.id, { instructions: jobInstructions });
          if (!opened) {
            await appendUnderRequest(tx, root.id, openingRequest(options.runId), () =>
              tx.appendEntry(JobResumed, root.id, { data: opening() }),
            );
          } else if (!options.openedBefore) {
            await tx.appendEntry(JobRecovered, root.id, { data: opening() });
          }
          return false;
        }, context),
      ));
    // Why the job fails before its agent starts. It cannot have its Secrets, or the Runner does not
    // offer its model, though
    // it did when the hub sent the job or the job started: Pi could still find a key for it in the
    // environment, which the operator did not offer. Or an extension failed as it loaded, or called
    // what the adapter refuses, such as registering the Runner's own provider while its model URL is
    // replaced: its agent would run without what the operator gave it, as a Runner that cannot
    // prepare one refuses to start.
    let cannotRun: Failure | undefined =
      options.secretsRefused === undefined
        ? modelNotOffered(job.model, yield* options.availableModels)
        : { reason: "runFaulted", message: failureMessage(options.secretsRefused) };
    const host = options.extensionHost;
    if (host && !closed && !cannotRun) {
      // Acquired uninterruptibly, so extensions attached as the job is paused still close. Opening
      // them can fail outright, as when their worker cannot start them in time; that fails the job
      // the same way.
      const loadFailure = yield* Effect.acquireRelease(
        Effect.tryPromise(() =>
          host.attach(
            {
              harness,
              conversation: root,
              registry,
              models,
              env,
              cwd: paths.workspace,
              onLost: (error) => Deferred.doneUnsafe(extensionsLost, Effect.succeed(error)),
            },
            context,
          ),
        ),
        (opened) => Effect.promise(() => opened.close()),
      ).pipe(
        Scope.provide(extensionsScope),
        Effect.map(({ errors }) =>
          errors.length > 0
            ? `These extensions failed as they loaded: ${describeFailures(errors)}`
            : undefined,
        ),
        Effect.catch((error) =>
          Effect.succeed(`The extensions could not be opened: ${ensureError(error.cause).message}`),
        ),
      );
      if (loadFailure !== undefined)
        cannotRun = { reason: "runFaulted", message: failureMessage(loadFailure) };
      // Set on every open, as the Runner's settings may have changed since the last. In `tools`,
      // which no extension's own choice of active tools widens.
      const withheld = withheldTools(options.webSearch, job.model.provider);
      yield* Effect.promise(async () => {
        const { extensions } = await root.agent(context);
        const remove = extensions
          .flatMap(({ tools = [] }) => tools)
          .filter(({ name }) => withheld.includes(name));
        await root.configure({ tools: remove.length > 0 ? { remove } : null }, context);
      });
    }
    // pi's plain abort leaves background work, such as a compaction, running, so this abort includes
    // it and waits until all of it has stopped: nothing then adds to the journal after the job's end
    // or runs on in its sandbox.
    const stopWork = Effect.promise(() => root.abort(context, { background: true }));
    /**
     * The input this run answers, the same each time the run opens, as when a restarted Runner
     * opens the journal again: the continuation note it submitted, if any; else an input still
     * waiting for its answer, which it carries on, as one a failed run left; else the job's own
     * input, or `FILES_ONLY_NOTE` for a job that gives none, which it submits if the journal has
     * none and which is its own when it entered the conversation after the run's opening; else, on
     * a resume, a short note asking the agent to carry on, as a pi user types the next message
     * after Esc, since the job's pause or cancel or pi's failure settled its work. Each is
     * submitted once under its request ID. Work a Runner's restart left pending carries on from the
     * input it was answering: the cut-off model call counts as a failed attempt and is retried after
     * pi's backoff, and a cut-off tool call gets an `interrupted` result.
     */
    const submitInput = async (): Promise<Submission> => {
      const jobInputRequest = `job:${jobId}`;
      const noteRequest = `job:${jobId}:resume:${options.runId}`;
      const submit = (content: string, requestId: string) =>
        root.submit({ type: "input", content, requestId }, context);
      const { note, jobInput, opened } = await root.commit(
        async (tx) => ({
          note: await tx.submissionByRequest(root.id, noteRequest),
          jobInput: await tx.submissionByRequest(root.id, jobInputRequest),
          opened: await tx.submissionByRequest(root.id, openingRequest(options.runId)),
        }),
        context,
      );
      if (note) return submit(CONTINUATION_NOTE, noteRequest);
      const { submissions } = await harness.inspect(context);
      const waiting = submissions.find(
        (submission) => submission.type === "input" && submission.conversationId === root.id,
      );
      const carried = waiting && (await harness.submission(waiting.id, context));
      if (carried) return carried;
      const jobInputIsOwn =
        !jobInput ||
        (jobInput.entry !== undefined &&
          opened?.entry !== undefined &&
          jobInput.entry > opened.entry);
      return jobInputIsOwn
        ? submit(job.input ?? FILES_ONLY_NOTE, jobInputRequest)
        : submit(CONTINUATION_NOTE, noteRequest);
    };
    const runAgent = Effect.gen(function* () {
      if (closed) return;
      const answered = Effect.promise(async () => {
        const submission = await submitInput();
        return submission.wait(context);
      });
      // Once the job has finished, pi has failed or a limit is reached, all of its work stops. An
      // interrupt leaves the work pending instead. A limit stops the job as its own end does,
      // not as a pause does: the work it cut off is aborted and settled, and the job fails naming
      // the limit, unless the agent's output was accepted meanwhile. The timeout counts from here,
      // so time spent waiting for a slot or while the Runner was down counts nothing. Each gives
      // why the job failed, should its agent have no accepted output. A job whose model is not
      // offered or whose extensions did not load runs nothing: work a restart left pending is
      // stopped as at the job's end.
      const failure: Failure = cannotRun
        ? yield* stopWork.pipe(Effect.as(cannotRun))
        : yield* Effect.raceAllFirst([
            answered.pipe(Effect.map(failureOf)),
            Effect.sleep(Duration.seconds(options.runTimeoutSeconds)).pipe(
              Effect.as({ reason: "runTimedOut" } as const),
            ),
            overBudget.await.pipe(Effect.as({ reason: "modelBudgetExceeded" } as const)),
            Deferred.await(extensionsLost).pipe(
              Effect.map((error): Failure => ({
                reason: "runFaulted",
                message: failureMessage(`The job's extensions stopped: ${error.message}`),
              })),
            ),
          ]).pipe(
            Effect.onExitIf(
              (exit) => !Exit.hasInterrupts(exit),
              () => stopWork,
            ),
          );
      // The extensions' session ends with the job's work. What their `session_shutdown` handlers
      // start, such as a message to the agent, is stopped too, so the job's end is its last entry.
      if (host) {
        yield* Scope.close(extensionsScope, Exit.void);
        yield* stopWork;
      }
      const accepted = yield* Effect.promise(() =>
        harness.snapshot(AcceptedOutput, root.id, context),
      );
      // An agent that stopped without an accepted output fails the job at once; reminding it
      // first is planned.
      // JSON holds no `undefined`, so an output that is absent was never accepted.
      const { output, artifacts = [] } = accepted ?? {};
      const timestamp = Date.now();
      yield* Effect.promise(() =>
        output === undefined
          ? submitClosing(root, options.runId, JobFailed, { timestamp, ...failure })
          : submitClosing(root, options.runId, JobSucceeded, { timestamp, output, artifacts }),
      );
    }).pipe(
      // Unless interrupted, the sandbox goes once the agent stops, and with it every process the
      // job left running. An interrupt leaves it to the caller's scope, which closes it after the
      // journal.
      Effect.onExitIf(
        (exit) => !Exit.hasInterrupts(exit),
        (exit) => Scope.close(sandbox, exit),
      ),
    );
    return runAgent;
  });
}

/**
 * Why a job whose agent stopped without an accepted output failed, from how pi settled the input
 * its run answered: `noOutput` when the agent answered it; `modelFailed` for pi's `model_error`,
 * which a compaction the model call needed also gives, with the provider's text; and `runFaulted`
 * for any other reason, with pi's reason and text.
 */
function failureOf(settled: SettledSubmissionRecord): Failure {
  if (settled.status === "done") return { reason: "noOutput" };
  const { reason, detail } = settled;
  const text =
    detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail);
  if (reason === "model_error") {
    return {
      reason: "modelFailed",
      ...(text === undefined ? {} : { message: failureMessage(text) }),
    };
  }
  return {
    reason: "runFaulted",
    message: failureMessage(text === undefined ? reason : `${reason}: ${text}`),
  };
}

/** Why a job on `model` cannot run here, if the Runner does not offer it at its level now. */
function modelNotOffered(
  { provider, modelId, thinkingLevel }: ModelSettings,
  availableModels: AvailableModels,
): Failure | undefined {
  const levels = availableModels[provider]?.[modelId];
  if (levels?.includes(thinkingLevel)) return undefined;
  const model = `the model ${JSON.stringify(modelId)} of the provider ${JSON.stringify(provider)}`;
  return {
    reason: "modelFailed",
    message: failureMessage(
      `The Runner does not offer ${model}${levels ? ` at the thinking level "${thinkingLevel}"` : ""}.`,
    ),
  };
}

/** A job's cost so far, in US dollars: every model's and every tool's, as the hub adds them up. */
function spent(usage: UsageState): number {
  return Number.sumAll(
    [...Record.values(usage.models), ...Record.values(usage.tools)].map((each) => each.cost.total),
  );
}

/** A stop the hub asks a Runner to record: a pause or a cancel. */
export type Stop = Extract<Intent, "pause" | "cancel">;

/**
 * Records the pause or cancel `intent` of the job `jobId`'s run `runId`, once its
 * agent has been interrupted. A pause or cancel is a decision about the job, so it settles the work
 * the interrupt left pending, as pi's Esc does (ADR 0028): opens the job's journal, where pi runs
 * nothing until asked to, aborts that work, which pi settles without running it, writing the
 * cut-off answer and tool calls into the conversation with their usage, and writes the run's
 * closing, the job's pause or its cancel, so that it is the journal's last entry. A job whose
 * accepted output the interrupted agent had not yet recorded as its end succeeded, since completion
 * ends a run (ADR 0009); a run that has already closed keeps its closing. Gives back the
 * journal, open until the caller's scope closes, or nothing when the job has no journal on this
 * Runner and the hub's position in it is 0: a job its Runner never started has nothing to record.
 * A journal lost (`openAndCheckJournal`) records nothing.
 */
export function recordStop(
  jobId: string,
  runId: string,
  intent: Stop,
  position: number,
  settings: AgentSettings,
): Effect.Effect<Harness | undefined, PlatformError.PlatformError | JournalLost, Scope.Scope> {
  const context = BACKGROUND_CONTEXT;
  const paths = jobPaths(settings.jobsDir, jobId);
  return Effect.gen(function* () {
    if (!(yield* openAndCheckJournal(settings, jobId, position))) return undefined;
    // A stop settles Pi's tasks and any pending output-completion task without opening a sandbox.
    const registry = createRegistry();
    registry.install(defineExtension({ name: "elflodge", tasks: [finishOutput] }));
    const models = yield* settings.jobModels;
    const journal = yield* Effect.acquireRelease(
      Effect.promise(async () =>
        Harness.open(await openNodeSqliteStorage(paths.journal), { models, registry }, context),
      ),
      (opened) => Effect.promise(() => opened.close(context)),
    );
    const root = yield* Effect.promise(() => journal.conversation(ROOT_CONVERSATION_ID, context));
    // A root conversation that was never created, as when the Runner stopped while opening the
    // journal, means the job never started.
    if (!root) return journal;
    // Background work, such as a compaction, is aborted too, as at the job's own end.
    yield* Effect.promise(() => root.abort(context, { background: true }));
    // Read once the work is settled, so nothing runs to change it.
    const { output, artifacts = [] } =
      (yield* Effect.promise(() => journal.snapshot(AcceptedOutput, root.id, context))) ?? {};
    const timestamp = Date.now();
    yield* Effect.promise(() => {
      if (output !== undefined) {
        return submitClosing(root, runId, JobSucceeded, { timestamp, output, artifacts });
      }
      return intent === "cancel"
        ? submitClosing(root, runId, JobCancelled, { timestamp })
        : submitClosing(root, runId, JobPaused, { timestamp });
    });
    return journal;
  });
}
