import { getDotPath } from "@standard-schema/utils";
import type { JobLimits } from "contract";
import {
  Cause,
  Config,
  ConfigProvider,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
  Schema,
  SchemaIssue,
} from "effect";

import type { AuthSettings } from "./auth/options.ts";

// The hub's settings, defined once for Workers and Docker and read on both from `process.env`,
// which on Workers holds the Worker's variables and secrets. Each platform adds its own database
// connection.

/** A run timeout in seconds, as the job's column holds it: above zero, within a Postgres `integer`. */
const runTimeoutSeconds = Schema.Int.check(Schema.isInt32(), Schema.isGreaterThan(0));

/** A model budget in US dollars, as the API reads it: above zero. */
const modelBudgetUsd = Schema.Finite.check(Schema.isGreaterThan(0));

/** Reports a problem with the setting `name`. */
function refuseSetting(name: string, message: string) {
  return Effect.fail(
    new Config.ConfigError(
      new Schema.SchemaError(
        new SchemaIssue.Pointer([name], new SchemaIssue.InvalidValue({ message })),
      ),
    ),
  );
}

/** Reports a default above its maximum at the default's setting, even for a built-in default. */
function refuseDefaultAboveMax(name: string, { default: value, max }: JobLimits[keyof JobLimits]) {
  return refuseSetting(
    `JOB_${name}_DEFAULT`,
    `Expected a value less than or equal to JOB_${name}_MAX (${max}), got ${value}`,
  );
}

/**
 * Batch creation uses the default for each omitted limit. Added jobs inherit the Batch's stored
 * limits. Resume keeps the job's stored value for each omitted limit, even after a maximum falls.
 * A default above its maximum would give jobs a limit the hub refuses when explicitly supplied.
 */
const jobLimits = Config.all({
  runTimeoutSeconds: Config.all({
    default: Config.schema(runTimeoutSeconds, "JOB_RUN_TIMEOUT_SECONDS_DEFAULT").pipe(
      Config.withDefault(30 * 60),
    ),
    max: Config.schema(runTimeoutSeconds, "JOB_RUN_TIMEOUT_SECONDS_MAX").pipe(
      Config.withDefault(24 * 60 * 60),
    ),
  }),
  modelBudgetUsd: Config.all({
    default: Config.schema(modelBudgetUsd, "JOB_MODEL_BUDGET_USD_DEFAULT").pipe(
      Config.withDefault(1),
    ),
    max: Config.schema(modelBudgetUsd, "JOB_MODEL_BUDGET_USD_MAX").pipe(Config.withDefault(10)),
  }),
}).pipe(
  Config.mapEffect((limits) => {
    for (const [name, limit] of [
      ["RUN_TIMEOUT_SECONDS", limits.runTimeoutSeconds],
      ["MODEL_BUDGET_USD", limits.modelBudgetUsd],
    ] as const) {
      if (limit.default > limit.max) return refuseDefaultAboveMax(name, limit);
    }
    return Effect.succeed(limits);
  }),
);

/**
 * Where files' bytes are kept: a bucket where one is named, and otherwise a folder. There is no
 * default, as a hub that fell back to a folder could lose its files with its container.
 */
const fileStore = Config.all({
  folder: Config.NonEmptyString("DATA_DIR").pipe(Config.option),
  bucket: Config.NonEmptyString("S3_BUCKET").pipe(Config.option),
  endpoint: Config.NonEmptyString("S3_ENDPOINT").pipe(Config.option),
  region: Config.NonEmptyString("S3_REGION").pipe(Config.option),
  accessKeyId: Config.Redacted("S3_ACCESS_KEY_ID").pipe(Config.option),
  secretAccessKey: Config.Redacted("S3_SECRET_ACCESS_KEY").pipe(Config.option),
  /** Whether the bucket's name goes in the path, as most stores take it, or in the host name. */
  forcePathStyle: Config.Boolean("S3_FORCE_PATH_STYLE").pipe(Config.option),
}).pipe(
  Config.mapEffect(({ folder, bucket, ...access }) =>
    Effect.gen(function* () {
      const { endpoint, region, accessKeyId, secretAccessKey, forcePathStyle } = access;
      if (Option.isNone(bucket)) {
        // Compose always names a folder, so a forgotten bucket would otherwise go unnoticed.
        if (Object.values(access).some((given) => Option.isSome<unknown>(given))) {
          return yield* refuseSetting("S3_BUCKET", "Required with the other S3 settings");
        }
        if (Option.isNone(folder)) {
          return yield* refuseSetting(
            "DATA_DIR",
            "Required: a folder that outlasts the hub, such as /data, unless S3_BUCKET names a bucket",
          );
        }
        return { kind: "folder" as const, path: folder.value };
      }
      if (Option.isNone(accessKeyId)) {
        return yield* refuseSetting("S3_ACCESS_KEY_ID", "Required for a bucket");
      }
      if (Option.isNone(secretAccessKey)) {
        return yield* refuseSetting("S3_SECRET_ACCESS_KEY", "Required for a bucket");
      }
      if (Option.isNone(endpoint) && Option.isNone(region)) {
        return yield* refuseSetting(
          "S3_ENDPOINT",
          "Required for a bucket, or S3_REGION alone for one on AWS",
        );
      }
      return {
        kind: "bucket" as const,
        bucket: bucket.value,
        endpoint: Option.getOrUndefined(endpoint),
        // What Cloudflare calls R2's one region; stores without regions ignore it.
        region: Option.getOrElse(region, () => "auto"),
        accessKeyId: accessKeyId.value,
        secretAccessKey: secretAccessKey.value,
        forcePathStyle: Option.getOrElse(forcePathStyle, () => true),
      };
    }),
  ),
);
export type S3Settings = Extract<Config.Success<typeof fileStore>, { kind: "bucket" }>;

