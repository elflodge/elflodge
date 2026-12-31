import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import isValidFilename from "valid-filename";
import * as z from "zod/mini";

// What a job is made of, as a caller submits it and as a Runner receives it: the same schemas on
// both sides, so neither can drift from the other.

/**
 * A job's ID, as the API and the Runner protocol carry it: a UUID, so a Runner that names a job's
 * files by it stays inside its jobs directory.
 */
export const jobIdSchema = z.uuid();

/** A job as a call names it. */
export const jobRefSchema = z.strictObject({ id: jobIdSchema.check(z.describe("The job's ID.")) });

/**
 * Text as a job keeps it. JSON can carry a lone UTF-16 surrogate, which is not Unicode text and which
 * neither UTF-8 storage nor canonical JSON accepts, and NUL, which Postgres text cannot hold.
 */
const storableText = (text: string) => text.isWellFormed() && !text.includes("\0");
const textError = "Must be Unicode text without NUL";
export const textSchema = z.string().check(z.refine(storableText, textError));

const checkJsonText = z.superRefine((input: unknown, context) => {
  const path: (string | number)[] = [];
  const refuse = (message: string) =>
    context.addIssue({ code: "custom", message, path: [...path] });

  function visit(value: unknown): boolean {
    if (typeof value === "string" && !storableText(value)) refuse(textError);
    if (value === null || typeof value !== "object") return true;
    // Count the root as one. Use the .NET default of 64 before Chord's recursive JSON check.
    if (path.length === 64) {
      refuse("JSON must not nest more than 64 containers");
      return false;
    }
    for (const [key, child] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
      path.push(key);
      if (typeof key === "string" && !storableText(key)) refuse(textError);
      if (!visit(child)) return false;
      path.pop();
    }
    return true;
  }

  visit(input);
});

/** A JSON value whose keys and strings the Hub's jsonb column can store, up to 64 containers deep. */
export const jsonTextSchema = z.pipe(
  z.unknown().check(checkJsonText),
  // A guard keeps every JSON member of the submitted value, including an own `__proto__` key.
  z.custom<JsonValue, unknown>(isJsonValue, "Expected a JSON value"),
);
export type { JsonValue };

/**
 * How long each run of a job on a Runner may work, in whole seconds: above zero, and no more than a
 * Postgres `integer` holds, where the hub keeps it.
 */
export const runTimeoutSecondsSchema = z.int32().check(z.positive());

/** The most a job's model calls may cost over its whole life, in US dollars: above zero. */
export const modelBudgetUsdSchema = z.number().check(z.positive("Must be above 0"));

/**
 * A model by Pi's names. The provider and the model's ID stay two fields, as an ID can hold any
 * separator that could join them, such as OpenRouter's `openrouter/free`.
 */
export const modelSchema = z.object({
  provider: textSchema.check(
    z.minLength(1),
    z.describe("The model's provider, as Pi names it, such as `openrouter`."),
  ),
  modelId: textSchema.check(
    z.minLength(1),
    z.describe("The model's ID at that provider, as Pi names it, such as `openrouter/free`."),
  ),
});
export type Model = z.infer<typeof modelSchema>;

/** How hard a model thinks before it answers: Pi's own levels, from its list. */
export const thinkingLevelSchema = z.enum(MODEL_THINKING_LEVELS);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;

/**
 * The level for a model named without one: what Pi's coding agent starts on, whose own constant it
 * does not export.
 */
export const DEFAULT_THINKING_LEVEL = "medium" satisfies ThinkingLevel;

/** What a job's model calls run on: a model, and how hard it thinks. */
export const modelSettingsSchema = z.extend(modelSchema, { thinkingLevel: thinkingLevelSchema });
export type ModelSettings = z.infer<typeof modelSettingsSchema>;

/** The models a Runner offers: each provider's model IDs, by the provider's name. */
export const availableModelsSchema = z.record(
  modelSchema.shape.provider,
  z.array(modelSchema.shape.modelId),
);
export type AvailableModels = z.infer<typeof availableModelsSchema>;

/** File systems limit a file name to 255 bytes of UTF-8; `valid-filename` counts UTF-16 units. */
const MAX_NAME_BYTES = 255;

