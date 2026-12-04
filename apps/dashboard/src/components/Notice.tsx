import { Alert, AlertDescription } from "~/components/ui/alert";
import type { JSX } from "@solidjs/web";

/**
 * One sentence the reader must not miss: an `alert` says what failed or was refused, a `status`
 * that something was done. Each has its mark as well as its colour.
 */
export function Notice(props: {
  role: "alert" | "status";
  children: JSX.Element;
  focusRef?: (element: HTMLDivElement) => void;
}) {
  return (
    <Alert
      variant={props.role === "alert" ? "destructive" : "default"}
      role={props.role}
      ref={(element) => props.focusRef?.(element)}
      tabindex={props.focusRef ? -1 : undefined}
    >
      <AlertDescription class="whitespace-pre-line wrap-anywhere">{props.children}</AlertDescription>
    </Alert>
  );
}
