import { posix } from "node:path";

import { catchORPCErrorCode, middlewareGen, type WithEffectContext } from "@orpc/effect";
import "@orpc/effect/extensions/effect";
import { OpenAPIReferenceHandlerPlugin } from "@orpc/openapi/plugins";
import { implement } from "@orpc/server";
import {
  ResponseHeadersHandlerPlugin,
  type ResponseHeadersHandlerPluginContext,
} from "@orpc/server/plugins";
import { matchesHttpPath } from "@orpc/shared";
import { generateContentDisposition } from "@standard-server/core";
import {
  type AddedJobs,
  apiContract,
  getAccess,
  MAX_FILE_BYTES,
  NotFound,
  PROTOCOL_UNSUPPORTED,
  RUNNER_CONNECT_PATH,
  RUNNER_NOT_FOUND,
  RUNNER_PROTOCOL_VERSIONS,
  runnerHttpContract,
  selectProtocolVersion,
} from "contract";
import { Cause, type Context, Effect, Struct } from "effect";
import { type Context as HonoContext, Hono } from "hono";
import { problemDetails, problemDetailsHandler } from "hono-problem-details";
import { except } from "hono/combine";
import { csrf } from "hono/csrf";
import { secureHeaders } from "hono/secure-headers";

import { createApiHandler } from "./api-handler.ts";
import { listServiceKeys } from "./api-keys.ts";
import { readArtifact, uploadArtifact } from "./artifacts.ts";
import {
  Auth,
  authenticate,
  type Caller,
  callerKey,
  callerMember,
  callerOrganizationId,
  findOrganization,
  fromBetterAuth,
  type KeyMetadata,
  requireKey,
} from "./auth/auth.ts";
import { API_KEY_CONFIG, GRANTABLE_KEY_ROLE } from "./auth/options.ts";
import {
  addJobs,
  cancelBatch,
  createBatch,
  getBatch,
  getBatchAgent,
  controlBatch,
  listBatches,
} from "./batches.ts";
import { checkBlobs, uploadBlob } from "./blobs.ts";
import { DASHBOARD_ASSETS, DASHBOARD_BASE } from "./dashboard.ts";
import { Db } from "./db/database.ts";
import { ArtifactPath, EventId, InputFilePath, InvitationId, JobId, RunnerId } from "./db/types.ts";
import { readInputFile, readPlacedInputFile, readJobInputs } from "./input-files.ts";
import { InvalidInput, invalidInput } from "./invalid-input.ts";
import { listInvitations, previewInvitation } from "./invitations.ts";
import {
  type Control,
  controlJob,
  countJobs,
  deleteJob,
  getJob,
  type GivenLimits,
  limitProblems,
  listJobs,
  readJobEvents,
  submitterOf,
} from "./jobs.ts";
import { listModels, setDefaultModel } from "./models.ts";
import { generateOpenAPIDocument, sessionCookieName } from "./openapi.ts";
import { RunnerConnections, type HubServices } from "./platform.ts";
import { findRunnerByKey, registerRunner, removeRunner } from "./runner-registration.ts";
import { hintConnectedRunners, listRunners } from "./runners.ts";
import {
  deleteSecret,
  listSecrets,
  readJobSecrets,
  requireSecretSetter,
  requireSecretUse,
  setSecret,
} from "./secrets.ts";
import { JobLimitSettings } from "./settings.ts";
import { createOwnerAndOrganization } from "./setup.ts";
import { readSpendLimit, readUsage, setSpendLimit } from "./usage.ts";

interface ApiContext extends WithEffectContext<HubServices>, ResponseHeadersHandlerPluginContext {
  headers: Headers;
}

/**
 * Checks every call against who its contract says may make it, before its input is validated, and
 * hands the handler its `caller`. A procedure that declares no access is a hub defect, and never runs.
 */
