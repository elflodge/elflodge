import {
  type Agent,
  type AvailableModels,
  DEFAULT_THINKING_LEVEL,
  type Model,
  type Models,
  type ModelSettings,
} from "contract";
import { Effect } from "effect";
import { type Expression, expressionBuilder, type Kysely, type SqlBool } from "kysely";

import { requireRolePermission } from "./auth/auth.ts";
import { Db } from "./db/database.ts";
import type { BatchRow, Database, JobRow, OrganizationId, RunnerId } from "./db/types.ts";
import { InvalidInput, type InputProblem } from "./invalid-input.ts";
import { connectedOf } from "./runners.ts";

// The models Batches run on: those the Runners offer, and the Organization's default, which a new
// Batch that names none takes. A Runner's row holds what it last reported, so what the Organization
// can run is worked out where it is read, and a Runner's removal takes its models with it.

/** Replaces the models the Runner offers with those it now reports. */
export function recordAvailableModels(runnerId: RunnerId, availableModels: AvailableModels) {
  return Db.use((database) =>
    database.query((db) =>
      db.updateTable("runner").set({ availableModels }).where("id", "=", runnerId).execute(),
    ),
  ).pipe(Effect.asVoid);
}

/** Every model `offered` holds, a row for each, as `provider` and `modelId`. */
export function modelsIn(offered: Expression<AvailableModels>) {
  const eb = expressionBuilder<Database>();
  return eb
    .selectFrom(eb.fn<{ key: string; value: string[] }>("jsonb_each", [offered]).as("byProvider"))
    .innerJoinLateral(
      (lateral) =>
        lateral
          .fn<{ value: string }>("jsonb_array_elements_text", [lateral.ref("byProvider.value")])
          .as("ofProvider"),
      (join) => join.onTrue(),
    )
    .select(["byProvider.key as provider", "ofProvider.value as modelId"]);
}

/** Whether `offered` holds the model; null, which no `where` passes, without one. */
function offers(
  offered: Expression<AvailableModels>,
  provider: Expression<string | null>,
  modelId: Expression<string | null>,
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  return eb(eb.fn("jsonb_extract_path", [offered, provider]), "?", modelId);
}

/**
 * Whether a Runner that may take the queued job may run it: it offers its Batch's model
 * (`modelOffered`), or the Batch, created before Batches had a model, has none, and the job started
 * on that Runner, whose journal names the model.
 */
export function mayRunModel(
  batchModelId: Expression<BatchRow["modelId"]>,
  jobRunnerId: Expression<JobRow["runnerId"]>,
  modelOffered: Expression<SqlBool>,
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  return eb.or([
    modelOffered,
    eb.and([eb(batchModelId, "is", null), eb(jobRunnerId, "is not", null)]),
  ]);
}

/**
 * Whether no Runner connected at `now` may run a queued job on its Batch's model (`mayRunModel`):
 * any Runner may take a new job, and only the one that holds its journal a job that has started.
 */
export function modelUnavailable(
  job: { batchUid: Expression<JobRow["batchUid"]>; runnerId: Expression<JobRow["runnerId"]> },
  now: Date,
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  return eb.not(
    eb.exists(
      eb
        .selectFrom("runner as r")
        .innerJoin("batch as b", (join) => join.on("b.uid", "=", job.batchUid))
        .select("r.id")
        .where((where) => connectedOf(where.ref("r.lastSeenAt"), now))
        .where((where) =>
          where.or([where(job.runnerId, "is", null), where("r.id", "=", job.runnerId)]),
        )
        .where((where) =>
          mayRunModel(
            where.ref("b.modelId"),
            job.runnerId,
            offers(
              where.ref("r.availableModels"),
              where.ref("b.modelProvider"),
              where.ref("b.modelId"),
            ),
          ),
        ),
    ),
  );
}

/** The models the registered Runners offer, and the default a new Batch takes. */
export const listModels = Db.use((database) => database.query(selectModels));

