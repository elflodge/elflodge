import type { ReadableStreamDefaultController } from "node:stream/web";

import type { Context } from "@earendil-works/chord/context";
import type { BinaryReader, ExecutionEnv } from "@earendil-works/pi-durable/env";
import { type Artifact, artifactPathSchema, MAX_ARTIFACTS, MAX_ARTIFACTS_BYTES } from "contract";
import { Effect } from "effect";
import { sumAll } from "effect/Number";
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
        ({ reason }) => new Error(`Delivering ${ARTIFACTS_FOLDER}/${file.path} failed: ${reason}`),
      ),
    ),
  );
  return await Effect.runPromise(upload, { signal: context.abortSignal });
}

/** A file in the `artifacts` folder: its path there, and its size when it was listed. */
interface ListedFile {
  path: string;
  sizeBytes: number;
}

/** The files in the `artifacts` folder and its folders; throws when they cannot all be delivered. */
async function listArtifacts(env: ExecutionEnv, context: Context): Promise<ListedFile[]> {
  // What the agent put there is meant for the caller, also when a `.gitignore` names it. A `.git`
  // folder is never listed.
  const listing = await env.listFiles?.(ARTIFACTS_FOLDER, { gitignore: false }, context);
  if (!listing) throw new Error("The sandbox cannot list files");
  if (!listing.ok) {
    // The agent may have removed the folder the Runner made.
    if (listing.error.code === "not_found") return [];
    throw listing.error;
  }
  const { entries, truncated } = listing.value;
  const found = entries.filter(({ kind }) => kind !== "directory");
  if (truncated || found.length > MAX_ARTIFACTS) throw overLimit();
  const files: ListedFile[] = [];
  for (const { path, kind } of found) {
    const shown = JSON.stringify(`${ARTIFACTS_FOLDER}/${path}`);
    if (kind === "symlink") {
      throw new Error(`${shown} is a symbolic link; put the file itself there`);
    }
    const checked = z.safeParse(artifactPathSchema, path);
    if (!checked.success) {
      throw new Error(`${shown} cannot be delivered: ${z.prettifyError(checked.error)}`);
    }
    const info = await env.fileInfo(`${ARTIFACTS_FOLDER}/${path}`, context);
    if (!info.ok) throw info.error;
    files.push({ path, sizeBytes: info.value.size });
  }
  if (sumAll(files.map(({ sizeBytes }) => sizeBytes)) > MAX_ARTIFACTS_BYTES) throw overLimit();
  return files;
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
  { path, sizeBytes }: ListedFile,
  context: Context,
): Effect.Effect<Artifact, HubRequestFailed> {
  return requestHub(
    async (signal) => {
      const opened = await env.openBinaryReader(
        `${ARTIFACTS_FOLDER}/${path}`,
        { noFollow: true },
        context,
      );
      if (!opened.ok) throw unreadable(opened.error.message);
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
        return { path, ...stored };
      } catch (error) {
        // A file that could not be read breaks off its request, which reports only that.
        throw body.failure() ?? error;
      } finally {
        await opened.value.close(context);
      }
    },
    { notFound: "the job no longer runs on this Runner" },
  );
}

/** A file that could not be read as it was listed, which asking the hub again cannot change. */
function unreadable(reason: string) {
  return new HubRequestFailed({ reason, transient: false });
}

/** The first `sizeBytes` bytes `reader` reads, as a stream, and why reading them failed, if it did. */
function fileStream(reader: BinaryReader, sizeBytes: number, context: Context) {
  let offset = 0;
  let failure: HubRequestFailed | undefined;
  const fail = (controller: ReadableStreamDefaultController, reason: string) => {
    failure = unreadable(reason);
    controller.error(failure);
  };
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (offset === sizeBytes) {
        controller.close();
        return;
      }
      const read = await reader.read(offset, Math.min(READ_BYTES, sizeBytes - offset), context);
      if (!read.ok) {
        fail(controller, read.error.message);
      } else if (read.value.length === 0) {
        fail(controller, "the file changed while it was read");
      } else {
        offset += read.value.length;
        controller.enqueue(new Uint8Array(read.value));
      }
    },
  });
  return { stream, failure: () => failure };
}
