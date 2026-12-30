import type { ReadableStreamDefaultController } from "node:stream/web";

import type { Context } from "@earendil-works/chord/context";
import type { BinaryReader, ExecutionEnv, FileInfo } from "@earendil-works/pi-durable/env";
import { type Artifact, artifactPathSchema, MAX_ARTIFACTS, MAX_ARTIFACTS_BYTES } from "contract";
import { Duration, Effect } from "effect";
import * as z from "zod/mini";

import type { HubHttpClient } from "./agent.ts";
import { HubRequestFailed, requestHub } from "./hub-requests.ts";

// The files a job's agent leaves for the caller, in its Workspace's `artifacts` folder. They are
// uploaded before its output is accepted, so a job that succeeds has delivered them, and an agent
// whose files cannot be delivered hears why while it can still change them (ADR 0055). They are read
// through the job's sandbox, as the agent chose what is there: a link reaches only what the agent
// itself can read.

/** The folder of a job's Workspace whose files are its artifacts. */
export const ARTIFACTS_FOLDER = "artifacts";

/** What the agent is told of the limits, in its instructions and when it passes one. */
export const ARTIFACT_LIMITS = `at most ${MAX_ARTIFACTS} files and ${MAX_ARTIFACTS_BYTES / 1024 / 1024} MiB in all`;

/** How many bytes of a file are read at a time as it is sent. */
const READ_BYTES = 1024 * 1024;

/**
 * Uploads every file in the Workspace's `artifacts` folder for the job `jobId`, and returns them as
 * the hub stored them; none when there is no such folder. Rejects with what the agent is to
 * change, or with why the hub did not take a file.
 */
export async function uploadArtifacts(
  hubHttp: HubHttpClient,
  jobId: string,
  env: ExecutionEnv,
  context: Context,
): Promise<Artifact[]> {
  const files = await listArtifacts(env, context);
  // One at a time, as every job of the Runner may be uploading.
  const upload = Effect.forEach(files, (file) =>
    uploadFile(hubHttp, jobId, env, file, context).pipe(
      Effect.mapError(
        (failed) =>
          new Error(`Delivering ${ARTIFACTS_FOLDER}/${file.path} failed: ${failed.reason}`, {
            cause: failed,
          }),
      ),
    ),
  );
  return await Effect.runPromise(upload, { signal: context.abortSignal });
}

/**
 * The slowest an upload may go before it counts as stalled: a judgement, not a measurement, about
 * half a megabit a second. 100 MiB then takes 27 minutes, within what the Node hub allows a request.
 */
const SLOWEST_BYTES_PER_SECOND = 64 * 1024;

/** A file in the `artifacts` folder: its path there, and its size and time when it was listed. */
interface ListedFile {
  path: string;
  sizeBytes: number;
  mtimeMs: number;
}

/** The files in the `artifacts` folder and its folders; throws when they cannot all be delivered. */
async function listArtifacts(env: ExecutionEnv, context: Context): Promise<ListedFile[]> {
  const files: ListedFile[] = [];
  const folders = [""];
  let totalBytes = 0;
  // Not `env.listFiles`, which is for indexes: it leaves out a `.git` folder and what it cannot read
  // without a word, and the agent would take them for delivered. `listDir` itself still leaves out,
  // unsaid, what is no file, such as a pipe, and an entry whose name is not valid UTF-8, which it
  // takes for one removed meanwhile.
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (const entry of await entriesOf(env, folder, context)) {
      const path = `${folder}${entry.name}`;
      if (entry.kind === "directory") {
        folders.push(`${path}/`);
        continue;
      }
      const shown = JSON.stringify(`${ARTIFACTS_FOLDER}/${path}`);
      if (entry.kind === "symlink") {
        throw new Error(`${shown} is a symbolic link; put the file itself there`);
      }
      const checked = z.safeParse(artifactPathSchema, path);
      if (!checked.success) {
        throw new Error(`${shown} cannot be delivered: ${z.prettifyError(checked.error)}`);
      }
      files.push({ path, sizeBytes: entry.size, mtimeMs: entry.mtimeMs });
      totalBytes += entry.size;
      if (files.length > MAX_ARTIFACTS || totalBytes > MAX_ARTIFACTS_BYTES) throw overLimit();
    }
  }
  return files;
}

