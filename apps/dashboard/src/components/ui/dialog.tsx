import { type ComponentProps } from "@solidjs/web";
import {
  DialogBackdrop as SdkDialogBackdrop,
  DialogContent as SdkDialogContent,
  DialogTitle as SdkDialogTitle,
} from "@ui-sdk/solid/dialog";
import { omit } from "solid-js";

import { cn } from "~/lib/utils";

const DialogOverlay = () => (
  <SdkDialogBackdrop class="bg-black/10 supports-backdrop-filter:backdrop-blur-xs fixed inset-0 isolate z-50" />
);

type DialogContentProps<T = unknown> = Omit<ComponentProps<typeof SdkDialogContent<T>>, "class"> & {
  class?: string;
};

// Without Solid UI's motion: UI SDK keeps a closing part on the page until every animation in it has
// ended, an entrance still running included, and a dialog can hold a one-time key, which must be gone
// from the page once focus is back on its trigger.
const DialogContent = <T,>(props: DialogContentProps<T>) => {
  const others = omit(props, "class");
  return (
    <>
      <DialogOverlay />
      <SdkDialogContent<T>
        {...others}
        class={cn(
          "grid max-w-[calc(100%-2rem)] gap-4 rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 sm:max-w-sm max-h-[calc(100dvh-2rem)] overflow-auto fixed top-1/2 left-1/2 z-50 w-full -translate-x-1/2 -translate-y-1/2 outline-none",
          props.class,
        )}
      />
    </>
  );
};

// On a phone the buttons stack in reading order, rather than Solid UI's reversed column, so what is
// above comes first to Tab too, the keeping or cancelling button first. Only the last button, which
// may name a record, shrinks and wraps anywhere inside the dialog; the others keep their words whole.
const DialogFooter = (props: ComponentProps<"div">) => (
  <div
    data-slot="dialog-footer"
    {...props}
    class={cn(
      "-mx-4 -mb-4 rounded-b-xl border-t bg-muted/50 p-4 flex flex-col gap-2 sm:flex-row sm:justify-end *:h-auto *:min-h-8 *:py-1 *:whitespace-normal *:last:min-w-0 *:last:shrink *:last:wrap-anywhere",
      props.class,
    )}
  />
);

type DialogTitleProps = Omit<ComponentProps<typeof SdkDialogTitle>, "class"> & {
  class?: string;
};

const DialogTitle = (props: DialogTitleProps) => (
  <SdkDialogTitle {...props} class={cn("text-base leading-none font-medium", props.class)} />
);

export { DialogContent, DialogFooter, DialogTitle };
