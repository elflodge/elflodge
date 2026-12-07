// Inline SVG icons from Lucide (https://lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors.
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
      variant={props.role === "alert" ? "destructive" : "default"}
      role={props.role}
      ref={(element) => props.focusRef?.(element)}
      tabindex={props.focusRef ? -1 : undefined}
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
        <circle cx="12" cy="12" r="10" />
        {props.role === "alert" ? (
          <>
            <path d="M12 8v4" />
            <path d="M12 16h.01" />
          </>
        ) : (
          <path d="m9 12 2 2 4-4" />
        )}
      </svg>
      <AlertDescription class="whitespace-pre-line wrap-anywhere">
        {props.children}
      </AlertDescription>
    </Alert>
  );
}
