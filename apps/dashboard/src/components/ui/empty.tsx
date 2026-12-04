import { type ComponentProps } from "@solidjs/web";

import { cn } from "~/lib/utils";

type EmptyProps = ComponentProps<"div">;

const Empty = (props: EmptyProps) => (
  <div
    data-slot="empty"
    {...props}
    class={cn(
      "gap-4 rounded-xl border-dashed p-6 flex w-full min-w-0 flex-1 flex-col items-center justify-center text-center text-balance",
      props.class,
    )}
  />
);

export { Empty };
