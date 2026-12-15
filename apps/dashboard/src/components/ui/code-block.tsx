import type { ComponentProps, JSX } from "@solidjs/web";
import { cva, type VariantProps } from "class-variance-authority";
import { children, For, omit } from "solid-js";

import { cn } from "~/lib/utils";

// The ring is a shadow, which disappears in forced colours. Put the fallback
// outline on the frame since its overflow would clip one on the pre.
const codeBlockVariants = cva(
  "rounded-lg text-sm has-[>[data-slot=code-block-content]:focus-visible]:outline-hidden has-[>[data-slot=code-block-content]:focus-visible]:ring-3 has-[>[data-slot=code-block-content]:focus-visible]:ring-ring/50 data-[size=sm]:text-xs group/code-block relative flex w-full min-w-0 flex-col overflow-hidden",
  {
    variants: {
      variant: {
        default:
          "border border-input text-foreground has-[>[data-slot=code-block-content]:focus-visible]:border-ring dark:bg-input/30",
        destructive: "border border-destructive/30 text-destructive dark:border-destructive/40",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

const codeBlockLineVariants = cva(
  "-mx-3 px-3 group-data-[size=sm]/code-block:-mx-2.5 group-data-[size=sm]/code-block:px-2.5 before:min-w-6 before:text-end before:text-muted-foreground after:start-1 after:text-muted-foreground in-data-numbered:gap-x-3 relative block min-h-lh after:absolute after:top-0 after:select-none in-data-numbered:col-span-2 in-data-numbered:grid in-data-numbered:grid-cols-subgrid in-data-numbered:[counter-increment:line] in-data-numbered:before:content-[counter(line)] in-data-numbered:before:select-none in-data-numbered:supports-[content:counter(line)_/_'']:before:content-[counter(line)_/_'']",
  {
    variants: {
      variant: {
        default: "",
        added: "bg-muted after:content-['+']",
        removed: "bg-destructive/10 after:text-destructive after:content-['−']",
        highlighted: "bg-muted",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);
export function CodeBlockFooter(props: ComponentProps<"div">) {
  return (
    <div
      {...props}
      data-slot="code-block-footer"
      class={cn(
        "gap-2 px-3 pb-3 text-muted-foreground group-data-[size=sm]/code-block:px-2.5 group-data-[size=sm]/code-block:pb-2.5 flex min-w-0 shrink-0 items-center",
        props.class,
      )}
    />
  );
}
export function CodeBlock(
  props: ComponentProps<"div"> &
    VariantProps<typeof codeBlockVariants> & { size?: "default" | "sm" },
) {
  const rest = omit(props, "class", "variant", "size");
  return (
    <div
      {...rest}
      data-slot="code-block"
      data-variant={props.variant ?? "default"}
      data-size={props.size ?? "default"}
      class={cn(codeBlockVariants({ variant: props.variant }), props.class)}
    />
  );
}

export function CodeBlockContent(
  props: Omit<ComponentProps<"pre">, "style"> & {
    wrap?: boolean;
    lineNumbers?: boolean;
    startLine?: number;
    style?: JSX.CSSProperties;
  },
) {
  const rest = omit(props, "class", "children", "wrap", "lineNumbers", "startLine", "style");
  const content = children(() => props.children);
  function renderContent() {
    const value = content();
    if (!props.lineNumbers || typeof value !== "string") return value;
    return (
      <For each={value.replace(/\n$/, "").split("\n")}>
        {(line) => <CodeBlockLine>{line}</CodeBlockLine>}
      </For>
    );
  }
  return (
    <pre
      {...rest}
      data-slot="code-block-content"
      data-wrap={props.wrap || undefined}
      data-numbered={props.lineNumbers || undefined}
      dir="ltr"
      tabindex={0}
      style={{
        "counter-reset": "line " + ((props.startLine ?? 1) - 1),
        ...props.style,
      }}
      class={cn(
        // Unbroken keys must fit the grid even at its minimum width.
        // Without a scroll timeline the preset masks the ends even when all the text fits.
        "px-3 py-3 leading-relaxed group-has-data-[slot=code-block-footer]/code-block:pb-2 group-has-data-[slot=code-block-header]/code-block:pt-2 group-data-[size=sm]/code-block:px-2.5 group-data-[size=sm]/code-block:py-2.5 group-data-[size=sm]/code-block:group-has-data-[slot=code-block-header]/code-block:pt-1.5 min-h-0 min-w-0 scrollbar-thin overflow-auto supports-[animation-timeline:scroll()]:scroll-fade-x text-start font-mono outline-none data-wrap:wrap-anywhere data-wrap:whitespace-pre-wrap",
        props.class,
      )}
    >
      <code
        data-slot="code-block-code"
        class="grid min-h-lh min-w-max content-start in-data-numbered:grid-cols-[auto_1fr] in-data-wrap:min-w-0"
      >
        {renderContent()}
      </code>
    </pre>
  );
}

export function CodeBlockLine(
  props: ComponentProps<"span"> & VariantProps<typeof codeBlockLineVariants>,
) {
  const rest = omit(props, "class", "children", "variant");
  const content = children(() => props.children);
  return (
    <span
      {...rest}
      data-slot="code-block-line"
      data-variant={props.variant ?? "default"}
      class={cn(codeBlockLineVariants({ variant: props.variant }), props.class)}
    >
      <span data-slot="code-block-line-content" class="min-w-0">
        {content() === undefined || content() === null || content() === "" ? "\n" : content()}
      </span>
    </span>
  );
}