const requireDeclaredAccess = middlewareGen<ApiContext, { caller: Caller }>(function* ({
  context,
  procedure,
  path,
  next,
}) {
  const access = getAccess(procedure);
  if (!access) return yield* Effect.die(new Error(`${path.join(".")} declares no access`));
  const caller = yield* authenticate(context.headers, access);
  return yield* next({ context: { caller } });
});

/**
 * Every call the hub serves: the API and, under `runnerProtocol`, the Runner's HTTP calls. Each
 * declares its own path, so nesting them changes no route.
 */
const hubContract = { ...apiContract, runnerProtocol: runnerHttpContract };

/** The handlers' builder: each runs with the `caller` the router's access check hands it. */
const os = implement<typeof hubContract, ApiContext & { caller: Caller }>(hubContract);

/**
 * Tells the Runners a change to a job concerns to sync now: one Runner, or every live one for a job
 * any Runner may take. They learn of it at their next sync anyway; the hint only makes it sooner, so
 * a failed one is only logged.
 */
function hintRunners(hint: RunnerId | "live" | undefined) {
  if (hint === undefined) return Effect.void;
  return (
    hint === "live"
      ? hintConnectedRunners
      : RunnerConnections.use((connections) => connections.hint(hint))
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => console.error("Hinting Runners to sync failed", cause)),
    ),
  );
}

function hintRunnersForNewJobs({ jobs }: Pick<AddedJobs, "jobs">) {
  return jobs.some(({ created }) => created) ? hintRunners("live") : Effect.void;
}

/**
 * The answer of a download of the stored file at `path`: its `sizeBytes` bytes `body`, shown by a
 * browser that opens it as `inlineMediaType`, or saved without one. The file is served from the
 * origin where members' sessions are, and neither an agent's file nor a caller's is to be trusted
 * there, so `inlineMediaType` is only one whose content cannot act on that origin: a PDF's own
 * scripts stay in the browser's viewer. The download routes add the security headers.
 */
function fileDownload(
  path: string,
  sizeBytes: number,
  body: ReadableStream<Uint8Array>,
  inlineMediaType?: string,
) {
  return {
    headers: {
      "content-type": inlineMediaType ?? "application/octet-stream",
      "content-disposition": generateContentDisposition(
        posix.basename(path),
        inlineMediaType === undefined ? "attachment" : "inline",
      ),
      "content-length": String(sizeBytes),
      "cache-control": "private, no-store",
    },
    body,
  };
}

/**
 * Applies `control` to the job `jobId`, with the limits `given` for a resume, and tells the Runners
 * it concerns to sync now.
 */
function controlJobAndHint(jobId: JobId, control: Control, given?: GivenLimits) {
  return Effect.gen(function* () {
    const { job, hint } = yield* controlJob(jobId, control, given);
    yield* hintRunners(hint);
    return job;
  });
}

