import { Effect } from "effect";

import { sweepUnusedBlobs } from "./blobs.ts";
import { sweepInvitations } from "./invitations.ts";

/**
 * Removes unused Blob data and expired invitations, reporting failures after both sweeps: a failing
 * query is a defect, which `sandbox` turns into a failure so that the other sweep still runs.
 */
export const sweepUnusedBlobsAndInvitations = Effect.validate(
  [sweepUnusedBlobs, sweepInvitations],
  Effect.sandbox,
  { discard: true },
);
