import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";

import type { ListedInputFile } from "contract";
import { Data, Effect } from "effect";
import ensureError from "ensure-error";

import { type AgentSettings, type HubHttpClient, jobPaths } from "./agent.ts";
import { HubRequestFailed, requestHub, transferTimeout } from "./hub-requests.ts";

// A job's Input files reach its Workspace apart from the hub's answers, which only name them: the
// Runner downloads each, writing its bytes as they arrive, and checks the whole file's size and
// SHA-256 before moving it into `inputs/`.

/** A job's Input file that could not be downloaded, naming the file and why. */
export class InputFileFailed extends Data.TaggedError("InputFileFailed")<{ message: string }> {}

/**
 * Downloads the job `jobId`'s Input files `files` from the hub into its Workspace's `inputs/`,
 * through a temporary file each in its folder's `downloads/`. A file whose download ends in other
 * bytes than the hub listed is downloaded once more, in case it was the transfer; a second
 * mismatch, a file the hub no longer has, or a hub that keeps not answering for minutes fails with
 * `InputFileFailed`.
 */
export function downloadInputFiles(
  { hubHttp, fileSystem, jobsDir }: Pick<AgentSettings, "hubHttp" | "fileSystem" | "jobsDir">,
  jobId: string,
  files: readonly ListedInputFile[],
): Effect.Effect<void, InputFileFailed> {
  const paths = jobPaths(jobsDir, jobId);
  const { downloads } = paths;
  const inputs = path.resolve(paths.workspace, "inputs");
  return Effect.gen(function* () {
    yield* fileSystem.makeDirectory(downloads, { recursive: true });
    yield* fileSystem.makeDirectory(inputs, { recursive: true });
    for (const [index, file] of files.entries()) {
      // The contract checks each path as the run reaches the Runner (`filePathSchema`): relative,
      // without `.` or `..`. Checked again here, where it becomes a place to write.
      const target = path.resolve(inputs, file.path);
      if (!target.startsWith(`${inputs}${path.sep}`)) {
        yield* Effect.fail(
          new InputFileFailed({ message: `The Input file ${file.path} is not inside \`inputs\`` }),
        );
      }
      // By position, as a path's folders do not exist in `downloads/`.
      const temporary = path.join(downloads, String(index));
      yield* downloadFile(hubHttp, jobId, file, temporary).pipe(
        Effect.retry({ times: 1, while: (error) => error instanceof Mismatch }),
        Effect.catchTag("Mismatch", (mismatch) =>
          Effect.fail(new InputFileFailed({ message: inputFileMessage(file, mismatch.reason) })),
        ),
      );
      yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
      yield* fileSystem.rename(temporary, target);
    }
    yield* fileSystem.remove(downloads, { recursive: true });
  }).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.fail(
        new InputFileFailed({ message: `Writing the Input files failed: ${error.message}` }),
      ),
    ),
  );
}

/** Why downloading `file` failed, naming it. */
function inputFileMessage(file: ListedInputFile, reason: string): string {
  return `Downloading the Input file ${file.path} failed: ${reason}`;
}

/** Bytes that were not those the hub listed, as the hub's checks or the transfer changed them. */
class Mismatch extends Data.TaggedError("Mismatch")<{ reason: string }> {}

/**
 * Downloads `file` into `temporary`, from its start each time the hub is asked again, and checks its
 * size and SHA-256.
 */
function downloadFile(
  hubHttp: HubHttpClient,
  jobId: string,
  file: ListedInputFile,
  temporary: string,
) {
  return requestHub(
    async (signal) => {
      const { body } = await hubHttp.downloadInputFile({ id: jobId, path: file.path }, { signal });
      const hash = createHash("sha256");
      let sizeBytes = 0;
      const out = await open(temporary, "w").catch(unwritable);
      try {
        for await (const bytes of body instanceof Blob ? body.stream() : body) {
          sizeBytes += bytes.byteLength;
          // Rather than filling the disk with more than was listed.
          if (sizeBytes > file.originalSizeBytes) break;
          hash.update(bytes);
          await out.writeFile(bytes).catch(unwritable);
        }
      } finally {
        await out.close();
      }
      return { sizeBytes, digest: `sha256:${hash.digest("hex")}` };
    },
    {
      timeout: transferTimeout(file.originalSizeBytes),
      notFound: "it is not on the hub, or the job is no longer placed on this Runner",
    },
  ).pipe(
    Effect.catchTag("HubRequestFailed", ({ reason }) =>
      Effect.fail(new InputFileFailed({ message: inputFileMessage(file, reason) })),
    ),
    Effect.filterOrFail(
      (received) =>
        received.sizeBytes === file.originalSizeBytes && received.digest === file.digest,
      (received) =>
        new Mismatch({
          reason:
            received.sizeBytes === file.originalSizeBytes
              ? `its digest is ${received.digest}, not ${file.digest} as listed`
              : `it does not hold the ${file.originalSizeBytes} bytes listed`,
        }),
    ),
  );
}

/** A file that could not be written here, which asking the hub again cannot change. */
function unwritable(cause: unknown): never {
  throw new HubRequestFailed({
    reason: `it could not be written: ${ensureError(cause).message}`,
    transient: false,
    cause,
  });
}