// The access check is the router's alone, as oRPC's docs extend a router: applied to the handlers
// too, it would run twice on every call.
const router = implement<typeof hubContract, ApiContext>(hubContract)
  .use(requireDeclaredAccess)
  .router({
    setup: {
      get: os.setup.get.effect(function* () {
        const organization = yield* Db.use((database) => database.query(findOrganization));
        return { needed: organization === undefined };
      }),
      complete: os.setup.complete.effect(function* ({ input, errors }) {
        const { organizationName, token, ...owner } = input;
        const result = yield* Db.use((database) =>
          database.query(
            (db) => createOwnerAndOrganization(db, { name: organizationName, owner }, token),
            fromBetterAuth,
          ),
        ).pipe(Effect.orDie);
        if (result !== "created") {
          yield* Effect.fail(result === "linkRefused" ? errors.FORBIDDEN() : errors.CONFLICT());
        }
      }),
    },
    invitations: {
      preview: os.invitations.preview.effect(function* ({ input }) {
        return yield* previewInvitation(InvitationId(input.invitationId));
      }),
      list: os.invitations.list.effect(function* ({ context }) {
        const { organization, role } = yield* callerMember(context.caller);
        return yield* listInvitations(organization.id, role);
      }),
    },
    runners: {
      list: os.runners.list.effect(function* () {
        return yield* listRunners;
      }),
      delete: os.runners.delete.effect(function* ({ input, context }) {
        // The ID enters the hub here.
        const runnerId = RunnerId(input.id);
        const member = yield* callerMember(context.caller);
        // Its steps run to the end once begun, also when the caller goes away and the Node hub
        // interrupts the request, so a removal leaves no Runner gone with its jobs still running.
        return yield* Effect.uninterruptible(
          removeRunner(context.headers, member.role, runnerId).pipe(
            Effect.tap(() => RunnerConnections.use((connections) => connections.drop(runnerId))),
          ),
        );
      }),
    },
    apiKeys: {
      create: os.apiKeys.create.effect(function* ({ input, context, errors }) {
        const member = yield* callerMember(context.caller);
        const grant = GRANTABLE_KEY_ROLE.authorize(input.permissions);
        if (!grant.success)
          return yield* Effect.fail(
            errors.BAD_REQUEST({
              message: grant.error,
              cause: new InvalidInput({
                problems: [{ message: grant.error, path: ["permissions"] }],
              }),
            }),
          );
        const auth = yield* Auth;
        // Without request headers, as a call from the hub itself: Better Auth sets a key's permissions
        // only then, and still checks that the member may create the Organization's keys.
        const key = yield* auth.call((betterAuth) =>
          betterAuth.api.createApiKey({
            body: {
              configId: API_KEY_CONFIG,
              organizationId: member.organization.id,
              userId: member.id,
              name: input.name,
              permissions: input.permissions,
              expiresIn: input.expiresIn,
              metadata: { createdBy: member.id } satisfies KeyMetadata,
            },
          }),
        );
        return { id: key.id, key: key.key };
      }),
      list: os.apiKeys.list.effect(function* ({ context }) {
        const { organization, role } = yield* callerMember(context.caller);
        return yield* listServiceKeys(organization.id, role);
      }),
      revoke: os.apiKeys.revoke.effect(function* ({ input, context }) {
        const auth = yield* Auth;
        yield* auth.call((betterAuth) =>
          betterAuth.api.deleteApiKey({
            headers: context.headers,
            body: { keyId: input.id, configId: API_KEY_CONFIG },
          }),
        );
      }),
    },
    blobs: {
      check: os.blobs.check.effect(function* ({ input, context, errors }) {
        const organizationId = yield* callerOrganizationId(context.caller);
        const files = yield* checkBlobs(organizationId, input.files).pipe(
          Effect.catchTag("InvalidInput", ({ problems }) =>
            Effect.fail(invalidInput(errors, input, problems)),
          ),
        );
        return { files };
      }),
      upload: os.blobs.upload.effect(function* ({ input, context, errors }) {
        const { params, headers, body } = input;
        // The `octet-stream` hint has oRPC hand over the body as a stream, whatever sent it; the
        // `Blob` branch only narrows the type the contract shares with clients.
        const stream = body instanceof Blob ? body.stream() : body;
        const organizationId = yield* callerOrganizationId(context.caller);
        return yield* uploadBlob(
          organizationId,
          params.digest,
          headers["content-length"],
          stream,
        ).pipe(
          Effect.catchTag("InvalidInput", ({ problems }) =>
            Effect.fail(invalidInput(errors, { params, headers }, problems)),
          ),
        );
      }),
    },
    batches: {
      create: os.batches.create.effect(function* ({ input, context, errors }) {
        const organizationId = yield* callerOrganizationId(context.caller);
        const submitter = yield* submitterOf(context.caller);
        yield* requireSecretUse(context.caller, input.agent.secrets ?? {});
        return yield* createBatch(input, organizationId, submitter, yield* JobLimitSettings).pipe(
          Effect.catchTag("InvalidInput", ({ problems }) =>
            Effect.fail(invalidInput(errors, input, problems)),
          ),
          Effect.tap(hintRunnersForNewJobs),
        );
      }),
      addJobs: os.batches.addJobs.effect(function* ({ input, context, errors }) {
        const submitter = yield* submitterOf(context.caller);
        return yield* addJobs(input.id, input.jobs, submitter, context.caller).pipe(
          Effect.catchTag("InvalidInput", ({ problems }) =>
            Effect.fail(invalidInput(errors, input, problems)),
          ),
          Effect.tap(hintRunnersForNewJobs),
        );
      }),
      list: os.batches.list.effect(function* ({ input, errors }) {
        return yield* listBatches({
          statuses: input.status ?? [],
          labels: input.labels,
          after: input.after,
          limit: input.limit,
        }).pipe(
          Effect.catchTag("InvalidInput", ({ problems }) =>
            Effect.fail(invalidInput(errors, input, problems)),
          ),
        );
      }),
      get: os.batches.get.effect(function* ({ input }) {
        return yield* getBatch(input.id);
      }),
      agent: os.batches.agent.effect(function* ({ input }) {
        return yield* getBatchAgent(input.id);
      }),
      pause: os.batches.pause.effect(function* ({ input }) {
        return (yield* controlBatch(input.id, "pause")).batch;
      }),
      resume: os.batches.resume.effect(function* ({ input }) {
        const { batch, hints } = yield* controlBatch(input.id, "resume");
        yield* Effect.forEach(hints, hintRunners, { discard: true });
        return batch;
      }),
      cancel: os.batches.cancel.effect(function* ({ input }) {
        const { batch, hints } = yield* cancelBatch(input.id);
        yield* Effect.forEach(hints, hintRunners, { discard: true });
        return batch;
      }),
    },
    jobs: {
      list: os.jobs.list.effect(function* ({ input }) {
        // The IDs enter the hub here.
        return yield* listJobs({
          statuses: input.status ?? [],
          labels: input.labels,
          batchId: input.batchId,
          customId: input.customId,
          runnerId: input.runnerId === undefined ? undefined : RunnerId(input.runnerId),
          statusUnknown: input.statusUnknown,
          after: input.after === undefined ? undefined : JobId(input.after),
          limit: input.limit,
        });
      }),
      counts: os.jobs.counts.effect(function* () {
        return yield* countJobs();
      }),
      limits: os.jobs.limits.effect(function* () {
        return yield* JobLimitSettings;
      }),
      get: os.jobs.get.effect(function* ({ input }) {
        // The ID enters the hub here.
        return yield* getJob(JobId(input.id));
      }),
      pause: os.jobs.pause.effect(function* ({ input }) {
        // The ID enters the hub here.
        return yield* controlJobAndHint(JobId(input.id), "pause");
      }),
      resume: os.jobs.resume.effect(function* ({ input, errors }) {
        const given = Struct.pick(input, ["runTimeoutSeconds", "modelBudgetUsd"]);
        const problems = limitProblems(given, yield* JobLimitSettings);
        if (problems.length > 0) return yield* Effect.fail(invalidInput(errors, input, problems));
        // The ID enters the hub here.
        return yield* controlJobAndHint(JobId(input.id), "resume", given);
      }),
      cancel: os.jobs.cancel.effect(function* ({ input }) {
        // A job in any state can be cancelled, so the contract declares no refusal; one is a hub defect.
        // The ID enters the hub here.
        return yield* catchORPCErrorCode(
          controlJobAndHint(JobId(input.id), "cancel"),
          "CONFLICT",
          Effect.die,
        );
      }),
      delete: os.jobs.delete.effect(function* ({ input }) {
        // The ID enters the hub here.
        const { job, hint } = yield* deleteJob(JobId(input.id));
        yield* hintRunners(hint);
        return job;
      }),
      events: os.jobs.events.effect(function* ({ input }) {
        // The IDs enter the hub here.
        return yield* readJobEvents(
          JobId(input.id),
          EventId(input.after),
          input.limit,
          input.order,
        );
      }),
      inputs: os.jobs.inputs.effect(function* ({ input }) {
        // The ID enters the hub here.
        return yield* readJobInputs(JobId(input.id));
      }),
      downloadInputFile: os.jobs.downloadInputFile.effect(function* ({ input }) {
        // The IDs enter the hub here.
        const file = yield* readInputFile(JobId(input.id), InputFilePath(input.path));
        return fileDownload(input.path, file.sizeBytes, file.body, file.inlineMediaType);
      }),
      downloadArtifact: os.jobs.downloadArtifact.effect(function* ({ input }) {
        // The IDs enter the hub here.
        const { sizeBytes, body } = yield* readArtifact(JobId(input.id), ArtifactPath(input.path));
        // Always a file to save, never a page: what an agent wrote must not run on the hub's
        // origin, where members' sessions are (ADR 0055).
        return fileDownload(input.path, sizeBytes, body);
      }),
    },
    models: {
      list: os.models.list.effect(function* () {
        return yield* listModels;
      }),
      setDefault: os.models.setDefault.effect(function* ({ input, context }) {
        const member = yield* callerMember(context.caller);
        return yield* setDefaultModel(member.role, member.organization.id, input);
      }),
    },
    secrets: {
      list: os.secrets.list.effect(function* () {
        return yield* listSecrets;
      }),
      set: os.secrets.set.effect(function* ({ input, context }) {
        yield* requireSecretSetter(context.caller);
        const organizationId = yield* callerOrganizationId(context.caller);
        // Running jobs get the change, and jobs that waited for the Secret start, at the next sync.
        return yield* setSecret(organizationId, input).pipe(Effect.tap(() => hintRunners("live")));
      }),
      delete: os.secrets.delete.effect(function* ({ input, context }) {
        yield* requireSecretSetter(context.caller);
        yield* deleteSecret(input.name);
        yield* hintRunners("live");
      }),
    },
    usage: {
      get: os.usage.get.effect(function* ({ input, context, errors }) {
        const { status, runnerId, ...rest } = input;
        // The IDs enter the hub here; a submitter's ID stays text, as its column holds a key's or
        // a user's.
        const query = {
          ...rest,
          statuses: status ?? [],
          runnerId: runnerId === undefined ? undefined : RunnerId(runnerId),
        };
        const member = yield* callerMember(context.caller);
        return yield* readUsage(member.role, query).pipe(
          Effect.catchTag("InvalidInput", ({ problems }) =>
            Effect.fail(invalidInput(errors, input, problems)),
          ),
        );
      }),
      getSpendLimit: os.usage.getSpendLimit.effect(function* ({ context }) {
        const member = yield* callerMember(context.caller);
        return yield* readSpendLimit(member.role);
      }),
      setSpendLimit: os.usage.setSpendLimit.effect(function* ({ input, context }) {
        const member = yield* callerMember(context.caller);
        const limit = yield* setSpendLimit(member.role, member.organization.id, input.monthlyUsd);
        // A higher limit, or none, may let waiting jobs start.
        yield* hintRunners("live");
        return limit;
      }),
    },
    runnerProtocol: {
      register: os.runnerProtocol.register.effect(function* ({ input, context }) {
        const key = yield* callerKey(context.caller);
        return yield* registerRunner(key.referenceId, input.name);
      }),
      downloadInputFile: os.runnerProtocol.downloadInputFile.effect(function* ({ input, context }) {
        const key = yield* callerKey(context.caller);
        const runnerId = yield* findRunnerByKey(key.id);
        if (!runnerId) return yield* Effect.fail(new NotFound());
        // The IDs and the path enter the hub here.
        const { sizeBytes, body } = yield* readPlacedInputFile(
          runnerId,
          JobId(input.id),
          InputFilePath(input.path),
        );
        return fileDownload(input.path, sizeBytes, body);
      }),
      readJobSecrets: os.runnerProtocol.readJobSecrets.effect(function* ({ input, context }) {
        const key = yield* callerKey(context.caller);
        const runnerId = yield* findRunnerByKey(key.id);
        if (!runnerId) return yield* Effect.fail(new NotFound());
        // The values, which no cache on the way may keep.
        context.resHeaders?.set("cache-control", "no-store");
        // The ID enters the hub here.
        return yield* readJobSecrets(runnerId, JobId(input.id));
      }),
      uploadArtifact: os.runnerProtocol.uploadArtifact.effect(function* ({
        input,
        context,
        errors,
      }) {
        const { params, headers, body } = input;
        const key = yield* callerKey(context.caller);
        const runnerId = yield* findRunnerByKey(key.id);
        if (!runnerId) return yield* Effect.fail(new NotFound());
        // The IDs enter the hub here.
        return yield* uploadArtifact(
          runnerId,
          JobId(params.id),
          ArtifactPath(params.path),
          headers["content-length"],
          body instanceof Blob ? body.stream() : body,
        ).pipe(
          Effect.catchTag("InvalidInput", ({ problems }) =>
            Effect.fail(invalidInput(errors, { params, headers }, problems)),
          ),
        );
      }),
    },
  });

