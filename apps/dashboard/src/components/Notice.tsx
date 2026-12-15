import { CircleAlert, CircleCheck } from "@lucide/solid";
import type { JSX } from "@solidjs/web";

import { Alert, AlertDescription } from "~/components/ui/alert";

/**
 * One sentence the reader must not miss: an `alert` says what failed or was refused, in the
 * destructive colour, a `status` that something was done. Each has its own icon.
 */
export function Notice(props: {
  role: "alert" | "status";
  children: JSX.Element;
  focusRef?: (element: HTMLDivElement) => void;
}) {
  return (
    <Alert
      class="max-w-4xl"
      variant={props.role === "alert" ? "destructive" : "default"}
      role={props.role}
      ref={(element) => props.focusRef?.(element)}
      tabindex={props.focusRef ? -1 : undefined}
    >
      {props.role === "alert" ? <CircleAlert /> : <CircleCheck />}
      <AlertDescription class="whitespace-pre-line wrap-anywhere">
        {props.children}
      </AlertDescription>
    </Alert>
  );
}
