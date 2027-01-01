import { type ComponentProps, type JSX } from "@solidjs/web";
import { cva, type VariantProps } from "class-variance-authority";
import { omit } from "solid-js";

import { Button, type ButtonProps } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";

type InputGroupProps = ComponentProps<"div">;

const InputGroup = (props: InputGroupProps) => (
  <div
    data-slot="input-group"
    role="group"
    {...props}
    class={cn(
      "h-8 rounded-lg border border-input transition-colors in-data-[slot=combobox-content]:focus-within:border-inherit in-data-[slot=combobox-content]:focus-within:ring-0 has-disabled:bg-input/50 has-disabled:opacity-50 has-[[data-slot][aria-invalid=true]]:border-destructive has-[[data-slot][aria-invalid=true]]:ring-3 has-[[data-slot][aria-invalid=true]]:ring-destructive/20 has-[[data-ui=input-group-control]:focus-visible]:border-ring has-[[data-ui=input-group-control]:focus-visible]:ring-3 has-[[data-ui=input-group-control]:focus-visible]:ring-ring/50 has-[[data-ui=input-group-control][data-disabled]]:bg-input/50 has-[[data-ui=input-group-control][data-disabled]]:opacity-50 has-[>[data-align=block-end]]:h-auto has-[>[data-align=block-end]]:flex-col has-[>[data-align=block-start]]:h-auto has-[>[data-align=block-start]]:flex-col dark:bg-input/30 dark:has-disabled:bg-input/80 dark:has-[[data-slot][aria-invalid=true]]:ring-destructive/40 dark:has-[[data-ui=input-group-control][data-disabled]]:bg-input/80 has-[>[data-align=block-end]]:[&>input]:pt-3 has-[>[data-align=block-start]]:[&>input]:pb-3 has-[>[data-align=inline-end]]:[&>input]:pr-1.5 has-[>[data-align=inline-start]]:[&>input]:pl-1.5 group/input-group relative flex w-full min-w-0 items-center outline-none has-[>[data-slot=token-input-editor]]:h-auto has-[>textarea]:h-auto",
      props.class,
    )}
  />
);

const inputGroupAddonVariants = cva(
  "h-auto gap-2 py-1.5 text-sm font-medium text-muted-foreground group-data-[disabled=true]/input-group:opacity-50 [&>kbd]:rounded-[calc(var(--radius)-5px)] [&>svg:not([class*='size-'])]:size-4 flex cursor-text items-center justify-center select-none",
  {
    variants: {
      align: {
        "inline-start": "pl-2 has-[>button]:ml-[-0.3rem] has-[>kbd]:ml-[-0.15rem] order-first",
        "inline-end": "pr-2 has-[>button]:mr-[-0.3rem] has-[>kbd]:mr-[-0.15rem] order-last",
        "block-start":
          "px-2.5 pt-2 group-has-[>input]/input-group:pt-2 [.border-b]:pb-2 order-first w-full justify-start",
        "block-end":
          "px-2.5 pb-2 group-has-[>input]/input-group:pb-2 [.border-t]:pt-2 order-last w-full justify-start",
      },
    },
    defaultVariants: {
      align: "inline-start",
    },
  },
);

type InputGroupAddonProps = ComponentProps<"div"> & VariantProps<typeof inputGroupAddonVariants>;

const handleInputGroupAddonClick: JSX.EventHandler<HTMLDivElement, MouseEvent> = (event) => {
  // An open menu or popover is still inside the addon in the DOM. One around the
  // whole group doesn't count.
  const own = (event.target as HTMLElement).closest("button, [popover]");
  if (own && event.currentTarget.contains(own)) {
    return;
  }
  event.currentTarget.parentElement
    ?.querySelector<HTMLElement>("input, textarea, [data-slot=token-input-editor]")
    ?.focus();
};

const InputGroupAddon = (props: InputGroupAddonProps) => {
  const others = omit(props, "class", "align");
  const align = () => props.align ?? "inline-start";
  return (
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align()}
      class={cn(inputGroupAddonVariants({ align: align() }), props.class)}
      onClick={handleInputGroupAddonClick}
      {...others}
    />
  );
};

const inputGroupButtonVariants = cva("gap-2 text-sm flex items-center shadow-none", {
  variants: {
    size: {
      xs: "h-6 gap-1 rounded-[calc(var(--radius)-3px)] px-1.5 [&>svg:not([class*='size-'])]:size-3.5",
      sm: "",
      "icon-xs": "size-6 rounded-[calc(var(--radius)-3px)] p-0 has-[>svg]:p-0",
      "icon-sm": "size-8 p-0 has-[>svg]:p-0",
    },
  },
  defaultVariants: {
    size: "xs",
  },
});

type InputGroupButtonProps = Omit<ButtonProps, "size"> &
  VariantProps<typeof inputGroupButtonVariants> & {
    type?: "button" | "submit" | "reset";
  };

const InputGroupButton = (props: InputGroupButtonProps) => {
  const others = omit(props, "class", "type", "variant", "size");
  const size = () => props.size ?? "xs";
  const variant = () => props.variant ?? "ghost";
  const type = () => props.type ?? "button";
  return (
    <Button
      type={type()}
      data-size={size()}
      variant={variant()}
      class={cn(inputGroupButtonVariants({ size: size() }), props.class)}
      {...others}
    />
  );
};

type InputGroupTextProps = ComponentProps<"span">;

const InputGroupText = (props: InputGroupTextProps) => (
  <span
    {...props}
    class={cn(
      "gap-2 text-sm text-muted-foreground [&_svg:not([class*='size-'])]:size-4 flex items-center [&_svg]:pointer-events-none",
      props.class,
    )}
  />
);

type InputGroupInputProps = ComponentProps<typeof Input>;

const InputGroupInput = (props: InputGroupInputProps) => (
  <Input
    data-slot="input-group-control"
    data-ui="input-group-control"
    {...props}
    class={cn(
      "rounded-none border-0 bg-transparent shadow-none ring-0 focus-visible:ring-0 disabled:bg-transparent aria-invalid:ring-0 dark:bg-transparent dark:disabled:bg-transparent flex-1",
      props.class,
    )}
  />
);

// Solid UI's has a native textarea's props, which our Textarea, being UI SDK's, does not take. The
// type error is in this file, so nothing outside it can settle it while our Textarea stays so.
type InputGroupTextareaProps = ComponentProps<typeof Textarea>;

const InputGroupTextarea = (props: InputGroupTextareaProps) => (
  <Textarea
    data-slot="input-group-control"
    data-ui="input-group-control"
    {...props}
    class={cn(
      "rounded-none border-0 bg-transparent py-2 shadow-none ring-0 focus-visible:ring-0 disabled:bg-transparent aria-invalid:ring-0 dark:bg-transparent dark:disabled:bg-transparent data-disabled:bg-transparent dark:data-disabled:bg-transparent flex-1 resize-none",
      props.class,
    )}
  />
);

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
  type InputGroupAddonProps,
  type InputGroupButtonProps,
  type InputGroupInputProps,
  type InputGroupProps,
  type InputGroupTextareaProps,
  type InputGroupTextProps,
};
