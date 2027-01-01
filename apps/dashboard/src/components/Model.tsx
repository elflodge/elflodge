import { Link } from "@tanstack/solid-router";
import type { Model } from "contract";
import { Show } from "solid-js";

import { Badge } from "~/components/ui/badge";

import type { OfferedModel } from "../models.ts";

// Apart from the fields that choose a model, so a page that only shows one does not load their list.

/** A model by its ID, with its provider beside it: two providers can offer one ID. */
export function ModelName(props: { model: Model }) {
  return (
    <>
      <span class="font-mono wrap-anywhere">{props.model.modelId}</span>{" "}
      <span class="sid">{props.model.provider}</span>
    </>
  );
}

/**
 * Why jobs on a model would wait, as it stands among those offered (`offeredAs`): no Runner offers
 * it, or none that is connected. Nothing for a model a connected Runner offers.
 */
export function ModelAvailability(props: { standing: OfferedModel | undefined }) {
  return (
    <Show
      when={props.standing}
      keyed
      fallback={<span class="text-destructive">No Runner offers it</span>}
    >
      {(offered) => (
        <Show when={!offered.connected}>
          <span class="text-unknown">Runner not connected</span>
        </Show>
      )}
    </Show>
  );
}

/** A model's availability, and that its jobs can search the web. */
export function ModelStanding(props: { standing: OfferedModel | undefined }) {
  return (
    <>
      <ModelAvailability standing={props.standing} />
      <Show when={props.standing?.webSearch}>
        <Badge variant="outline">Web search</Badge>
      </Show>
    </>
  );
}

/** The sentence that stands where a model would be chosen while the Runners offer none. */
export function NoModels() {
  return (
    <>
      <Link to="/runners">Add a Runner</Link> to choose a model.
    </>
  );
}
