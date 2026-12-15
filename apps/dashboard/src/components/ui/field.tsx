import { type ComponentProps } from "@solidjs/web";
import { cva, type VariantProps } from "class-variance-authority";
import { omit } from "solid-js";

import { Label } from "~/components/ui/label";
import { cn } from "~/lib/utils";

type FieldSetProps = ComponentProps<"fieldset"> & {
  class?: string | undefined;
};

const FieldSet = (props: FieldSetProps) => (
  <fieldset
    data-slot="field-set"
    {...props}
    class={cn(
      "gap-4 has-[>[data-slot=checkbox-group]]:gap-3 has-[>[data-slot=radio-group]]:gap-3 flex flex-col",
      props.class,
    )}
  />
);

type FieldLegendProps = ComponentProps<"legend"> & {
  class?: string | undefined;
  variant?: "legend" | "label";
};

const FieldLegend = (props: FieldLegendProps) => {
  const others = omit(props, "class", "variant");
  return (
    <legend
      data-slot="field-legend"
      data-variant={props.variant ?? "legend"}
      class={cn(
        "mb-1.5 font-medium data-[variant=label]:text-sm data-[variant=legend]:text-base",
        props.class,
      )}
      {...others}
    />
  );
};

const fieldVariants = cva("group/field gap-2 data-invalid:text-destructive flex w-full", {
  variants: {
    orientation: {
      vertical:
        "flex-col [&>.sr-only]:w-auto [&>:where(:not([popover],[data-presentation]))]:w-full",
      horizontal:
        "flex-row items-center has-[>[data-slot=field-content]]:items-start *:data-[slot=field-label]:flex-auto has-[>[data-slot=field-content]]:[&>[role=checkbox],[role=radio]]:mt-px",
      responsive:
        "flex-col @md/field-group:flex-row @md/field-group:items-center @md/field-group:has-[>[data-slot=field-content]]:items-start @md/field-group:*:data-[slot=field-label]:flex-auto [&>.sr-only]:w-auto [&>:where(:not([popover],[data-presentation]))]:w-full @md/field-group:[&>:where(:not([popover],[data-presentation]))]:w-auto @md/field-group:has-[>[data-slot=field-content]]:[&>[role=checkbox],[role=radio]]:mt-px",
    },
  },
  defaultVariants: {
    orientation: "vertical",
  },
});

type FieldProps = ComponentProps<"div"> &
  VariantProps<typeof fieldVariants> & {
    class?: string | undefined;
  };

const Field = (props: FieldProps) => {
  const others = omit(props, "class", "orientation");
  return (
    <div
      role="group"
      data-slot="field"
      data-orientation={props.orientation ?? "vertical"}
      class={cn(fieldVariants({ orientation: props.orientation }), props.class)}
      {...others}
    />
  );
};

type FieldContentProps = ComponentProps<"div"> & {
  class?: string | undefined;
};

const FieldContent = (props: FieldContentProps) => (
  <div
    data-slot="field-content"
    {...props}
    class={cn("group/field-content gap-0.5 flex flex-1 flex-col leading-snug", props.class)}
  />
);

type FieldLabelProps = ComponentProps<typeof Label> & {
  class?: string | undefined;
};

const FieldLabel = (props: FieldLabelProps) => (
  <Label
    data-slot="field-label"
    {...props}
    class={cn(
      "group/field-label peer/field-label gap-2 leading-snug group-data-[disabled=true]/field:opacity-50 has-data-checked:border-primary/30 has-data-checked:bg-primary/5 has-[>[data-slot=field]]:rounded-lg has-[>[data-slot=field]]:border has-[>[data-slot=field]]:not-has-[:disabled,[data-disabled]]:hover:bg-muted/50 has-[>[data-slot=field]]:has-[:focus-visible]:border-ring has-[>[data-slot=field]]:has-[:focus-visible]:ring-3 has-[>[data-slot=field]]:has-[:focus-visible]:ring-ring/50 *:data-[slot=field]:p-2.5 dark:has-data-checked:border-primary/20 dark:has-data-checked:bg-primary/10 flex w-fit leading-snug",
      "has-[>[data-slot=field]]:w-full has-[>[data-slot=field]]:flex-col",
      props.class,
    )}
  />
);

type FieldDescriptionProps = ComponentProps<"p"> & {
  class?: string | undefined;
};

const FieldDescription = (props: FieldDescriptionProps) => (
  <p
    data-slot="field-description"
    {...props}
    class={cn(
      "text-left text-sm text-muted-foreground [[data-variant=legend]+&]:-mt-1.5 leading-normal font-normal group-has-data-[orientation=horizontal]/field:text-balance",
      "last:mt-0 nth-last-2:-mt-1",
      "[&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary",
      props.class,
    )}
  />
);

export {
  Field,
  FieldContent,
  FieldSet,
  FieldLegend,
  FieldLabel,
  FieldDescription,
  type FieldProps,
  type FieldContentProps,
  type FieldSetProps,
  type FieldLegendProps,
  type FieldLabelProps,
  type FieldDescriptionProps,
};
