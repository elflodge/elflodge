import {
  type Agent,
  type AvailableModels,
  type Model,
  type Models,
  type ModelSettings,
  type ThinkingLevel,
} from "contract";
import { Effect } from "effect";
import { type Expression, expressionBuilder, type Kysely, sql, type SqlBool } from "kysely";
import { jsonArrayFrom, jsonObjectFrom } from "kysely/helpers/postgres";

import { requireRolePermission } from "./auth/auth.ts";
import { Db } from "./db/database.ts";
import type { Database, JobRow, OrganizationId, RunnerId } from "./db/types.ts";
import { InvalidInput, type InputProblem } from "./invalid-input.ts";
import { connectedOf } from "./runners.ts";

// The models Batches run on: those the Runners offer, and the Organization's default, which a new
// Batch that names none takes. A Runner's row holds what it last reported, so what the Organization
// can run is worked out where it is read, and a Runner's removal takes its models with it.
//
// A model is offered at the thinking levels it has, and everything that asks whether it is offered
// asks at a level: given one a model lacks, Pi would run another without saying so.

/**
 * The level for a model when nobody named one, if the model has it (`defaultLevelOf`): what Pi's
 * coding agent starts on, whose own constant it does not export.
 */
const DEFAULT_THINKING_LEVEL = "medium" satisfies ThinkingLevel;

/** Replaces the models the Runner offers with those it now reports. */
export function recordAvailableModels(runnerId: RunnerId, availableModels: AvailableModels) {
  return Db.use((database) =>
    database.query((db) =>
      db.updateTable("runner").set({ availableModels }).where("id", "=", runnerId).execute(),
    ),
  ).pipe(Effect.asVoid);
}

/**
 * Every model `offered` holds, a row for each of its levels, as `provider`, `modelId` and
 * `thinkingLevel`.
 */
export function modelsIn(offered: Expression<AvailableModels>) {
  const eb = expressionBuilder<Database>();
  return eb
    .selectFrom(
      eb
        .fn<{ key: string; value: AvailableModels[string] }>("jsonb_each", [offered])
        .as("byProvider"),
    )
    .innerJoinLateral(
      (lateral) =>
        lateral
          .fn<{ key: string; value: ThinkingLevel[] }>("jsonb_each", [
            lateral.ref("byProvider.value"),
          ])
          .as("byModel"),
      (join) => join.onTrue(),
    )
    .innerJoinLateral(
      (lateral) => levelsIn(lateral.ref("byModel.value")).as("level"),
      (join) => join.onTrue(),
    )
    .select(["byProvider.key as provider", "byModel.key as modelId", "level.thinkingLevel"]);
}

/** The levels of one model as a Runner reported them, a row for each; no row for null. */
function levelsIn(levels: Expression<unknown>) {
  const eb = expressionBuilder<Database>();
  return eb
    .selectFrom(eb.fn<{ value: string }>("jsonb_array_elements_text", [levels]).as("ofModel"))
    .select((level) =>
      level.cast<ThinkingLevel>("ofModel.value", sql`elflodge."thinkingLevel"`).as("thinkingLevel"),
    );
}

/** The levels at which `offered` holds the model, null when it does not hold it. */
function levelsOffered(
  offered: Expression<AvailableModels>,
  provider: Expression<string>,
  modelId: Expression<string>,
) {
  return expressionBuilder<Database>().fn("jsonb_extract_path", [offered, provider, modelId]);
}

/** A model's levels, given one in each row, each once and from `off` up; null for no rows. */
function everyLevelOf(level: Expression<ThinkingLevel>) {
  return expressionBuilder<Database>()
    .fn.agg<ThinkingLevel[] | null>("jsonb_agg", [level])
    .distinct()
    .orderBy(level);
}

/**
 * The level a new Batch gets on a model when none is named, given one of the model's levels in each
 * row: the usual one if the model has it, else the next one up, else the next one down. Pi's own
 * function for this takes its model object, which only a Runner has. The enum holds the levels in
 * Pi's order.
 */
function defaultLevelOf(level: Expression<ThinkingLevel>) {
  const eb = expressionBuilder<Database>();
  return eb.fn.coalesce(
    eb.fn.min(level).filterWhere(level, ">=", DEFAULT_THINKING_LEVEL),
    eb.fn.max(level),
  );
}

/**
 * The Runners connected at `now` that may take the queued job and offer its Batch's model at its
 * level: any Runner may take a new job, and only the one that holds its journal a job that has
 * started.
 */
export function runnersOffering(
  job: { batchUid: Expression<JobRow["batchUid"]>; runnerId: Expression<JobRow["runnerId"]> },
  now: Date,
) {
  return expressionBuilder<Database>()
    .selectFrom("runner as r")
    .innerJoin("batch as b", (join) => join.on("b.uid", "=", job.batchUid))
    .select("r.id")
    .where((where) => connectedOf(where.ref("r.lastSeenAt"), now))
    .where((where) => where.or([where(job.runnerId, "is", null), where("r.id", "=", job.runnerId)]))
    .where((where) =>
      where(
        levelsOffered(
          where.ref("r.availableModels"),
          where.ref("b.modelProvider"),
          where.ref("b.modelId"),
        ),
        "?",
        where.cast<string>("b.thinkingLevel", "text"),
      ),
    );
}

