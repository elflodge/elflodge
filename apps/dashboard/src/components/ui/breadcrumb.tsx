// Inline SVG icons from Lucide (https://lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors.
import type { ComponentProps } from "@solidjs/web";

import { cn } from "~/lib/utils";

const Breadcrumb = (props: ComponentProps<"nav">) => (
  <nav aria-label="breadcrumb" data-slot="breadcrumb" {...props} />
);

const BreadcrumbList = (props: ComponentProps<"ol">) => (
  <ol
    data-slot="breadcrumb-list"
    {...props}
    class={cn(
      "gap-1.5 text-sm text-muted-foreground flex flex-wrap items-center wrap-break-word",
      props.class,
    )}
  />
);

const BreadcrumbItem = (props: ComponentProps<"li">) => (
  <li
    data-slot="breadcrumb-item"
    {...props}
    class={cn("gap-1 inline-flex items-center", props.class)}
  />
);

const BreadcrumbSeparator = (props: ComponentProps<"span">) => (
  <span
    aria-hidden="true"
    data-slot="breadcrumb-separator"
    role="presentation"
    {...props}
    class={cn("[&>svg]:size-3.5", props.class)}
  >
    {props.children ?? (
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
        <path d="m9 18 6-6-6-6" />
      </svg>
    )}
  </span>
);

export { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbSeparator };
