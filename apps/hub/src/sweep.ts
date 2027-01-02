import { Effect } from "effect";

import { sweepUnusedBlobs } from "./blobs.ts";
import type { Db } from "./db/database.ts";
import type { FileStore } from "./file-store.ts";
import { sweepInvitations } from "./invitations.ts";
import { archiveJobs, pruneJobs, sweepRunnerFiles } from "./jobs.ts";
import type { JobDataRetention } from "./settings.ts";

/**
 * Removes what nothing uses any longer: the bulky data of old finished jobs, then unused Blob
 * data, theirs included, expired invitations, and finished jobs' files on their Runners. Where files
 * are in a bucket, closed jobs' input text and events then move there from the database.
 * It reports failures after all of them: a failing query is a defect, which `sandbox` turns into a
 * failure so that the other sweeps still run.
 */
export const sweep = Effect.validate(
  [
    pruneJobs,
    sweepUnusedBlobs,
    sweepInvitations,
    sweepRunnerFiles,
    // Last, as it can take all the time a sweep has. Cloudflare stops a Cron Trigger after 15 minutes:
    // the job then being archived stays as it was for the next sweep.
    archiveJobs,
  ],
  // Typed, as inference takes the services of the first step for those of all.
  (step: Effect.Effect<void, unknown, Db | FileStore | JobDataRetention>) => Effect.sandbox(step),
  { discard: true },
);