/** Sets the Organization's default model, or removes it with null, under the member's role. */
export function setDefaultModel(
  role: string,
  organizationId: OrganizationId,
  defaultModel: ModelSettings | null,
) {
  return Effect.gen(function* () {
    yield* requireRolePermission(role, { model: ["setDefault"] });
    return yield* Db.use((database) =>
      database.query(
        async (db) => {
          if (defaultModel && !(await isOffered(db, defaultModel))) {
            throw new InvalidInput({
              problems: [{ message: notOffered(defaultModel), path: ["defaultModel"] }],
            });
          }
          const columns = {
            defaultModelProvider: defaultModel?.provider ?? null,
            defaultModelId: defaultModel?.modelId ?? null,
            defaultThinkingLevel: defaultModel?.thinkingLevel ?? null,
          };
          await db
            .insertInto("organizationSettings")
            .values({ organizationId, ...columns })
            .onConflict((conflict) => conflict.column("organizationId").doUpdateSet(columns))
            .execute();
          return await selectModels(db);
        },
        (thrown) => (thrown instanceof InvalidInput ? thrown : undefined),
      ),
    );
  });
}

/**
 * What a new Batch with `agent` runs on, as the default stands now, or undefined when the agent
 * names no model and there is no default.
 */
export async function modelSettingsOf(
  db: Kysely<Database>,
  agent: Agent,
): Promise<ModelSettings | undefined> {
  const { model, thinkingLevel } = agent;
  if (model) return { ...model, thinkingLevel: thinkingLevel ?? DEFAULT_THINKING_LEVEL };
  const defaultModel = await selectDefaultModel(db);
  return defaultModel && { ...defaultModel, ...(thinkingLevel && { thinkingLevel }) };
}

/** Why a new Batch with `agent` may not run on `settings`, what `modelSettingsOf` gave for it. */
export async function modelProblems(
  db: Kysely<Database>,
  agent: Agent,
  settings: ModelSettings | undefined,
): Promise<InputProblem[]> {
  const path = ["agent", "model"];
  if (!settings) {
    return [{ message: "No model is named, and the Organization has no default model", path }];
  }
  if (await isOffered(db, settings)) return [];
  const message = notOffered(settings);
  return [
    { message: agent.model ? message : `${message}. It is the Organization's default model`, path },
  ];
}

const notOffered = ({ provider, modelId }: Model) =>
  `No registered Runner offers the model ${JSON.stringify(modelId)} of the provider ${JSON.stringify(provider)}`;

/** Whether any registered Runner offers the model, connected or not. */
async function isOffered(db: Kysely<Database>, { provider, modelId }: Model) {
  const runner = await db
    .selectFrom("runner")
    .select("id")
    .where((eb) => offers(eb.ref("availableModels"), eb.val(provider), eb.val(modelId)))
    .limit(1)
    .executeTakeFirst();
  return runner !== undefined;
}

async function selectDefaultModel(db: Kysely<Database>): Promise<ModelSettings | undefined> {
  // A deployment serves one Organization, so its settings are the table's only row.
  return await db
    .selectFrom("organizationSettings")
    .select([
      "defaultModelProvider as provider",
      "defaultModelId as modelId",
      "defaultThinkingLevel as thinkingLevel",
    ])
    .where("defaultModelId", "is not", null)
    // All set together, as the table's check holds.
    .$narrowType<ModelSettings>()
    .executeTakeFirst();
}

async function selectModels(db: Kysely<Database>): Promise<Models> {
  const now = new Date();
  const models = await db
    .selectFrom("runner as r")
    .innerJoinLateral(
      (eb) => modelsIn(eb.ref("r.availableModels")).as("offered"),
      (join) => join.onTrue(),
    )
    .select((eb) => [
      "offered.provider",
      "offered.modelId",
      eb.fn.agg<boolean>("bool_or", [connectedOf(eb.ref("r.lastSeenAt"), now)]).as("connected"),
    ])
    .groupBy(["offered.provider", "offered.modelId"])
    .orderBy("offered.provider")
    .orderBy("offered.modelId")
    .execute();
  return { models, defaultModel: (await selectDefaultModel(db)) ?? null };
}
