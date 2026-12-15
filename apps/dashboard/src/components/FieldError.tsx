import { TriangleAlert } from "@lucide/solid";
import type { JSX } from "@solidjs/web";

/** The mark and words inside a refusal paragraph. */
export function FieldError(props: { children: JSX.Element }) {
  return (
    <>
      <TriangleAlert />
      <span>{props.children}</span>
    </>
  );
}
