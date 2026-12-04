import { type ComponentProps } from "@solidjs/web";
import {
  AlertDialogBackdrop as SdkAlertDialogBackdrop,
  AlertDialogContent as SdkAlertDialogContent,
  AlertDialogTitle as SdkAlertDialogTitle,
} from "@ui-sdk/solid/alert-dialog";
import { omit } from "solid-js";

import { cn } from "~/lib/utils";

type AlertDialogOverlayProps = Omit<ComponentProps<typeof SdkAlertDialogBackdrop>, "class"> & {
  class?: string;
};
const AlertDialogOverlay = (props: AlertDialogOverlayProps) => (
  <SdkAlertDialogBackdrop
    {...props}
    class={cn(
      "bg-black/10 duration-100 data-ending-style:animate-out data-ending-style:fade-out-0 data-ending-style:fill-mode-forwards supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 fixed inset-0 isolate z-50",
      props.class,
    )}
  />
);
type AlertDialogContentProps<T = unknown> = (Omit<
  ComponentProps<typeof SdkAlertDialogContent<T>>,
  "class"
> & {
  class?: string;
}) & {
  size?: "default" | "sm";
};
const AlertDialogContent = <T,>(props: AlertDialogContentProps<T>) => {
  const others = omit(props, "size");
  return (
    <>
      <AlertDialogOverlay />
      <SdkAlertDialogContent<T>
        data-size={props.size ?? "default"}
        {...others}
        class={cn(
          "group/alert-dialog-content gap-4 rounded-xl bg-popover p-4 text-popover-foreground ring-1 ring-foreground/10 duration-100 data-ending-style:animate-out data-ending-style:fade-out-0 data-ending-style:fill-mode-forwards data-ending-style:zoom-out-95 data-[size=default]:max-w-xs data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 max-h-[calc(100dvh-2rem)] overflow-auto fixed top-1/2 left-1/2 z-50 grid w-full -translate-x-1/2 -translate-y-1/2 outline-none",
          props.class,
        )}
      />
    </>
  );
};
type AlertDialogFooterProps = ComponentProps<"div">;
const AlertDialogFooter = (props: AlertDialogFooterProps) => (
  <div
    data-slot="alert-dialog-footer"
    {...props}
    class={cn(
      "-mx-4 -mb-4 rounded-b-xl border-t bg-muted/50 p-4 flex flex-col-reverse gap-2 group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:justify-end",
      props.class,
    )}
  />
);
type AlertDialogTitleProps = Omit<ComponentProps<typeof SdkAlertDialogTitle>, "class"> & {
  class?: string;
};
const AlertDialogTitle = (props: AlertDialogTitleProps) => (
  <SdkAlertDialogTitle
    {...props}
    class={cn(
      "text-base font-medium sm:group-data-[size=default]/alert-dialog-content:group-has-data-[slot=alert-dialog-media]/alert-dialog-content:col-start-2",
      props.class,
    )}
  />
);
export { AlertDialogContent, AlertDialogFooter, AlertDialogTitle };