/** Linux's `PATH_MAX`, in bytes, the most a path under `inputs/` may take. */
const MAX_PATH_BYTES = 4096;

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * An Input file's path in the job's `inputs` folder: file names, valid wherever a Runner writes
 * them, separated by `/`, such as `invoice.pdf` or `claims/42/photo.jpg`. Relative, so neither a
 * leading `/`, an empty name, `.` nor `..` (which `valid-filename` refuses) can leave the folder.
 */
export const filePathSchema = textSchema.check(
  z.refine(
    (path) =>
      utf8Length(path) <= MAX_PATH_BYTES &&
      path.split("/").every((name) => isValidFilename(name) && utf8Length(name) <= MAX_NAME_BYTES),
    `Must be a relative path of file names valid on Linux, macOS and Windows, separated by \`/\`, each of at most ${MAX_NAME_BYTES} bytes, of at most ${MAX_PATH_BYTES} bytes in all`,
  ),
);

/** Each path that `path` lies in, nearest last: `a` and `a/b` for `a/b/c`. */
function foldersOf(path: string): string[] {
  const names = path.split("/");
  return names.slice(1).map((_, index) => names.slice(0, index + 1).join("/"));
}

/** The most bytes an Input file may hold, as one upload's request carries it whole. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/**
 * Stored content's identity: `sha256:` and the SHA-256 of its bytes as lowercase hex, the algorithm
 * written in the value, as OCI's digests and Git LFS's pointers write it.
 */
export const digestSchema = z
  .string()
  .check(z.regex(/^sha256:[0-9a-f]{64}$/, "Must be `sha256:` and 64 lowercase hexadecimal digits"));

/** How many bytes a file holds: at most `MAX_FILE_BYTES`, refused in the unit a person reads. */
export const fileSizeBytesSchema = z
  .int()
  .check(
    z.nonnegative(),
    z.maximum(MAX_FILE_BYTES, `Must be at most ${MAX_FILE_BYTES / 1024 / 1024} MiB`),
  );

/** Stored content as a caller names it: its digest and its size in bytes. */
export const blobRefSchema = z.object({
  digest: digestSchema.check(z.describe("The content's digest, such as `sha256:9f86d0…`.")),
  sizeBytes: fileSizeBytesSchema.check(z.describe("The content's size in bytes.")),
});
/** `blobRefSchema` in a request, which refuses fields it does not define (ADR 0010). */
export const strictBlobRefSchema = z.strictObject(blobRefSchema.shape);

/**
 * An Input file: its path in the job's `inputs` folder and the stored content it holds, named by
 * digest and size, as uploaded before the job.
 */
export const inputFileSchema = z.extend(strictBlobRefSchema, { path: filePathSchema });

/**
 * The most files a job may leave as artifacts: every read of the job lists them all. As many as
 * one check of stored Blobs names (`MAX_FILES_PER_CHECK`), not a measured limit; an agent with more
 * can put them in an archive.
 */
export const MAX_ARTIFACTS = 1000;

/** The most bytes a job's artifacts may hold together: one of them may be as large as an Input file. */
export const MAX_ARTIFACTS_BYTES = MAX_FILE_BYTES;

/** The most bytes of an artifact's path, which the hub indexes. */
const MAX_ARTIFACT_PATH_BYTES = 1024;

/** An artifact's path in the job's `artifacts` folder, as an Input file's in `inputs`, but shorter. */
export const artifactPathSchema = filePathSchema.check(
  z.refine(
    (path) => utf8Length(path) <= MAX_ARTIFACT_PATH_BYTES,
    `Must be at most ${MAX_ARTIFACT_PATH_BYTES} bytes`,
  ),
);

/** An artifact: its path in the job's `artifacts` folder and the stored content it holds. */
export const artifactSchema = z.extend(blobRefSchema, { path: artifactPathSchema });
export type Artifact = z.infer<typeof artifactSchema>;

/** A file's bytes, as a stream or a `Blob`. Its JSON Schema is a file's, of no media type. */
export const fileBodySchema = z
  .union([z.instanceof(ReadableStream<Uint8Array>), z.instanceof(Blob)])
  .check(z.meta({ type: "string", format: "binary" }));

