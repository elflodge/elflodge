import { Effect } from "effect";

import { sweepUnusedBlobs } from "./blobs.ts";
import { sweepInvitations } from "./invitations.ts";
import { pruneJobs, sweepRunnerFiles } from "./jobs.ts";

/**
 * Removes what nothing uses any longer: the bulky data of old finished jobs, then unused Blob
 * data, theirs included, expired invitations, and finished jobs' files on their Runners. It reports
 * failures after all of them: a failing query is a defect, which `sandbox` turns into a failure so
 * that the other sweeps still run.
 */
export const sweep = Effect.validate(
  [pruneJobs, sweepUnusedBlobs, sweepInvitations, sweepRunnerFiles],
  Effect.sandbox,
  { discard: true },
);
