import { noop, useQuery, type QueryClient } from "@tanstack/solid-query";
import { type Model, type Models, modelSchema } from "contract";
import { createMemo, latest, snapshot } from "solid-js";
import * as z from "zod/mini";

import { REFRESH_INTERVAL_MS, orpc } from "./query.ts";

// Apart from the fields that choose a model: a route's loader is in the code every page loads, which
// would otherwise carry the fields and their list with it.

/** A model as `GET /models` lists it. */
export type OfferedModel = Models["models"][number];

/**
 * Starts reading the models from a route's loader. Not awaited: a form can be sent on the default
 * model without them.
 */
export function preloadModels(context: { member?: unknown; queryClient: QueryClient }) {
  if (context.member)
    void context.queryClient
      .query(orpc.models.list.queryOptions({ staleTime: "static" }))
      .catch(noop);
}

/**
 * The models the Runners offer and the Organization's default, as last read, kept through a failed
 * background read, and the read itself, for its failure. While `poll` holds, they are read again as
 * often as the Runners are.
 */
export function useModels(poll: () => boolean = () => false) {
  const read = useQuery(() =>
    orpc.models.list.queryOptions({ refetchInterval: poll() && REFRESH_INTERVAL_MS }),
  );
  // `snapshot` where other reads take `deep`: a Runner can offer hundreds of models, and `deep`
  // tracks every field of each one in this computation, thousands of sources, which Solid reports
  // as `HUGE_FAN_IN`. A read that lands changes `dataUpdatedAt`, so a plain copy stays current.
  const held = createMemo(() =>
    read.dataUpdatedAt ? latest(() => snapshot(read.data)) : undefined,
  );
  return { held, query: read };
}

export function isSameModel(a: Model, b: Model) {
  return a.provider === b.provider && a.modelId === b.modelId;
}

/** `model` as it stands among the `offered`, or undefined when no Runner offers it. */
export function offeredAs(offered: readonly OfferedModel[], model: Model) {
  return offered.find((each) => isSameModel(each, model));
}

/**
 * A model as the text a form control holds, which the contract's schema reads back. Text that is not
 * a model's, such as none, fails to decode.
 */
export const modelText = z.codec(z.string(), modelSchema, {
  decode: (text, context) => {
    try {
      return JSON.parse(text);
    } catch {
      context.issues.push({ code: "invalid_format", format: "json", input: text });
      return z.NEVER;
    }
  },
  encode: (model) => JSON.stringify(model),
});
