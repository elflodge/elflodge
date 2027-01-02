import { noop, useQuery, type QueryClient } from "@tanstack/solid-query";
import { createMemo, deep, latest } from "solid-js";

import { orpc } from "./query.ts";

// Apart from the agent's fields, as the hub's limits are: a route's loader starts this read.

/** Starts reading the Organization's Secrets from a route's loader, without awaiting them. */
export function preloadSecrets(context: { member?: unknown; queryClient: QueryClient }) {
  if (context.member)
    void context.queryClient
      .query(orpc.secrets.list.queryOptions({ staleTime: "static" }))
      .catch(noop);
}

/** The Organization's Secrets as last read, kept through a failed background read, and the read. */
export function useSecrets() {
  const read = useQuery(() => orpc.secrets.list.queryOptions());
  // Through `latest`, as `useJobLimits` explains.
  const held = createMemo(() => (read.dataUpdatedAt ? latest(() => deep(read.data)) : undefined));
  return { held, query: read };
}
