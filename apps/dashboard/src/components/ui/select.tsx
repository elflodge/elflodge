// Inline SVG icons from Lucide (https://lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors.
import type { ComponentProps, JSX } from "@solidjs/web";
import * as SelectPrimitive from "@ui-sdk/solid/select";
import { omit } from "solid-js";

import { InputGroup } from "~/components/ui/input-group";
import { cn } from "~/lib/utils";
const Select = SelectPrimitive.Select;
const SelectGroup = (
  props: Omit<ComponentProps<typeof SelectPrimitive.SelectGroup>, "class" | "children"> & {
    class?: string;
    children?: JSX.Element;
  },
) => <SelectPrimitive.SelectGroup {...props} class={cn("scroll-my-1 p-1", props.class)} />;
const SelectLabel = (
  props: Omit<ComponentProps<typeof SelectPrimitive.SelectGroupLabel>, "class" | "children"> & {
    class?: string;
    children?: JSX.Element;
  },
) => (
  <SelectPrimitive.SelectGroupLabel
    {...props}
    class={cn("px-1.5 py-1 text-xs text-muted-foreground", props.class)}
  />
);
const SelectValue = (
  props: Omit<ComponentProps<typeof SelectPrimitive.SelectValue>, "class"> & {
    class?: string;
  },
) => <SelectPrimitive.SelectValue {...props} class={cn("flex flex-1 text-left", props.class)} />;
type SelectTriggerProps = Omit<ComponentProps<typeof SelectPrimitive.SelectTrigger>, "class"> & {
  class?: string;
  size?: "sm" | "default";
};
const SelectTrigger = (props: SelectTriggerProps) => {
  const rest = omit(props, "class", "size", "children");
  return (
    <SelectPrimitive.SelectTrigger
      {...rest}
      data-size={props.size ?? "default"}
      // Beside Solid UI's classes, as on an Input: the touch height, the focus ring on a refused
      // field, an outline in forced colours, and the muted ground of a read-only field.
      class={cn(
        "gap-1.5 rounded-lg border border-input bg-transparent py-2 pr-2 pl-2.5 text-sm transition-colors select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 aria-invalid:focus-visible:border-ring aria-invalid:focus-visible:ring-ring/50 dark:aria-invalid:focus-visible:border-ring focus-visible:outline-hidden data-readonly:bg-muted dark:data-readonly:bg-muted data-placeholder:text-muted-foreground touch:min-h-11 data-[size=default]:h-8 data-[size=sm]:h-7 data-[size=sm]:rounded-[min(var(--radius-md),10px)] *:data-[slot=select-value]:flex *:data-[slot=select-value]:gap-1.5 dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg:not([class*='size-'])]:size-4 flex w-fit items-center justify-between whitespace-nowrap outline-none disabled:cursor-not-allowed disabled:opacity-50 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center [&_svg]:pointer-events-none [&_svg]:shrink-0",
        props.class,
      )}
    >
      {props.children}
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
        class="size-4 text-muted-foreground pointer-events-none"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </SelectPrimitive.SelectTrigger>
  );
};
const SelectContent = (
  props: Omit<ComponentProps<typeof SelectPrimitive.SelectContent>, "class" | "children"> & {
    class?: string;
    children?: JSX.Element;
    /** What stays above the scrolling list: a `SelectInput` and a `SelectEmpty`. */
    search?: JSX.Element;
  },
) => {
  const rest = omit(props, "class", "children", "search");
  // Reading the prop itself would create its elements again.
  const isSearchable = "search" in props;
  return (
    <SelectPrimitive.SelectContent
      sideOffset={4}
      align="center"
      {...rest}
      class={cn(
        "relative z-50 w-(--anchor-width) origin-(--transform-origin)",
        isSearchable
          ? "max-h-72 min-w-36 overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-ending-style:animate-out data-ending-style:fade-out-0 data-ending-style:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 *:data-[slot=input-group]:m-1 *:data-[slot=input-group]:mb-0 *:data-[slot=input-group]:h-8 *:data-[slot=input-group]:border-input/30 *:data-[slot=input-group]:shadow-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 [--list-height:var(--available-height)]"
          : "min-w-36 rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-ending-style:animate-out data-ending-style:fade-out-0 data-ending-style:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 max-h-(--available-height) overflow-x-hidden overflow-y-auto",
        props.class,
      )}
    >
      {props.search}
      <SelectPrimitive.SelectList
        class={
          isSearchable
            ? "no-scrollbar max-h-[min(calc(--spacing(72)---spacing(9)),calc(var(--list-height)---spacing(9)))] scroll-py-1 overflow-y-auto p-1 group-has-[[data-slot=combobox-empty][data-empty]]/combobox-content:p-0 overflow-y-auto overscroll-contain"
            : "has-[>[data-slot=select-item]]:p-1"
        }
      >
        {props.children}
      </SelectPrimitive.SelectList>
    </SelectPrimitive.SelectContent>
  );
};
const SelectInput = (
  props: Omit<ComponentProps<typeof SelectPrimitive.SelectInput>, "class"> & {
    class?: string;
  },
) => {
  const rest = omit(props, "class");
  return (
    <InputGroup
      class={cn(
        // No ring or darker border around the box while the search has the focus: the highlighted
        // item shows where it is. Solid UI resets them for a Combobox's popup only, and the
        // dashboard's ring is far darker than the one these classes were drawn for. For the same
        // reason the popup gives the box no fill in the light theme, as an Input has none.
        "w-auto has-[[data-ui=input-group-control]:focus-visible]:border-input/30 has-[[data-ui=input-group-control]:focus-visible]:ring-0",
        props.class,
      )}
    >
      <SelectPrimitive.SelectInput
        {...rest}
        data-ui="input-group-control"
        // Through `cn`, so the later classes take the place of the Input's they follow: left as
        // one string, both rings apply, and the stylesheet's order draws the Input's.
        class={cn(
          "h-8 rounded-lg border border-input bg-transparent px-2.5 py-1 text-base transition-colors file:h-6 file:text-sm file:font-medium focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:bg-input/50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 rounded-none border-0 bg-transparent shadow-none ring-0 focus-visible:ring-0 disabled:bg-transparent aria-invalid:ring-0 dark:bg-transparent dark:disabled:bg-transparent w-full min-w-0 flex-1 outline-none placeholder:text-muted-foreground",
        )}
      />
    </InputGroup>
  );
};
const SelectEmpty = (
  props: Omit<ComponentProps<typeof SelectPrimitive.SelectEmpty>, "class"> & {
    class?: string;
  },
) => (
  <SelectPrimitive.SelectEmpty
    {...props}
    class={cn(
      "hidden w-full justify-center py-2 text-center text-sm text-muted-foreground data-empty:flex",
      props.class,
    )}
  />
);
const SelectItem = (
  props: Omit<ComponentProps<typeof SelectPrimitive.SelectItem>, "class" | "children"> & {
    class?: string;
    children?: JSX.Element;
  },
) => {
  const rest = omit(props, "class", "children");
  return (
    <SelectPrimitive.SelectItem
      {...rest}
      class={cn(
        "gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm data-highlighted:bg-accent data-highlighted:text-accent-foreground not-data-[variant=destructive]:data-highlighted:[&_*]:text-accent-foreground [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2 relative flex w-full cursor-default items-center outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        props.class,
      )}
    >
      <SelectPrimitive.SelectItemText class="flex flex-1 gap-2 shrink-0 whitespace-nowrap">
        {/* The part renders only text, unless its children are a function. */}
        {() => props.children}
      </SelectPrimitive.SelectItemText>
      <SelectPrimitive.SelectItemIndicator class="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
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
          class="pointer-events-none"
        >
          <path d="M20 6 9 17l-5-5" />
        </svg>
      </SelectPrimitive.SelectItemIndicator>
    </SelectPrimitive.SelectItem>
  );
};
const SelectSeparator = (
  props: Omit<ComponentProps<typeof SelectPrimitive.SelectSeparator>, "class" | "children"> & {
    class?: string;
    children?: JSX.Element;
  },
) => (
  <SelectPrimitive.SelectSeparator
    {...props}
    class={cn("-mx-1 my-1 h-px bg-border pointer-events-none", props.class)}
  />
);
export {
  Select,
  SelectGroup,
  SelectLabel,
  SelectValue,
  SelectTrigger,
  SelectContent,
  SelectInput,
  SelectEmpty,
  SelectItem,
  SelectSeparator,
};
