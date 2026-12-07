// Inline SVG icons from Lucide (https://lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors.
import { type ComponentProps } from "@solidjs/web";
import {
  Dialog as SdkDialog,
  DialogTrigger as SdkDialogTrigger,
  DialogClose as SdkDialogClose,
  DialogBackdrop as SdkDialogBackdrop,
  DialogContent as SdkDialogContent,
  DialogTitle as SdkDialogTitle,
  DialogDescription as SdkDialogDescription,
} from "@ui-sdk/solid/dialog";
import { omit, Show, type Component } from "solid-js";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
type DialogProps = ComponentProps<typeof SdkDialog>;
const Dialog: Component<DialogProps> = (props) => <SdkDialog {...props} />;
type DialogTriggerProps = Omit<ComponentProps<typeof SdkDialogTrigger>, "class"> & {
  class?: string;
};
const DialogTrigger = (props: DialogTriggerProps) => <SdkDialogTrigger {...props} />;
type DialogCloseProps = Omit<ComponentProps<typeof SdkDialogClose>, "class"> & {
  class?: string;
};
const DialogClose = (props: DialogCloseProps) => <SdkDialogClose {...props} />;
type DialogOverlayProps = Omit<ComponentProps<typeof SdkDialogBackdrop>, "class"> & {
  class?: string;
};
const DialogOverlay = (props: DialogOverlayProps) => (
  <SdkDialogBackdrop
    {...props}
    class={cn(
      "bg-black/10 supports-backdrop-filter:backdrop-blur-xs fixed inset-0 isolate z-50",
      props.class,
    )}
  />
);
type DialogContentProps<T = unknown> = (Omit<
  ComponentProps<typeof SdkDialogContent<T>>,
  "class"
> & {
  class?: string;
}) & {
  showCloseButton?: boolean;
};
// Without Solid UI's motion: UI SDK keeps a closing part on the page until every animation in it has
// ended, an entrance still running included, and a dialog can hold a one-time key, which must be gone
// from the page once focus is back on its trigger.
const DialogContent = <T,>(props: DialogContentProps<T>) => {
  const others = omit(props, "children", "showCloseButton");
  return (
    <>
      <DialogOverlay />
      <SdkDialogContent<T>
        {...others}
        class={cn(
          "grid max-w-[calc(100%-2rem)] gap-4 rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 sm:max-w-sm max-h-[calc(100dvh-2rem)] overflow-auto fixed top-1/2 left-1/2 z-50 w-full -translate-x-1/2 -translate-y-1/2 outline-none",
          props.class,
        )}
      >
        {(state) => (
          <>
            {typeof props.children === "function" ? props.children(state) : props.children}
            <Show when={props.showCloseButton !== false}>
              <SdkDialogClose
                render={(partProps) => <Button {...partProps} variant="ghost" size="icon-sm" />}

                class="absolute top-2 right-2"
              >
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
                <span class="sr-only">Close</span>
              </SdkDialogClose>
            </Show>
          </>
        )}
      </SdkDialogContent>
    </>
  );
};
type DialogHeaderProps = ComponentProps<"div">;
const DialogHeader = (props: DialogHeaderProps) => (
  <div data-slot="dialog-header" {...props} class={cn("gap-2 flex flex-col", props.class)} />
);
// On a phone the buttons stack in reading order, rather than Solid UI's reversed column, so what is
// above comes first to Tab too, the keeping or cancelling button first. Only the last button, which
// may name a record, shrinks and wraps anywhere inside the dialog; the others keep their words whole.
type DialogFooterProps = (Omit<ComponentProps<"div">, "class"> & {
  class?: string;
}) & {
  showCloseButton?: boolean;
};
const DialogFooter = (props: DialogFooterProps) => {
  const others = omit(props, "children", "showCloseButton");
  return (
    <div
      data-slot="dialog-footer"
      {...others}
      class={cn(
        "-mx-4 -mb-4 rounded-b-xl border-t bg-muted/50 p-4 flex flex-col gap-2 sm:flex-row sm:justify-end *:h-auto *:min-h-8 *:py-1 *:whitespace-normal *:last:min-w-0 *:last:shrink *:last:wrap-anywhere",
        props.class,
      )}
    >
      {props.children}
      <Show when={props.showCloseButton}>
        <SdkDialogClose render={(partProps) => <Button {...partProps} variant="outline" />}>
          Close
        </SdkDialogClose>
      </Show>
    </div>
  );
};
type DialogTitleProps = Omit<ComponentProps<typeof SdkDialogTitle>, "class"> & {
  class?: string;
};
const DialogTitle = (props: DialogTitleProps) => (
  <SdkDialogTitle {...props} class={cn("text-base leading-none font-medium", props.class)} />
);
type DialogDescriptionProps = Omit<ComponentProps<typeof SdkDialogDescription>, "class"> & {
  class?: string;
};
const DialogDescription = (props: DialogDescriptionProps) => (
  <SdkDialogDescription
    {...props}
    class={cn(
      "text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground",
      props.class,
    )}
  />
);
export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogTitle,
  DialogTrigger,
  type DialogCloseProps,
  type DialogContentProps,
  type DialogDescriptionProps,
  type DialogFooterProps,
  type DialogHeaderProps,
  type DialogOverlayProps,
  type DialogProps,
  type DialogTitleProps,
  type DialogTriggerProps,
};
