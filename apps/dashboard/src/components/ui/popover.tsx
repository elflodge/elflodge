import { type ComponentProps } from "@solidjs/web";
import { PopoverContent as SdkPopoverContent } from "@ui-sdk/solid/popover";
import { omit } from "solid-js";

import { cn } from "~/lib/utils";

type PopoverContentProps = Omit<ComponentProps<typeof SdkPopoverContent>, "class"> & {
  class?: string;
};

const PopoverContent = (props: PopoverContentProps) => {
  const others = omit(props, "class", "children");
  return (
    <SdkPopoverContent
      class={cn(
        "flex flex-col gap-2.5 rounded-lg bg-popover p-2.5 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-ending-style:animate-out data-ending-style:fade-out-0 data-ending-style:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 z-50 w-72 origin-(--transform-origin) outline-hidden",
        props.class,
      )}
      {...others}
    >
      {props.children}
    </SdkPopoverContent>
  );
};

export { PopoverContent };