// The same router behind two handlers, as oRPC's request limit is one per handler: uploads, whose
// body the hub reads as it arrives, may be as large as a file, and everything else as large as a
// JSON body.
const uploads = createApiHandler<ApiContext>(router, { maxBodySize: MAX_FILE_BYTES });

const OPENAPI_SPEC_PATH = "/spec.json";

const api = createApiHandler<ApiContext>(router, {
  plugins: [
    new ResponseHeadersHandlerPlugin(),
    new OpenAPIReferenceHandlerPlugin({
      specPath: OPENAPI_SPEC_PATH,
      // oRPC has no spec-only mode. Without this guard, moving the dashboard redirect would
      // expose the plugin's default reference page at `/`, which loads Scalar from a CDN.
      allow: ({ request }) => matchesHttpPath(request.url, OPENAPI_SPEC_PATH),
      // The document names the session cookie of the deployment that serves the request.
      spec: ({ context }) =>
        Effect.runPromiseWith(context["effect/context"])(sessionCookieName).then(
          generateOpenAPIDocument,
        ),
    }),
  ],
});

/**
 * The challenge every 401 carries, as HTTP requires (RFC 9110, section 15.5.2): callers authenticate
 * with an API key in `x-api-key`, or members with Better Auth's session cookie, for which HTTP has no
 * scheme.
 */
