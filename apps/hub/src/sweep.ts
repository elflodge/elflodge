import { Boolean, Effect } from "effect";

import { sweepUnusedBlobs } from "./blobs.ts";
import { sweepInvitations } from "./invitations.ts";
import { archiveJobs, hubPrunes, pruneJobs, sweepRunnerFiles } from "./jobs.ts";

/**
 * Removes what nothing uses any longer: the bulky data of old finished jobs, then unused Blob
 * data, theirs included, expired invitations, and finished jobs' files on their Runners. Where files
 * are in a bucket, finished jobs are kept: their input text and events move there from the database.
 * It reports failures after all of them: a failing query is a defect, which `sandbox` turns into a
 * failure so that the other sweeps still run.
 */
export const sweep = Effect.validate(
  [
    Effect.when(pruneJobs, hubPrunes),
    sweepUnusedBlobs,
    sweepInvitations,
    sweepRunnerFiles,
    // Last, as it can take all the time a sweep has. Cloudflare stops a Cron Trigger after 15 minutes:
    // the job then being archived stays as it was for the next sweep.
    Effect.when(archiveJobs, Effect.map(hubPrunes, Boolean.not)),
  ],
  Effect.sandbox,
  { discard: true },
);