/** The entries of `folder`, a path in `artifacts` ending in `/`, or empty for that folder itself. */
async function entriesOf(env: ExecutionEnv, folder: string, context: Context): Promise<FileInfo[]> {
  const listed = await env.listDir(`${ARTIFACTS_FOLDER}/${folder}`, context);
  if (listed.ok) return listed.value;
  // The agent makes the folder only when it has files for the caller. A link to nothing is there,
  // though, and was meant to deliver something.
  if (folder === "") {
    const itself = await env.fileInfo(ARTIFACTS_FOLDER, context);
    if (!itself.ok && itself.error.code === "not_found") return [];
  }
  throw new Error(`Cannot list ${ARTIFACTS_FOLDER}/${folder}: ${listed.error.message}`, {
    cause: listed.error,
  });
}

function overLimit() {
  return new Error(
    `The \`${ARTIFACTS_FOLDER}\` folder may hold ${ARTIFACT_LIMITS}; keep only the files the caller needs`,
  );
}

/** Uploads `file`, read anew for each try and only as it is sent. */
function uploadFile(
  hubHttp: HubHttpClient,
  jobId: string,
  env: ExecutionEnv,
  { path, sizeBytes, mtimeMs }: ListedFile,
  context: Context,
): Effect.Effect<Artifact, HubRequestFailed> {
  return requestHub(
    async (signal) => {
      const opened = await env.openBinaryReader(
        `${ARTIFACTS_FOLDER}/${path}`,
        { noFollow: true },
        context,
      );
      if (!opened.ok) throw unreadable(opened.error.message, opened.error);
      const body = fileStream(opened.value, sizeBytes, context);
      try {
        const stored = await hubHttp.uploadArtifact(
          {
            params: { id: jobId, path },
            headers: { "content-length": sizeBytes },
            body: body.stream,
          },
          { signal },
        );
        // One written to since it was listed may have been sent in part, or as a mix of both.
        const info = await opened.value.info(context);
        if (!info.ok) throw unreadable(info.error.message, info.error);
        if (info.value.size !== sizeBytes || info.value.mtimeMs !== mtimeMs) {
          throw unreadable(CHANGED);
        }
        return { path, ...stored };
      } catch (error) {
        // A file that could not be read breaks off its request, which reports only that.
        throw body.failure() ?? error;
      } finally {
        await opened.value.close(context);
      }
    },
    {
      timeout: Duration.sum(
        Duration.minutes(1),
        Duration.seconds(sizeBytes / SLOWEST_BYTES_PER_SECOND),
      ),
      notFound: "the job no longer runs on this Runner",
    },
  );
}

const CHANGED = "the file changed while it was read; submit again once nothing writes to it";

/** A file that could not be read as it was listed, which asking the hub again cannot change. */
function unreadable(reason: string, cause?: unknown) {
  return new HubRequestFailed({ reason, transient: false, cause });
}

/** The first `sizeBytes` bytes `reader` reads, as a stream, and why reading them failed, if it did. */
function fileStream(reader: BinaryReader, sizeBytes: number, context: Context) {
  let offset = 0;
  let failure: HubRequestFailed | undefined;
  const fail = (controller: ReadableStreamDefaultController, failed: HubRequestFailed) => {
    failure = failed;
    controller.error(failed);
  };
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (offset === sizeBytes) {
        controller.close();
        return;
      }
      const read = await reader.read(offset, Math.min(READ_BYTES, sizeBytes - offset), context);
      if (!read.ok) {
        fail(controller, unreadable(read.error.message, read.error));
      } else if (read.value.length === 0) {
        fail(controller, unreadable(CHANGED));
      } else {
        offset += read.value.length;
        controller.enqueue(new Uint8Array(read.value));
      }
    },
  });
  return { stream, failure: () => failure };
}