export const AUTH_CHALLENGE = 'ApiKey realm="elflodge"';

/** What the app needs from the platform it runs on. */
export interface HubPlatform<Bindings> {
  /** Runs `effect` with the platform's services, for a request made with `env`. */
  run<A, E>(env: Bindings, effect: Effect.Effect<A, E, HubServices>): Promise<A>;
  /**
   * Accepts the WebSocket that `request` opens for the Runner `runnerId`, already authenticated, on
   * platforms where upgrade requests reach the app.
   */
  acceptRunner(env: Bindings, request: Request, runnerId: RunnerId): Promise<Response>;
  /**
   * A stream to pass a download of `sizeBytes` bytes through, on platforms that send a response's
   * `Content-Length` only when its body's stream knows it.
   */
  fixedLengthStream?(sizeBytes: number): TransformStream<Uint8Array, Uint8Array>;
  /** The hub's public URL, its `HUB_URL` setting. */
  hubUrl(env: Bindings): string;
  /**
   * Serves the dashboard on Node. Workers Static Assets handle dashboard files and navigations.
   * A page's request for a missing asset reaches the Worker.
   */
  dashboard?: Hono;
}

/**
 * A refusal of a Runner's connection: Problem Details (ADR 0023) with a `code` the Runner acts on,
 * and whatever else it needs, such as the versions the hub supports.
 */
