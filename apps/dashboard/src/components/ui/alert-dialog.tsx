import { type ComponentProps } from "@solidjs/web";
import {
  AlertDialogBackdrop as SdkAlertDialogBackdrop,
  AlertDialogContent as SdkAlertDialogContent,
  AlertDialogTitle as SdkAlertDialogTitle,
  AlertDialogClose as SdkAlertDialogClose,
} from "@ui-sdk/solid/alert-dialog";
import { omit } from "solid-js";

import { Button, type ButtonProps } from "~/components/ui/button";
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
type AlertDialogContentProps<T = unknown> = Omit<
  ComponentProps<typeof SdkAlertDialogContent<T>>,
  "class"
> & {
  class?: string;
};
const AlertDialogContent = <T,>(props: AlertDialogContentProps<T>) => {
  return (
    <>
      <AlertDialogOverlay />
      <SdkAlertDialogContent<T>
        {...props}
        class={cn(
          "gap-4 rounded-xl bg-popover p-4 text-popover-foreground ring-1 ring-foreground/10 duration-100 data-ending-style:animate-out data-ending-style:fade-out-0 data-ending-style:fill-mode-forwards data-ending-style:zoom-out-95 max-w-xs sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 max-h-[calc(100dvh-2rem)] overflow-auto fixed top-1/2 left-1/2 z-50 grid w-full -translate-x-1/2 -translate-y-1/2 outline-none",
          props.class,
        )}
      />
    </>
  );
};
// On a phone the buttons stack in reading order, rather than Solid UI's reversed column, so what is
// above comes first to Tab too, the keeping or cancelling button first. Only the last button, which
// may name a record, shrinks and wraps anywhere inside the dialog; the others keep their words whole.
type AlertDialogFooterProps = ComponentProps<"div">;
const AlertDialogFooter = (props: AlertDialogFooterProps) => (
  <div
    data-slot="alert-dialog-footer"
    {...props}
    class={cn(
      "-mx-4 -mb-4 rounded-b-xl border-t bg-muted/50 p-4 flex flex-col gap-2 sm:flex-row sm:justify-end *:h-auto *:min-h-8 *:py-1 *:whitespace-normal *:last:min-w-0 *:last:shrink *:last:wrap-anywhere",
      props.class,
    )}
  />
);
type AlertDialogTitleProps = Omit<ComponentProps<typeof SdkAlertDialogTitle>, "class"> & {
  class?: string;
};
const AlertDialogTitle = (props: AlertDialogTitleProps) => (
  <SdkAlertDialogTitle {...props} class={cn("text-base font-medium", props.class)} />
);
type AlertDialogActionProps = Omit<ComponentProps<typeof SdkAlertDialogClose>, "class"> &
  Pick<ButtonProps, "variant" | "class">;
const AlertDialogAction = (props: AlertDialogActionProps) => {
  const others = omit(props, "variant");
  return (
    <SdkAlertDialogClose
      render={(partProps) => <Button {...partProps} variant={props.variant ?? "default"} />}
      value="confirm"
      {...others}
      class={cn("", props.class)}
    />
  );
};
type AlertDialogCancelProps = Omit<ComponentProps<typeof SdkAlertDialogClose>, "class"> &
  Pick<ButtonProps, "variant" | "class">;
const AlertDialogCancel = (props: AlertDialogCancelProps) => {
  const others = omit(props, "variant");
  return (
    <SdkAlertDialogClose
      render={(partProps) => <Button {...partProps} variant={props.variant ?? "outline"} />}
      value="cancel"
      {...others}
      class={cn("", props.class)}
    />
  );
};
export {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogTitle,
};