/**
 * An upload's request: the file's size, and its bytes as a stream, as a program reading a file sends
 * them, or a `Blob`, such as a `File`, as a browser sends them: the browser knows a `Blob`'s size and
 * sends the `Content-Length` the hub requires. The hub reads either as a stream, which oRPC hands
 * over without reading it first.
 */
export const uploadRequestShape = {
  headers: z.object({
    // Coerced from the header's text by the hub's coercion plugin. A browser sends its own,
    // from a `Blob` body, and drops one its caller sets.
    "content-length": fileSizeBytesSchema.check(z.describe("The file's size in bytes.")),
  }),
  body: fileBodySchema.check(
    z.meta({ type: "string", format: "binary", contentMediaType: "application/octet-stream" }),
  ),
};

/**
 * A reader of a list's texts at the member `key`: of each item that has one, the text with the
 * item's index, in the list's order. Its schema is built once, here, as a check reads every list.
 */
function indexedTextsAt(key: string) {
  const withKey = z.object({ [key]: z.string() });
  return (items: readonly unknown[]) =>
    items.flatMap((item, index) => {
      const read = z.safeParse(withKey, item);
      const text = read.success ? read.data[key] : undefined;
      return text === undefined ? [] : [{ index, text }];
    });
}

// Zod skips a refinement once another part of the list failed to parse. The checks of a list's
// members read only the values they can, so they run on any list, and their problems are answered
// with the list's others. Zod hands them the list as parsed so far, malformed items included.
const isList = ({ value }: { value: unknown }) => Array.isArray(value);

/**
 * Refuses each item of a list whose member `key` another item has, the first one included, as not
 * unique in `place`, in the list's order among themselves; Zod reports them after the items' own
 * problems, as it runs a list's checks after its items'. The words name the repeated value and no
 * index: the pointer already says where, and callers count items differently (the CLI's "job N"
 * counts from 1), so an index would point some of them at the wrong item; without one, each place
 * is told. Each issue's `params.repeats` names `key`, for a client that runs this check itself to
 * tell a repeat by it rather than by its words; the hub's answers carry the pointer and the words
 * only.
 */
export function uniqueBy<Item>(key: keyof Item & string, place: string) {
  const textsOf = indexedTextsAt(key);
  return z.superRefine(
    (items: readonly Item[], context) => {
      const given = textsOf(items);
      const uses = Map.groupBy(given, ({ text }) => text);
      for (const { index, text } of given) {
        if ((uses.get(text)?.length ?? 0) < 2) continue;
        context.addIssue({
          code: "custom",
          message: `Must be unique in ${place}: ${JSON.stringify(text)} is given more than once`,
          path: [index, key],
          input: text,
          params: { repeats: key },
        });
      }
    },
    { when: isList },
  );
}

const pathsOf = indexedTextsAt("path");

/**
 * Files written into the job's `inputs` folder before its agent starts, as sandbox APIs take them: a
 * list of paths and contents, so a path, folders included, is a value rather than a key. No two may
 * collide, as the same path or as a file and a folder.
 */
export const inputFilesSchema = z.array(inputFileSchema).check(
  uniqueBy<z.infer<typeof inputFileSchema>>("path", "the job"),
  // A problem for each folder of a path that is given as a file, so one answer names them all.
  z.superRefine(
    (files: readonly unknown[], context) => {
      const given = pathsOf(files);
      const paths = new Set(given.map(({ text }) => text));
      for (const { index, text } of given) {
        for (const folder of foldersOf(text).filter((name) => paths.has(name))) {
          context.addIssue({
            code: "custom",
            message: `Must not be in ${JSON.stringify(folder)}, which is given as a file in the job`,
            path: [index, "path"],
            input: text,
          });
        }
      }
    },
    { when: isList },
  ),
);

/**
 * An Input file as the hub lists it to a Runner: its path, the digest and size of its original
 * bytes, which the Runner checks what it downloads against, and how many original bytes each of its
 * chunks holds but the last, which holds the rest. The hub compresses each chunk as one zstd frame,
 * and the Runner downloads a file a chunk at a time, so chunk `n` starts at byte `n * chunkBytes`.
 * The hub stores each file with the chunk size it chose then, so it can choose another for new files.
 */