function refuseRunner(
  status: number,
  detail: string,
  extensions: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  const response = problemDetails({ status, detail, extensions }).getResponse();
  return new Response(response.body, {
    status,
    headers: { ...headers, ...Object.fromEntries(response.headers) },
  });
}

/** The hub's answer to a Runner whose key it does not know, on which the Runner stops. */
function runnerNotFound(): Response {
  return refuseRunner(
    401,
    "The hub does not know this Runner's key",
    { code: RUNNER_NOT_FOUND },
    { "www-authenticate": AUTH_CHALLENGE },
  );
}

/** The hub's answer to a Runner offering no protocol version the hub supports (ADR 0026). */
function protocolUnsupported(): Response {
  return refuseRunner(
    400,
    `The hub supports none of the protocol versions offered; it supports ${RUNNER_PROTOCOL_VERSIONS.join(", ")}`,
    { code: PROTOCOL_UNSUPPORTED, supported: RUNNER_PROTOCOL_VERSIONS },
  );
}

/**
 * Decides a request to open a Runner's WebSocket: the Runner it comes from, or the response refusing
 * it. Both hubs accept the socket their own way: on Workers the route hands it to the Runner's
 * Durable Object, and in Docker the server's upgrade hook takes it.
 */
export function decideRunnerUpgrade(request: Request) {
  // Only a WebSocket opens here; HTTP's answer to anything else names the protocol to upgrade to.
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return Effect.succeed(new Response(null, { status: 426, headers: { upgrade: "websocket" } }));
  }
  // The version first, before any database is reached or a Durable Object wakes.
  if (selectProtocolVersion(request.headers.get("sec-websocket-protocol")) === undefined) {
    return Effect.succeed(protocolUnsupported());
  }
  return authenticateRunner(request.headers);
}

