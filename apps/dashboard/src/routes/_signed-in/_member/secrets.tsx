import { useMutation, useQueryClient } from "@tanstack/solid-query";
import { createFileRoute } from "@tanstack/solid-router";
import { AlertDialogTrigger, createAlertDialogController } from "@ui-sdk/solid/alert-dialog";
import { DialogTrigger, createDialogController } from "@ui-sdk/solid/dialog";
import { FieldControl } from "@ui-sdk/solid/field";
import { DEFAULT_SECRET_HEADER, problemOf, type Secret } from "contract";
import { For, Show, createSignal, flush, onFlush } from "solid-js";

import { PageHeader } from "~/components/PageHeader.tsx";
import { Empty } from "~/components/ui/empty";
import { Input } from "~/components/ui/input";
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "~/components/ui/item";
import { Textarea } from "~/components/ui/textarea";

import { api, hubFailureDetail, readFromHub } from "../../../api-client.ts";
import { buttonClass } from "../../../button.ts";
import { ConfirmDialog } from "../../../components/ConfirmDialog.tsx";
import { FailedReadNotice, ReadErrorPage } from "../../../components/FailedReadNotice.tsx";
import { Field } from "../../../components/Field.tsx";
import { FormDialog } from "../../../components/FormDialog.tsx";
import { Instant } from "../../../components/Instant.tsx";
import { Notice } from "../../../components/Notice.tsx";
import { fieldText, formRefusal } from "../../../form.ts";
import { timeZoneNote } from "../../../format.ts";
import { memberPageHead } from "../../../page-title.ts";
import { PAGE_LOAD, orpc, writeAbsence } from "../../../query.ts";
import { useSecrets } from "../../../secrets.ts";

export const Route = createFileRoute("/_signed-in/_member/secrets")({
  head: ({ match }) => memberPageHead(match.context, "Secrets"),
  loader: async ({ context }) => {
    if (!context.member) return;
    await readFromHub("The Secrets", () =>
      context.queryClient.query(orpc.secrets.list.queryOptions(PAGE_LOAD)),
    );
  },
  errorComponent: (props) => <ReadErrorPage {...props} heading="Secrets" />,
  component: Secrets,
});