/** Whether no Runner that may take the queued job offers its model (`runnersOffering`). */
export function modelUnavailable(
  job: Parameters<typeof runnersOffering>[0],
  now: Date,
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  return eb.not(eb.exists(runnersOffering(job, now)));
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
  { provider, modelId, thinkingLevel }: Model & { thinkingLevel?: ThinkingLevel | undefined },
) {
  return Effect.gen(function* () {
    yield* requireRolePermission(role, { model: ["setDefault"] });
    return yield* Db.use((database) =>
      database.query(async (db) => {
        const columns = {
          defaultModelProvider: provider,
          defaultModelId: modelId,
          // Null for none, as a level left out must also clear the one set with the model before.
          defaultThinkingLevel: thinkingLevel ?? null,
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
 * What a new Batch with `agent` runs on, as the default and the Runners' offers stand now, and why it
 * may not: no registered Runner, connected or not, offers the model at that level. The problems
 * are for a new Batch alone: a creation repeated under its ID finds its Batch whatever is offered by
 * then. Throws `InvalidInput` when the agent names no model and there is no default.
 */
export async function modelForNewBatch(
  db: Kysely<Database>,
  agent: Agent,
): Promise<{ settings: ModelSettings; problems: InputProblem[] }> {
  const defaultModel = agent.model ? undefined : await selectDefaultModel(db).executeTakeFirst();
  const model = agent.model ?? defaultModel;
  if (!model) {
    const message = "No model is named, and the Organization has no default model";
    throw new InvalidInput({ problems: [{ message, path: AGENT_MODEL_PATH }] });
  }
  const { provider, modelId } = model;
  const offered = await db
    .selectFrom("runner")
    .innerJoinLateral(
      (eb) =>
        levelsIn(
          levelsOffered(eb.ref("runner.availableModels"), eb.val(provider), eb.val(modelId)),
        ).as("offered"),
      (join) => join.onTrue(),
    )
    .select((eb) => [
      everyLevelOf(eb.ref("offered.thinkingLevel")).as("thinkingLevels"),
      defaultLevelOf(eb.ref("offered.thinkingLevel")).as("defaultThinkingLevel"),
    ])
    .executeTakeFirstOrThrow();
  const named = agent.thinkingLevel ?? defaultModel?.thinkingLevel;
  const settings = {
    provider,
    modelId,
    // The last only where no Runner offers the model: a repeated creation still has to reach its
    // Batch, and a new one is refused.
    thinkingLevel: named ?? offered.defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL,
  };
  const inWords = `model ${JSON.stringify(modelId)} of the provider ${JSON.stringify(provider)}`;
  const { thinkingLevels } = offered;
  if (!thinkingLevels) {
    const message = `No registered Runner offers the ${inWords}`;
    const fromDefault = `${message}. It is the Organization's default model`;
    return {
      settings,
      problems: [{ message: agent.model ? message : fromDefault, path: AGENT_MODEL_PATH }],
    };
  }
  const level = settings.thinkingLevel;
  if (thinkingLevels.includes(level)) return { settings, problems: [] };
  const message = `The ${inWords} has no thinking level ${level}, only ${thinkingLevels.join(", ")}`;
  const fromDefault = `${message}. The Organization's default model is set to ${level}`;
  return {
    settings,
    problems: [
      {
        message: agent.thinkingLevel ? message : fromDefault,
        path: ["agent", "thinkingLevel"],
      },
    ],
  };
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
      // Set together, as the table's check holds.
      .$narrowType<Model>()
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
          .select((model) => {
            // Read as text. The cast is safe: the hub stores only capabilities it has parsed.
            const webSearch = model.ref("r.capabilities", "->>").key("webSearch");
            const onlyFor = webSearch.key("onlyForModelsOf");
            return [
              "offered.provider",
              "offered.modelId",
              model.fn
                .agg<boolean>("bool_or", [connectedOf(model.ref("r.lastSeenAt"), now)])
                .as("connected"),
              // Whether jobs the Runner runs on the model may search: search is on, for every job
              // or for those on this provider's models. Every Runner that offers it, so that it
              // holds whichever of them takes a job, and false for one that reported nothing, which
              // `bool_and` would pass over.
              model.fn
                .agg<boolean>("bool_and", [
                  model.fn.coalesce(
                    model.and([
                      model.cast<boolean>(webSearch.key("enabled"), "boolean"),
                      model.or([
                        model(onlyFor, "is", null),
                        model(onlyFor, "=", model.ref("offered.provider")),
                      ]),
                    ]),
                    model.lit(false),
                  ),
                ])
                .as("webSearch"),
              everyLevelOf(model.ref("offered.thinkingLevel")).$notNull().as("thinkingLevels"),
              defaultLevelOf(model.ref("offered.thinkingLevel")).as("defaultThinkingLevel"),
            ];
          })
          .groupBy(["offered.provider", "offered.modelId"])
          .orderBy("offered.provider")
          .orderBy("offered.modelId"),
      ).as("models"),
      jsonObjectFrom(selectDefaultModel(eb)).as("defaultModel"),
    ])
    .executeTakeFirstOrThrow();
}
