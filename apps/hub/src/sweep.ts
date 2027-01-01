import { Effect } from "effect";

import { sweepUnusedBlobs } from "./blobs.ts";
import { sweepInvitations } from "./invitations.ts";
import { sweepExpiredContent, sweepRunnerFiles } from "./jobs.ts";

/**
 * Removes what nothing uses any longer: finished jobs' content once it expires, then unused Blob
 * data, theirs included, expired invitations, and finished jobs' files on their Runners. It reports
 * failures after all of them: a failing query is a defect, which `sandbox` turns into a failure so
 * that the other sweeps still run.
 */
export const sweep = Effect.validate(
  [sweepExpiredContent, sweepUnusedBlobs, sweepInvitations, sweepRunnerFiles],
  Effect.sandbox,
  { discard: true },
);
