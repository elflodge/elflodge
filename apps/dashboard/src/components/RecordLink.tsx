import { Link } from "@tanstack/solid-router";

import { cn } from "~/lib/utils";

/** Keep the target full size when only the start of the identifier fits. */
export function RecordLink(props: {
  to: "/jobs/$id" | "/batches/$id";
  id: string;
  name?: string;
  class?: string;
}) {
  const name = () => props.name ?? props.id;
  return (
    <Link
      to={props.to}
      params={{ id: props.id }}
      title={name()}
      class={cn("stands-alone max-w-full align-top font-mono", props.class)}
    >
      <span class="truncate">{name()}</span>
    </Link>
  );
}