/**
 * How many days after its end a finished job keeps its input, files and events, 0 for as long as the
 * job. At least 8: a job can be resumed for 7 (`RESUMABLE_FOR`), and needs them for that. A century at
 * most, as a date too far back cannot be written.
 */
const jobDataRetentionDays = Config.Int("JOB_DATA_RETENTION_DAYS").pipe(
  Config.mapEffect((days) =>
    days === 0 || (days >= 8 && days <= 36_500)
      ? Effect.succeed(days)
      : refuseSetting(
          "JOB_DATA_RETENTION_DAYS",
          `Expected 0, to keep everything, or from 8 to 36500 days, got ${days}`,
        ),
  ),
  Config.option,
);

export const hubSettings = Config.all({
  /** Signs members' sessions. */
  secret: Config.Redacted("BETTER_AUTH_SECRET"),
  /** The hub's public URL, Better Auth's base URL. */
  hubUrl: Config.String("HUB_URL"),
  /** The request header carrying the client's address, for rate limits; unset, Better Auth's own. */
  clientIpHeader: Config.String("CLIENT_IP_HEADER").pipe(Config.option),
  /** The proxies in front of the hub, as IPs or CIDRs, whose entries in a forwarded chain are skipped. */
  trustedProxies: Config.Array(Schema.String, "TRUSTED_PROXIES").pipe(Config.withDefault([])),
  /** Whether Better Auth's rate limits apply; tests turn them off. */
  authRateLimit: Config.Boolean("AUTH_RATE_LIMIT").pipe(Config.withDefault(true)),
  /**
   * How often Runners report their jobs' new events, which decides how far behind a running job's
   * events may be; told to each Runner in the answer to its hello.
   */
  reportIntervalMs: Config.Int("REPORT_INTERVAL_MS").pipe(Config.withDefault(3_000)),
  jobLimits,
  fileStore,
  jobDataRetentionDays,
});
export type HubSettings = Config.Success<typeof hubSettings>;

/** The hub's defaults and maximums for jobs' limits, for its handlers. */
export class JobLimitSettings extends Context.Service<JobLimitSettings, JobLimits>()(
  "hub/JobLimitSettings",
) {}

/** Gives the hub's handlers the settings for jobs' limits in `settings`. */
export function jobLimitSettingsLayer(settings: HubSettings) {
  return Layer.succeed(JobLimitSettings, settings.jobLimits);
}

/** How long after its end the hub prunes a finished job (ADR 0058), or null where it never does. */
export class JobDataRetention extends Context.Service<JobDataRetention, Duration.Duration | null>()(
  "hub/JobDataRetention",
) {}

/**
 * Gives the hub's handlers the retention in `settings`. Unset, a folder keeps 30 days, as a full disk
 * stops every job, and a bucket keeps everything, as it does not fill and a deletion is for good.
 */
export function jobDataRetentionLayer(settings: HubSettings) {
  const days = Option.getOrElse(settings.jobDataRetentionDays, () =>
    settings.fileStore.kind === "folder" ? 30 : 0,
  );
  return Layer.succeed(JobDataRetention, days === 0 ? null : Duration.days(days));
}

/** Better Auth's settings for the hub, apart from its database, which each platform provides. */
export function authSettings(settings: HubSettings): Omit<AuthSettings, "db"> {
  return {
    secret: Redacted.value(settings.secret),
    baseURL: settings.hubUrl,
    ipAddressHeaders: Option.getOrUndefined(Option.map(settings.clientIpHeader, (h) => [h])),
    trustedProxies: [...settings.trustedProxies],
    rateLimit: settings.authRateLimit,
  };
}

/**
 * Reads `config` from `provider`, by default the environment, as Effect's default `Config` source
 * reads it, and throws an error saying what to set when it does not hold. On Workers the
 * environment is the variables and secrets that `nodejs_compat` puts in `process.env`, as it does
 * from the compatibility date 2025-04-01.
 */
export function readConfig<A>(config: Config.Config<A>, provider = ConfigProvider.fromEnv()): A {
  const exit = Effect.runSyncExit(config.parse(provider));
  if (Exit.isSuccess(exit)) return exit.value;
  const detail = Option.match(Cause.findErrorOption(exit.cause), {
    onSome: settingsProblems,
    onNone: () => Cause.pretty(exit.cause),
  });
  throw new Error(`The hub is not configured: ${detail}`);
}

/**
 * What `error`, a missing or malformed setting, finds wrong with the settings, on one line, as the
 * Runner and the CLI report their own: each setting it names, then the problem. Each of the three
 * keeps a copy, as the contract they share has no Effect (ADR 0022).
 */
export function settingsProblems(error: Config.ConfigError): string {
  if (!Schema.isSchemaError(error.cause)) return error.message;
  const { issues } = SchemaIssue.makeFormatterStandardSchemaV1()(error.cause.issue);
  return issues
    .map((issue) => {
      const setting = getDotPath(issue);
      return setting === null ? issue.message : `${setting}: ${issue.message}`;
    })
    .join("; ");
}
