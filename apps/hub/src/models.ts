import {
  type Agent,
  type AvailableModels,
  DEFAULT_THINKING_LEVEL,
  type Model,
  type Models,
  type ModelSettings,
  type RunnerCapabilities,
} from "contract";
import { Effect } from "effect";
import { type Expression, expressionBuilder, type Kysely, type SqlBool } from "kysely";
import { jsonArrayFrom, jsonObjectFrom } from "kysely/helpers/postgres";

import { requireRolePermission } from "./auth/auth.ts";
import { Db } from "./db/database.ts";
import type { Database, JobRow, OrganizationId, RunnerId } from "./db/types.ts";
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

/** Whether `offered` holds the model. */
function offers(
  offered: Expression<AvailableModels>,
  provider: Expression<string>,
  modelId: Expression<string>,
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  return eb(eb.fn("jsonb_extract_path", [offered, provider]), "?", modelId);
}

/**
 * Whether no Runner connected at `now` that may take the queued job offers its Batch's model: any
 * Runner may take a new job, and only the one that holds its journal a job that has started.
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
          offers(
            where.ref("r.availableModels"),
            where.ref("b.modelProvider"),
            where.ref("b.modelId"),
          ),
        ),
    ),
  );
}

/**
 * Whether jobs the Runner runs on a model of `provider` may search the web, as its capabilities
 * report it: search is on, for every job or for those on this provider's models. False for a Runner
 * that reported nothing about it, never null.
 */
function searchesOn(
  capabilities: Expression<RunnerCapabilities | null>,
  provider: Expression<string>,
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  const webSearch = eb.fn("jsonb_extract_path", [capabilities, eb.val("webSearch")]);
  const onlyFor = eb.fn<string | null>("jsonb_extract_path_text", [
    webSearch,
    eb.val("onlyForModelsOf"),
  ]);
  return eb.fn.coalesce(
    eb.and([
      // Compared as JSON: a cast of its text would fail the read on a value that is no boolean.
      eb(
        eb.fn("jsonb_extract_path", [webSearch, eb.val("enabled")]),
        "=",
        eb.cast(eb.val("true"), "jsonb"),
      ),
      eb.or([eb(onlyFor, "is", null), eb(onlyFor, "=", provider)]),
    ]),
    eb.lit(false),
  );
}

/** The models the registered Runners offer, and the default a new Batch takes. */
export const listModels = Db.use((database) => database.query(selectModels));

/**
 * Sets the Organization's default model, under the member's role. Whether a Runner offers it is
 * checked as a Batch takes it, as that changes with the Runners, not with the default.
 */
export function setDefaultModel(
  role: string,
  organizationId: OrganizationId,
  { provider, modelId, thinkingLevel }: ModelSettings,
) {
  return Effect.gen(function* () {
    yield* requireRolePermission(role, { model: ["setDefault"] });
    return yield* Db.use((database) =>
      database.query(async (db) => {
        const columns = {
          defaultModelProvider: provider,
          defaultModelId: modelId,
          defaultThinkingLevel: thinkingLevel,
        };
        await db
          .insertInto("organizationSettings")
          .values({ organizationId, ...columns })
          .onConflict((conflict) => conflict.column("organizationId").doUpdateSet(columns))
          .execute();
        return await selectModels(db);
      }),
    );
  });
}

const AGENT_MODEL_PATH = ["agent", "model"];

/**
 * What a new Batch with `agent` runs on, as the default stands now. Throws `InvalidInput` when the
 * agent names no model and there is no default.
 */
export async function modelSettingsOf(db: Kysely<Database>, agent: Agent): Promise<ModelSettings> {
  const { model, thinkingLevel } = agent;
  if (model) return { ...model, thinkingLevel: thinkingLevel ?? DEFAULT_THINKING_LEVEL };
  const defaultModel = await selectDefaultModel(db).executeTakeFirst();
  if (!defaultModel) {
    const message = "No model is named, and the Organization has no default model";
    throw new InvalidInput({ problems: [{ message, path: AGENT_MODEL_PATH }] });
  }
  return { ...defaultModel, ...(thinkingLevel && { thinkingLevel }) };
}

/**
 * Why a new Batch with `agent` may not run on `model`, what `modelSettingsOf` gave for it: no
 * registered Runner offers it, connected or not.
 */
export async function modelProblems(
  db: Kysely<Database>,
  agent: Agent,
  { provider, modelId }: Model,
): Promise<InputProblem[]> {
  const runner = await db
    .selectFrom("runner")
    .select("id")
    .where((eb) => offers(eb.ref("availableModels"), eb.val(provider), eb.val(modelId)))
    .limit(1)
    .executeTakeFirst();
  if (runner) return [];
  const message = `No registered Runner offers the model ${JSON.stringify(modelId)} of the provider ${JSON.stringify(provider)}`;
  return [
    {
      message: agent.model ? message : `${message}. It is the Organization's default model`,
      path: AGENT_MODEL_PATH,
    },
  ];
}

/** The default model, no row while there is none. */
function selectDefaultModel(db: Pick<Kysely<Database>, "selectFrom">) {
  // A deployment serves one Organization, so its settings are the table's only row.
  return (
    db
      .selectFrom("organizationSettings")
      .select([
        "defaultModelProvider as provider",
        "defaultModelId as modelId",
        "defaultThinkingLevel as thinkingLevel",
      ])
      .where("defaultModelId", "is not", null)
      // All set together, as the table's check holds.
      .$narrowType<ModelSettings>()
  );
}

function selectModels(db: Kysely<Database>): Promise<Models> {
  const now = new Date();
  return db
    .selectNoFrom((eb) => [
      jsonArrayFrom(
        eb
          .selectFrom("runner as r")
          .innerJoinLateral(
            (lateral) => modelsIn(lateral.ref("r.availableModels")).as("offered"),
            (join) => join.onTrue(),
          )
          .select((model) => [
            "offered.provider",
            "offered.modelId",
            model.fn
              .agg<boolean>("bool_or", [connectedOf(model.ref("r.lastSeenAt"), now)])
              .as("connected"),
            // Every Runner that offers it, so that it holds whichever of them takes a job.
            model.fn
              .agg<boolean>("bool_and", [
                searchesOn(model.ref("r.capabilities"), model.ref("offered.provider")),
              ])
              .as("webSearch"),
          ])
          .groupBy(["offered.provider", "offered.modelId"])
          .orderBy("offered.provider")
          .orderBy("offered.modelId"),
      ).as("models"),
      jsonObjectFrom(selectDefaultModel(eb)).as("defaultModel"),
    ])
    .executeTakeFirstOrThrow();
}
