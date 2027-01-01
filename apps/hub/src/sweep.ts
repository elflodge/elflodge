import { Effect } from "effect";

import { sweepUnusedBlobs } from "./blobs.ts";
import { sweepInvitations } from "./invitations.ts";
import { sweepJobDetails, sweepRunnerFiles } from "./jobs.ts";

/**
 * Removes what nothing uses any longer: finished jobs' details once they expire, then unused Blob
 * data, theirs included, expired invitations, and finished jobs' files on their Runners. It reports
 * failures after all of them: a failing query is a defect, which `sandbox` turns into a failure so
 * that the other sweeps still run.
 */
export const sweep = Effect.validate(
  [sweepJobDetails, sweepUnusedBlobs, sweepInvitations, sweepRunnerFiles],
  Effect.sandbox,
  { discard: true },
);