function Secrets() {
  const context = Route.useRouteContext();
  const queryClient = useQueryClient();
  const secrets = useSecrets();
  const list = () => secrets.held() ?? [];
  const canSet = () => context().setsSecrets;
  const deleting = useMutation(() => orpc.secrets.delete.mutationOptions());
  // Without a payload, it adds a Secret; with one, it replaces that one.
  const setDialog = createDialogController<Secret | undefined>();
  const confirmDelete = createAlertDialogController<Secret>();
  const [outcome, setOutcome] = createSignal<string>();
  let notice: HTMLElement | undefined;
  const queryKey = orpc.secrets.list.queryKey();
  const reread = () => queryClient.invalidateQueries({ queryKey, exact: true });

  // A direct call, not a mutation: the mutation cache would keep the value it was given.
  async function save(form: HTMLFormElement, replaced: Secret | undefined) {
    const data = new FormData(form);
    const name = replaced?.name ?? fieldText(data, "name");
    onFlush(() => setOutcome(undefined));
    try {
      await api.secrets.set({
        name,
        value: fieldText(data, "value"),
        hosts: fieldText(data, "hosts")
          .split(/[\s,]+/)
          .filter(Boolean),
        header: fieldText(data, "header").toLowerCase(),
      });
    } finally {
      void reread();
    }
    setOutcome(`${name} is saved.`);
    // On the page before the dialog closes and focus moves to it.
    flush();
  }

  async function remove({ name }: Secret) {
    onFlush(() => setOutcome(undefined));
    try {
      await deleting.mutate({ name });
    } catch (error) {
      if (problemOf(error)?.status !== 404) {
        void reread();
        throw error;
      }
    }
    await writeAbsence(queryClient, queryKey, (cached) =>
      cached.filter((each) => each.name !== name),
    );
    setOutcome(`${name} is deleted.`);
    flush();
    void reread();
  }

  return (
    <>
      <PageHeader title="Secrets">
        <Show when={canSet()}>
          <DialogTrigger controller={setDialog} class={buttonClass({ variant: "default" })}>
            Add a Secret
          </DialogTrigger>
        </Show>
      </PageHeader>
      <p class="intro">
        Credentials jobs can use without holding them. A job finds a placeholder in an environment
        variable, by default the one of the Secret's name, and its Runner puts in the real value on
        the way to the hosts you list.
        <Show when={!canSet()}> Only owners and admins add, replace and delete them.</Show>
      </p>
      <Show when={list().length}>
        <p class="note mt-4 mb-2">{timeZoneNote()}</p>
      </Show>
      <Show when={outcome()} keyed>
        {(message) => (
          <Notice
            role="status"
            focusRef={(element) => {
              notice = element;
            }}
          >
            {message}
          </Notice>
        )}
      </Show>
      <Show when={secrets.query.isError}>
        <FailedReadNotice
          what="The Secrets"
          detail={hubFailureDetail(secrets.query.error)}
          failedAt={secrets.query.errorUpdatedAt}
          readAt={secrets.query.dataUpdatedAt}
        />
      </Show>
      <Show
        when={list().length}
        fallback={
          <Empty>
            <h2>No Secrets yet</h2>
            <p>Add one for a service your jobs sign in to, such as a GitHub token.</p>
          </Empty>
        }
      >
        <ItemGroup aria-label="Secrets" class="mb-4">
          <For each={list()} keyed={(secret) => secret.name}>
            {(secret) => (
              <Item role="listitem" variant="outline" size="xs">
                <ItemContent class="min-w-0 wrap-anywhere">
                  <ItemTitle class="line-clamp-none font-mono">{secret().name}</ItemTitle>
                  <dl class="grid-cols-[auto_minmax(0,1fr)] gap-x-3 *:border-0 *:p-0">
                    <dt>Sent to</dt>
                    <dd class="font-mono">{secret().hosts.join(", ")}</dd>
                    <dt>In header</dt>
                    <dd class="font-mono">{secret().header}</dd>
                    <dt>Set</dt>
                    <dd>
                      <Instant value={secret().setAt} />
                    </dd>
                  </dl>
                </ItemContent>
                <Show when={canSet()}>
                  <ItemActions class="max-sm:w-full">
                    <DialogTrigger
                      controller={setDialog}
                      payload={secret()}
                      class={buttonClass({ variant: "outline" })}
                      aria-label={`Replace ${secret().name}`}
                    >
                      Replace
                    </DialogTrigger>
                    <AlertDialogTrigger
                      controller={confirmDelete}
                      payload={secret()}
                      class={buttonClass({ variant: "destructive" })}
                      aria-label={`Delete ${secret().name}`}
                    >
                      Delete
                    </AlertDialogTrigger>
                  </ItemActions>
                </Show>
              </Item>
            )}
          </For>
        </ItemGroup>
      </Show>
      <FormDialog
        controller={setDialog}
        heading={(replaced) =>
          replaced ? (
            <>
              Replace <span class="font-mono">{replaced.name}</span>
            </>
          ) : (
            "Add a Secret"
          )
        }
        confirm="Save the Secret"
        refusal={(error) =>
          formRefusal(error, {
            name: ["name"],
            value: ["value"],
            hosts: ["hosts", "hosts[]"],
            header: ["header"],
          })
        }
        send={save}
        notice={() => notice}
      >
        {(fields, replaced) => (
          <>
            <Show when={!replaced}>
              <Field
                label="Name"
                hint="Such as GITHUB_TOKEN. Jobs find it in an environment variable of this name, unless their Batch gives it another."
                error={fields.refused("name")}
              >
                <Input
                  name="name"
                  class="font-mono"
                  required
                  autocomplete="off"
                  autocapitalize="characters"
                  // Saved, it would replace that one, also for the jobs that use it.
                  onInput={({ currentTarget }) => {
                    const taken = list().some(({ name }) => name === currentTarget.value);
                    currentTarget.setCustomValidity(taken ? "Another Secret has this name" : "");
                  }}
                  spellcheck={false}
                  readonly={fields.pending()}
                />
              </Field>
            </Show>
            <Field
              label="Value"
              hint="It cannot be read back once saved."
              error={fields.refused("value")}
            >
              <Input
                name="value"
                type="password"
                required
                autocomplete="off"
                readonly={fields.pending()}
              />
            </Field>
            <Field
              label="Hosts"
              hint="Where it may be sent, over HTTPS. One exact name a line, such as api.github.com."
              error={fields.refused("hosts")}
            >
              <FieldControl
                render={(part) => <Textarea {...part} rows={3} />}
                class="font-mono"
                name="hosts"
                required
                spellcheck={false}
                autocapitalize="off"
                readonly={fields.pending()}
                defaultValue={replaced?.hosts.join("\n")}
              />
            </Field>
            <Field
              label="Header"
              hint="The request header that carries it. Most services take authorization; some have their own, such as x-api-key."
              error={fields.refused("header")}
            >
              <Input
                name="header"
                class="font-mono"
                required
                autocomplete="off"
                autocapitalize="off"
                spellcheck={false}
                readonly={fields.pending()}
                defaultValue={replaced?.header ?? DEFAULT_SECRET_HEADER}
              />
            </Field>
          </>
        )}
      </FormDialog>
      <ConfirmDialog
        controller={confirmDelete}
        heading={(secret) => (
          <>
            Delete <span class="font-mono">{secret.name}</span>?
          </>
        )}
        confirm={(secret) => `Delete ${secret.name}`}
        act={remove}
        notice={() => notice}
      >
        {() => (
          <p>
            Running jobs lose it within a minute, once their Runner is connected. Queued jobs that
            name it wait until a Secret of that name is added again.
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}