export const listedInputFileSchema = z.object({
  path: filePathSchema,
  digest: digestSchema,
  originalSizeBytes: z.int().check(z.nonnegative()),
  chunkBytes: z.int32().check(z.positive()),
});
export type ListedInputFile = z.infer<typeof listedInputFileSchema>;

/**
 * The output a job must produce: a JSON Schema (2020-12 unless `$schema` says otherwise) describing
 * a single value, not a list, and referring to nothing outside itself.
 */
export const outputContractSchema = z.object({ schema: z.record(z.string(), z.unknown()) });
export type OutputContract = z.infer<typeof outputContractSchema>;
/** `outputContractSchema` in a request, which refuses fields it does not define (ADR 0010). */
export const strictOutputContractSchema = z.strictObject(outputContractSchema.shape);

/** What one job gives its Batch's agent to work on: the agent's first input, after its instructions. */
export const inputSchema = textSchema.check(z.minLength(1));

/** What an agent is told beside the Runner's own instructions, before any job's input. */
export const instructionsSchema = textSchema.check(z.minLength(1));

/**
 * A caller's own ID for a job: adding it again with the same content returns the one already
 * accepted, and with other content is refused.
 */
export const customIdSchema = textSchema.check(z.minLength(1), z.maxLength(255));

/** The longest Batch ID. */
export const MAX_BATCH_ID_LENGTH = 100;

// Shared with the dashboard's HTML pattern, which uses the Unicode sets flag.
export const BATCH_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_\-]*$/v;

/**
 * A Batch's ID, which names it in paths: 1 to 100 letters, digits, `_` and `-`, not beginning with
 * `-`, all of which a URL path carries as they are. Compared exactly, so `Invoices` and `invoices`
 * are two Batches. The syntax is Cloudflare Workflows' for an instance ID (ADR 0036).
 */
export const batchIdSchema = z
  .string()
  .check(
    z.minLength(1),
    z.maxLength(MAX_BATCH_ID_LENGTH),
    z.regex(BATCH_ID_PATTERN, "Must be letters, digits, `_` and `-`, not beginning with `-`"),
  );

/** The longest name a label key has after its optional prefix, as in Kubernetes. */
export const MAX_LABEL_NAME_LENGTH = 63;

// Shared with the dashboard input, whose HTML pattern uses Unicode sets. The name's first and last
// characters are outside its repeated middle.
export const LABEL_KEY_PATTERN = new RegExp(
  String.raw`^(?:(?=.{1,253}\/)[a-z0-9](?:[\-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[\-a-z0-9]*[a-z0-9])?)*\/)?[A-Za-z0-9](?:[\-_.A-Za-z0-9]{0,${MAX_LABEL_NAME_LENGTH - 2}}[A-Za-z0-9])?$`,
  "v",
);

/**
 * A label's key, in Kubernetes's syntax, so it reads as one parameter of a list's
 * `labels[key]=value` filter: a name of at most 63 characters, beginning and ending with a letter or
 * digit, with `-`, `_` and `.` between, optionally behind a DNS subdomain prefix and `/`, such as
 * `customer` or `example.com/team`.
 */
export const labelKeySchema = z
  .string()
  .check(
    z.regex(
      LABEL_KEY_PATTERN,
      `Must be a name of at most ${MAX_LABEL_NAME_LENGTH} letters, digits, \`-\`, \`_\` and \`.\`, beginning and ending with a letter or digit, optionally behind a DNS subdomain and \`/\``,
    ),
  );

/**
 * A label's value: any Unicode text of at most 256 characters, which Zod counts as code points, kept
 * exactly as given, without trimming, case folding or normalization.
 */
export const labelValueSchema = textSchema.check(z.maxLength(256));

/** The most labels a job carries, its Batch's included. */
export const MAX_LABELS = 64;

/**
 * A job's labels, by key: what it is for, to find it, group it and attribute its cost by. The limit
 * is a refinement, which JSON Schema cannot carry, so `maxProperties` states it there.
 */
export const labelsSchema = z.record(labelKeySchema, labelValueSchema).check(
  z.refine(
    (labels) => Object.keys(labels).length <= MAX_LABELS,
    `Must have at most ${MAX_LABELS} labels`,
  ),
  z.meta({ maxProperties: MAX_LABELS }),
);
export type Labels = z.infer<typeof labelsSchema>;
