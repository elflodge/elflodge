import { type ComponentProps } from "@solidjs/web";

import { cn } from "~/lib/utils";

const Skeleton = (props: ComponentProps<"span">) => (
  <span
    data-slot="skeleton"
    {...props}
    class={cn("block rounded-md bg-muted animate-pulse", props.class)}
  />
);

export { Skeleton };
