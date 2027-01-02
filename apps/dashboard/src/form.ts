import { ORPCError } from "@orpc/client";
import { isSchemaIssue } from "@orpc/contract";
import { getIssueMessage } from "@orpc/openapi/helpers";
import { useRouter } from "@tanstack/solid-router";
import { PASSWORD_LENGTH, problemOf } from "contract";
import { unescapeToken } from "effect/JsonPointer";
import { action, createOptimistic, onSettled } from "solid-js";

import { hubFailureMessage } from "./api-client.ts";
import { untilFlushed } from "./query.ts";

/** A refusal as a form shows it: the words at each control, by its name, and the alert's. */
export type FormRefusal = { fields: Map<string, string>; alert: string | undefined };

/**
 * The refusal `issues` make, located as the hub locates them, each at the control of `controls` that
 * edits its path. One control can edit several input paths. Every unmatched issue stays in the alert.
 */
export function issuesRefusal(
  issues: readonly unknown[],
  controls: Record<string, readonly string[]>,
): FormRefusal {
  const fields = new Map<string, string>();
  const alerts: string[] = [];
  // getIssueMessage returns the first match. Looking up each issue separately also preserves
  // repeated issues at one field and identical messages belonging to different fields.
  for (const issue of issues.filter(isSchemaIssue)) {
    const singleIssueError = { data: { issues: [issue] } };
    const control = Object.entries(controls).find(([, paths]) =>
      paths.some((path) => getIssueMessage(singleIssueError, path) !== undefined),
    );
    if (control) {
      const [name] = control;
      const previous = fields.get(name);
      fields.set(name, previous ? [previous, issue.message].join("\n") : issue.message);
    } else alerts.push(issue.message);
  }
  return { fields, alert: alerts.join("\n") || undefined };
}

/** Read Hub locations in the form's input paths so they can share the local validation matcher. */
export function refusalIssues(error: unknown): readonly unknown[] | undefined {
  const problems = problemOf(error)?.errors;
  if (problems) {
    return problems.map(({ detail: message, pointer, parameter }) => {
      if (pointer !== undefined)
        return { message, path: pointer.split("/").slice(1).map(unescapeToken) };
      if (parameter !== undefined) return { message, path: [parameter] };
      return { message };
    });
  }
  if (error instanceof ORPCError && Array.isArray(error.data?.issues)) return error.data.issues;
  return undefined;
}

/** The refusal `error` makes: its issues at their controls, or the hub's words in the alert. */
export function formRefusal(
  error: unknown,
  controls: Record<string, readonly string[]>,
): FormRefusal {
  const issues = refusalIssues(error);
  if (issues) return issuesRefusal(issues, controls);
  return { fields: new Map(), alert: hubFailureMessage(error) };
}

/**
 * `refusal` without the words at the controls `drop` names, which an edit there ends; `refusal`
 * itself when there are none, so what reads it is not told of a change.
 */
export function withoutRefusals<T extends { readonly fields: ReadonlyMap<string, string> }>(
  refusal: T,
  drop: (name: string) => boolean,
): T {
  const kept = [...refusal.fields].filter(([name]) => !drop(name));
  return kept.length === refusal.fields.size ? refusal : { ...refusal, fields: new Map(kept) };
}

/**
 * Before the draft record holding `button` goes: focus moves to the Remove of the row that takes its
 * place, or of the one before, or else to `fallback`.
 */
export function focusNextRemove(button: HTMLElement, fallback: HTMLElement | undefined) {
  const line = button.closest("li");
  const next = line?.nextElementSibling ?? line?.previousElementSibling;
  (next?.querySelector<HTMLElement>("button") ?? fallback)?.focus();
}

/** Restore keyboard focus when it is lost or the focused element is hidden. */
export function focusIfLost(target: HTMLElement | null | undefined) {
  const active = document.activeElement;
  if (active === document.body || !active?.checkVisibility({ visibilityProperty: true }))
    target?.focus();
}

/**
 * A ref that runs `act` on its element once the page has settled, as `ref={settledRef(focusIfLost)}`.
 * Called where the element is built, so the wait belongs to the element's owner: a ref callback
 * owns nothing, and Solid's development build refuses `onSettled` inside one.
 */
export function settledRef<E extends Element>(act: (element: E) => void) {
  let target: E | undefined;
  onSettled(() => {
    if (target) act(target);
  });
  return (element: E) => {
    target = element;
  };
}

/** Restore lost focus after navigation has rendered the link's replacement. */
export function focusAfterLinkDrops(target: () => HTMLElement | null, onPress?: () => void) {
  const router = useRouter();
  return (event: MouseEvent & { currentTarget: HTMLAnchorElement }) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
      return;
    const link = event.currentTarget;
    const destination = link.href;
    onPress?.();
    const unsubscribe = router.subscribe("onResolved", () => {
      unsubscribe();
      if (!link.isConnected && location.href === destination) focusIfLost(target());
    });
  };
}

/**
 * Focus goes to
 * the refused field only from where the submission left it, or when it was lost: a member who moved
 * on meanwhile, to Cancel say, keeps their place, and the field's words reach them when they return.
 */
function focusRefusedField(form: HTMLFormElement, focusedAtSubmit: Element | null) {
  const refused = form.querySelector('[aria-invalid="true"]');
  if (!(refused instanceof HTMLElement)) return;
  if (document.activeElement === focusedAtSubmit) refused.focus();
  else focusIfLost(refused);
}

/**
 * Keep the form pending until its submission, including any navigation, settles. `submit` is async,
 * or an async generator, which the action re-enters at each `yield`. Then focus a refused field, or
 * leave focus where the member moved it.
 */
export function createFormAction(
  submit: (form: HTMLFormElement) => Promise<void> | AsyncGenerator<void, void, void>,
) {
  const [pending, setPending] = createOptimistic(false);
  const run = action(async function* (form: HTMLFormElement) {
    setPending(true);
    const submission = submit(form);
    if (Symbol.asyncIterator in submission) yield* submission;
    else await submission;
  });
  async function onSubmit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    if (pending()) return;
    const { currentTarget } = event;
    const focused = document.activeElement;
    try {
      await run(currentTarget);
    } finally {
      // UI SDK registers a newly mounted description after binding it. Focus reads the
      // refusal only once that registration reaches the control’s aria-describedby.
      await untilFlushed();
      focusRefusedField(currentTarget, focused);
    }
  }
  return { pending, onSubmit };
}

/** The text a form's field `name` holds when submitted, or "" when it has none. */
export function fieldText(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

/**
 * The shortest password the hub accepts, Better Auth's default, which the hub keeps. The longest,
 * 128, is left to the hub to refuse: `maxlength` would cut a longer one without saying so, and the
 * password set would not be the one typed or pasted.
 */
export const NEW_PASSWORD = { minlength: PASSWORD_LENGTH.min } as const;

/**
 * What the hub accepts as a name a person gives: it trims the name and refuses an empty one, so the
 * field refuses a name that is white space alone. The browser shows `title` when it refuses.
 */
export const GIVEN_NAME = {
  // Not `.*`, which stops at a line separator, a character a pasted name can hold.
  pattern: String.raw`[\s\S]*\S[\s\S]*`,
  title: "At least one character that is not a space",
} as const;

/** Has the browser refuse each of `inputs` whose value an earlier one has, saying `message`. */
export function markRepeated(
  inputs: Iterable<HTMLInputElement> | undefined,
  message: string,
): void {
  const seen = new Set<string>();
  for (const input of inputs ?? []) {
    input.setCustomValidity(input.value !== "" && seen.has(input.value) ? message : "");
    seen.add(input.value);
  }
}
