import { type ComponentProps } from "@solidjs/web";
import { Button as SdkButton } from "@ui-sdk/solid/button";
import { cva, type VariantProps } from "class-variance-authority";
import { merge, omit } from "solid-js";

import { cn } from "~/lib/utils";
const variants = cva(
  "group/button rounded-lg border border-transparent bg-clip-padding no-underline touch:min-h-11 text-sm font-medium focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-px aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg:not([class*='size-'])]:size-4 inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-all outline-none focus-visible:outline-hidden select-none disabled:pointer-events-none disabled:opacity-50 data-disabled:cursor-not-allowed data-disabled:border-transparent data-disabled:bg-muted! data-disabled:text-muted-foreground! [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-input bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:bg-input/30 dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        destructive: "bg-destructive/10 text-destructive hover:bg-destructive/15",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        icon: "size-8",
        "icon-xs":
          "size-6 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
        "icon-sm":
          "size-7 rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg",
        "icon-lg": "size-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);
// A Button disabled with focusableWhenDisabled carries UI SDK's data-disabled, not disabled. It keeps
// its pointer events, so a press stays on it and leaves the focus where it is, and shows as disabled in
// muted colours rather than at half opacity, which would fade its focus ring below 3:1 too. Its fill
// and words are important, so a variant's hover colours do not return while the pointer rests on it;
// no hover changes the border, which leaves focus its own.
// focus-visible:outline-hidden keeps an outline in forced colours, where the ring's shadow is dropped.
// The destructive tints, one pair for both themes, keep its words at 4.5:1 on a dialog's footer.
// cva only joins the base and variant classes, where the base's border-transparent and justify-center
// meet a variant's border colour or a caller's justify-start. Merged here, as Button's cn merges them,
// a trigger or link drawn with these classes looks like a Button.
const buttonVariants = (props?: Parameters<typeof variants>[0]) => cn(variants(props));

type ButtonProps = Omit<ComponentProps<typeof SdkButton>, "class"> &
  VariantProps<typeof buttonVariants> & {
    class?: string;
  };

// UI SDK gives every part its own data-slot. A Button that another part
// renders, like a dialog close, keeps that part's slot, which its styles and
// behavior read.
const Button = (props: ButtonProps) => {
  const rest = omit(props, "class", "variant", "size", "render");
  return (
    <SdkButton
      data-variant={props.variant ?? "default"}
      data-size={props.size ?? "default"}
      {...rest}
      class={cn(buttonVariants({ variant: props.variant, size: props.size }), props.class)}
      render={(part, state) => {
        const slotted = merge(part, {
          get "data-slot"() {
            return props["data-slot"] ?? part["data-slot"];
          },
        });
        return props.render ? props.render(slotted, state) : <button {...slotted} />;
      }}
    />
  );
};
export { Button, buttonVariants, type ButtonProps };
