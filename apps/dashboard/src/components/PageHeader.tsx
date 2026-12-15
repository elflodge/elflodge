import type { JSX } from "@solidjs/web";

/** The page's name and any actions that belong beside it. */
export function PageHeader(props: { title: JSX.Element; children?: JSX.Element }) {
  return (
    <div class="mb-5 flex flex-wrap items-center justify-between gap-3">
      <h1>{props.title}</h1>
      {props.children}
    </div>
  );
}
