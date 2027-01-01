import { Effect } from "effect";

import { sweepUnusedBlobs } from "./blobs.ts";
import { sweepInvitations } from "./invitations.ts";
import { sweepRunnerFiles } from "./jobs.ts";

/**
 * Removes what nothing uses any longer: unused Blob data, expired invitations, and finished jobs'
 * files on their Runners. It reports failures after all of them: a failing query is a defect, which
 * `sandbox` turns into a failure so that the other sweeps still run.
 */
export const sweep = Effect.validate(
  [sweepUnusedBlobs, sweepInvitations, sweepRunnerFiles],
  Effect.sandbox,
  { discard: true },
);
