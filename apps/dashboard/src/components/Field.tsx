import type { JSX } from "@solidjs/web";
import {
  Field as SDKField,
  FieldLabel,
  FieldDescription,
  FieldSet,
  FieldLegend,
} from "@ui-sdk/solid/field";
import { Show, omit } from "solid-js";

import * as UI from "~/components/ui/field";

import { FieldError } from "./FieldError.tsx";

type FieldProps = {
  /** The words of the label or legend. */
  label: JSX.Element;
  /** The unit printed after the label, such as USD. */
  unit?: string;
  /** One note above the control. Pass undefined when there is no hint. */
  hint?: JSX.Element;
  /** A refusal from the hub or the page. Separate several reasons with a line break. */
  error?: string;
};

type FieldLayout =
  | {
      /** A label above its control. */
      layout?: "stacked";
    }
  | {
      /** A label beside its control in a filters row. */
      layout: "inline";
      hint?: never;
    };

/** One control under a label. */
export function Field(props: FieldProps & FieldLayout & { children: JSX.Element }) {
  return (
    <SDKField
      render={(part) => (
        <UI.Field
          {...part}
          role={undefined}
          orientation={props.layout === "inline" ? "horizontal" : "vertical"}
          class={
            props.layout === "inline"
              ? "grid min-w-0 md:w-auto md:grid-cols-[auto_minmax(0,1fr)]"
              : "min-w-0"
          }
        />
      )}
      invalid={props.error !== undefined}
    >
      <FieldLabel render={(part) => <UI.FieldLabel {...part} />}>
        {props.label}
        {/* The space sits inside the unit's text: Chromium drops a separate space text node from
            the label's accessible name, which would read "budgetUSD". */}
        <Show when={props.unit}>{(unit) => <span class="unit">{` ${unit()}`}</span>}</Show>
      </FieldLabel>
      {/* Keep the gap above the hint steady when a refusal follows the control.
          Hints are present from the start or absent throughout. A hint first mounted during a
          refusal would register after it. Updating a hub limit keeps the hint registered first. */}
      <Show when={!!props.hint}>
        <FieldDescription
          render={(part) => <UI.FieldDescription {...part} class="nth-last-2:mt-0" />}
        >
          {props.hint}
        </FieldDescription>
      </Show>
      {props.children}
      <RefusalDescription error={props.error} inline={props.layout === "inline"} />
    </SDKField>
  );
}

// UI SDK's FieldError with match announces only the last of several refusals, without its field's name.
// Use that part when UI SDK can deliver a refusal on focus without a competing announcement.
export function RefusalDescription(props: { error?: string; inline?: boolean }) {
  return (
    <Show when={props.error} keyed>
      {(words) => (
        <FieldDescription class={["field-error", { "md:col-start-2": props.inline }]}>
          <FieldError>{words}</FieldError>
        </FieldDescription>
      )}
    </Show>
  );
}

/**
 * Several controls under a legend. Other attributes go to the focusable fieldset; a `class` is added
 * to its own.
 */
export function FieldGroup(
  props: Omit<FieldProps, "unit"> &
    Omit<JSX.FieldsetHTMLAttributes<HTMLFieldSetElement>, "tabindex"> & {
      /** The legend names the set. */
      "aria-label"?: never;
      /** Derived from the presence of a refusal. */
      "aria-invalid"?: never;
      /** Derived from the hint and refusal. */
      "aria-describedby"?: never;
      /** The controls labeled by the legend. */
      children: JSX.Element;
    },
) {
  // A refusal belongs to the whole set. FieldSet connects its descriptions, but has
  // no invalid state, and the form needs a focus target for that refusal.
  return (
    <FieldSet
      {...omit(props, "label", "hint", "error", "children", "class", "disabled", "style")}
      disabled={props.disabled === "" || props.disabled}
      style={props.style === false ? undefined : props.style}
      aria-invalid={props.error !== undefined ? "true" : undefined}
      render={(part) => <UI.FieldSet {...part} />}
      class={props.class}
      tabindex="-1"
    >
      <FieldLegend render={(part) => <UI.FieldLegend variant="label" {...part} />}>
        {props.label}
      </FieldLegend>
      <Show when={!!props.hint}>
        <FieldDescription render={(part) => <UI.FieldDescription {...part} />}>
          {props.hint}
        </FieldDescription>
      </Show>
      {props.children}
      <RefusalDescription error={props.error} />
    </FieldSet>
  );
}
