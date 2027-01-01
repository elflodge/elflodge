import { Effect } from "effect";

import { sweepUnusedBlobs } from "./blobs.ts";
import { FileStore } from "./file-store.ts";
import { sweepInvitations } from "./invitations.ts";
import { archiveJobs, pruneJobs, sweepRunnerFiles } from "./jobs.ts";

/**
 * Removes what nothing uses any longer: the bulky data of old finished jobs, then unused Blob
 * data, theirs included, expired invitations, and finished jobs' files on their Runners. Where files
 * are in a bucket, finished jobs are kept: their input text and events move there from the database.
 * It reports failures after all of them: a failing query is a defect, which `sandbox` turns into a
 * failure so that the other sweeps still run.
 */
export const sweep = Effect.validate(
  [
    FileStore.use(({ unbounded }) => (unbounded ? Effect.void : pruneJobs)),
    sweepUnusedBlobs,
    sweepInvitations,
    sweepRunnerFiles,
    // Last, as it can take all the time a sweep has.
    FileStore.use(({ unbounded }) => (unbounded ? archiveJobs : Effect.void)),
  ],
  Effect.sandbox,
  { discard: true },
);
