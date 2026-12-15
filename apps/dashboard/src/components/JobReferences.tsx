import { Circle } from "@lucide/solid";
import { Link } from "@tanstack/solid-router";
import type { Job, Submitter } from "contract";
import { Show } from "solid-js";

/** What names a job in its link, heading and title: its Custom ID unless blank, else its ID. */
export function jobName(job: Pick<Job, "id" | "customId">) {
  return job.customId?.trim() ? job.customId : job.id;
}

export function submitterName(submitter: Submitter) {
  return submitter.name || "Unnamed";
}

export function JobSubmitter(props: { submitter: Submitter; inList?: boolean }) {
  return (
    <>
      <span
        title={props.inList ? submitterName(props.submitter) : undefined}
        class={{
          "font-mono": props.submitter.kind === "key" && !!props.submitter.name,
          "text-muted-foreground": props.submitter.kind === "key" && !props.submitter.name,
        }}
      >
        {submitterName(props.submitter)}
      </span>{" "}
      <span class="unit">{props.submitter.kind}</span>
    </>
  );
}

/** A Runner's name and short ID, with its connection state when the read gives one. */
export function RunnerReference(props: {
  /** Missing only while a `Show` that tests an optional Runner takes this away. */
  runner: { id: string; name?: string | undefined; connected?: boolean } | undefined;
  shortId: string | undefined;
  linked?: boolean;
}) {
  return (
    // Keep the ID and connection state visible when Jobs truncates the name.
    // Linked names in Usage and the job facts can wrap in full.
    <span class="inline-flex max-w-full items-baseline gap-1 has-[a]:flex-wrap">
      <Show when={props.runner?.name !== undefined} fallback="A Runner since removed">
        <Show
          when={props.linked}
          fallback={
            <span class="cut font-mono" title={props.runner?.name}>
              {props.runner?.name}
            </span>
          }
        >
          <Link class="font-mono stands-alone" to="/runners" hash={props.runner?.id}>
            {props.runner?.name}
          </Link>
        </Show>
      </Show>
      <span class="sid shrink-0" title={props.runner?.id}>
        {props.shortId}
      </span>
      <Show when={props.runner?.connected !== undefined}>
        <Circle
          class={
            props.runner?.connected
              ? "self-center fill-current text-success"
              : "self-center text-unknown"
          }
        />
        <span class="sr-only">{props.runner?.connected ? "connected" : "not connected"}</span>
      </Show>
    </span>
  );
}
