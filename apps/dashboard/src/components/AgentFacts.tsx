import { useQuery } from "@tanstack/solid-query";
import type { BatchAgent } from "contract";
import { Show, createMemo } from "solid-js";

import { offeredAs, useModels } from "../models.ts";
import { orpc } from "../query.ts";
import { ModelAvailability, ModelName } from "./Model.tsx";

/**
 * The model a Batch's jobs run on, how hard it thinks and the Secrets they may use, if any, as
 * facts of a record's list. While
 * jobs of it are `waiting` to start, it also says when no connected Runner offers the model, or no
 * Runner at that level. Nothing until the hub has answered; when it could not give them, the Model
 * fact says so.
 */
export function AgentFacts(props: { batchId: string; waiting?: boolean }) {
  // A Batch keeps the model it was created with, so it is read once and not again.
  const agentRead = useQuery(() =>
    orpc.batches.agent.queryOptions({ input: { id: props.batchId }, staleTime: "static" }),
  );
  const agent = createMemo(() => (agentRead.dataUpdatedAt ? agentRead.data : undefined));
  return (
    <Show
      when={agent()}
      keyed
      fallback={
        // Kept through another read, which clears the error, so the words stay until it answers.
        <Show when={agentRead.errorUpdateCount > 0}>
          <dt>Model</dt>
          <dd>Could not be read</dd>
        </Show>
      }
    >
      {(read) => (
        <>
          <dt>Model</dt>
          <dd>
            <ModelName model={read.model} />
            <Show when={props.waiting}>
              <Availability agent={read} />
            </Show>
          </dd>
          <dt>Thinking</dt>
          <dd>{read.thinkingLevel}</dd>
          <Show when={Object.keys(read.secrets).length > 0}>
            <dt>Secrets</dt>
            <dd class="font-mono wrap-anywhere">
              {Object.entries(read.secrets)
                .map(([variable, name]) => (variable === name ? name : `${name} as ${variable}`))
                .join(", ")}
            </dd>
          </Show>
        </>
      )}
    </Show>
  );
}

/**
 * Read only where it is asked for, and again as often as the Runners while it is: a record whose
 * jobs do not wait needs no list of models, and one whose jobs do shows when a Runner is back.
 */
function Availability(props: { agent: BatchAgent }) {
  const models = useModels(() => true);
  return (
    <Show when={models.held()}>
      {(held) => (
        <span class="block">
          <ModelAvailability
            standing={offeredAs(held().models, props.agent.model)}
            thinkingLevel={props.agent.thinkingLevel}
          />
        </span>
      )}
    </Show>
  );
}