/** The Runner whose own key `headers` carry, or the hub's answer refusing it. */
function authenticateRunner(headers: Headers) {
  return Effect.gen(function* () {
    const key = yield* requireKey(headers, { runner: ["actAs"] });
    return (yield* findRunnerByKey(key.id)) ?? runnerNotFound();
  }).pipe(
    // A key the hub could check and does not know; a hub that cannot reach its database tells the
    // Runner to retry.
    catchORPCErrorCode("UNAUTHORIZED", () => Effect.succeed(runnerNotFound())),
    Effect.catchDefect((defect) =>
      Cause.isUnknownError(defect)
        ? Effect.succeed(new Response(null, { status: 503 }))
        : Effect.die(defect),
    ),
  );
}

/**
 * The hub's HTTP API, Better Auth's routes, the Runners' WebSocket endpoint and the dashboard, on any
 * platform.
 */
export function createApp<Bindings extends object>(platform: HubPlatform<Bindings>) {
  const app = new Hono<{ Bindings: Bindings }>();

  app.use(async (c, next) => {
    await next();
    if (c.res.status === 401 && !c.res.headers.has("www-authenticate")) {
      c.res.headers.set("www-authenticate", AUTH_CHALLENGE);
    }
  });

  // A member's requests carry their session cookie, which a browser also sends with a request
  // another site makes it send. Hono's CSRF check refuses an unsafe request that a page on another
  // site can send without asking, a form's, a link's `ping` or one with no content type, unless the
  // browser says it comes from the hub's own origin, by `Sec-Fetch-Site` or `Origin`. A JSON
  // request from another site needs a CORS preflight, which the hub never answers, so the check
  // lets JSON through: a permissive CORS policy would open the hub to it. A request carrying an API
  // key is not checked: no browser sends a key by itself, and callers with one, such as Runners,
  // send no `Origin` and often no body. Nor is one without cookies, which cannot act as a member,
  // so that it gets the hub's own answer, such as a 401 that says how to authenticate; signing in,
  // which needs no cookie, has Better Auth's own check of where it comes from.
  app.use(
    except(
      (c) => c.req.header("x-api-key") !== undefined || c.req.header("cookie") === undefined,
      csrf({ origin: (origin, c) => origin === new URL(platform.hubUrl(c.env)).origin }),
    ),
  );

  // For health checks, at the path Kubernetes' probe examples use. The hub answers once it serves
  // requests, which in Docker is after migrating and setting up (ADR 0015), and checks nothing else,
  // so an unreachable database does not count against the hub itself.
  app.get("/healthz", (c) => c.text("OK"));

  // People reach the hub through the dashboard, an app shell served under its base path (ADR 0043).
  app.get("/", (c) => c.redirect(DASHBOARD_BASE));
  if (platform.dashboard) {
    app.route(DASHBOARD_BASE.slice(0, -1), platform.dashboard);
  } else {
    // Static Assets applies _headers to the shell it serves for a navigation to this same URL.
    app.get(`${DASHBOARD_BASE}${DASHBOARD_ASSETS}/*`, async (c) => {
      const response = await c.notFound();
      response.headers.append("Vary", "Sec-Fetch-Mode");
      return response;
    });
  }

  // Better Auth's own routes, such as signing in and out, at its default path.
  app.on(["GET", "POST"], "/api/auth/*", (c) =>
    platform.run(
      c.env,
      Auth.use((auth) => auth.call((betterAuth) => betterAuth.handler(c.req.raw))),
    ),
  );

  // Paths outside the API, and failures outside oRPC, answer as the API does.
  app.notFound(() => problemDetails({ status: 404 }).getResponse());
  app.onError(problemDetailsHandler({ onUnhandledError: (error) => console.error(error) }));

  app.get(RUNNER_CONNECT_PATH, async (c) => {
    const runner = await platform.run(c.env, decideRunnerUpgrade(c.req.raw));
    if (runner instanceof Response) return runner;
    return await platform.acceptRunner(c.env, c.req.raw, runner);
  });

  /** The answer of the oRPC handler `handler` to the request `c` holds. */
  const answer = (c: HonoContext<{ Bindings: Bindings }>, handler: typeof api) =>
    Effect.contextWith((services: Context.Context<HubServices>) =>
      Effect.promise(async () => {
        const { matched, response } = await handler.handle(c.req.raw, {
          context: { "effect/context": services, headers: c.req.raw.headers },
        });
        return matched ? response : await c.notFound();
      }),
    );

  /** Serves the request `c` holds with the oRPC handler `handler`. */
  const serve = (c: HonoContext<{ Bindings: Bindings }>, handler: typeof api) =>
    platform.run(c.env, answer(c, handler));

  /** As `serve`, for a file, which on Workers goes through a stream that sends its length. */
  const serveDownload = async (c: HonoContext<{ Bindings: Bindings }>) => {
    const response = await serve(c, api);
    const sizeBytes = response.headers.get("content-length");
    const sized = sizeBytes === null ? undefined : platform.fixedLengthStream?.(Number(sizeBytes));
    if (!response.body || !sized) return response;
    // A failed read breaks off the response itself, which tells its caller.
    response.body
      .pipeTo(sized.writable)
      .catch((error: unknown) => console.error("A download stopped:", error));
    return new Response(sized.readable, response);
  };

  // Both spellings oRPC matches, so a trailing `/` keeps the upload's limit.
  app.on("PUT", ["/blobs/:digest", "/blobs/:digest/", "/jobs/:id/artifacts/*"], (c) =>
    serve(c, uploads),
  );
  app.on(
    "GET",
    ["/jobs/:id/artifacts/:path{.+}", "/jobs/:id/inputs/:path{.+}"],
    secureHeaders({
      // No `sandbox`, which breaks showing a PDF in at least Safari, by a comment in Gitea's source.
      // The inline styles are for a browser's PDF viewer, as Gitea allows them.
      contentSecurityPolicy: {
        defaultSrc: ["'none'"],
        styleSrc: ["'unsafe-inline'"],
        frameAncestors: ["'self'"],
      },
      // It would bind the whole host to HTTPS, which is for whoever runs the hub to choose.
      strictTransportSecurity: false,
    }),
    (c) => serveDownload(c),
  );
  app.all("*", (c) => serve(c, api));

  return app;
}
