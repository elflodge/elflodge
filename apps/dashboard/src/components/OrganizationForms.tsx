import type { JSX } from "@solidjs/web";
import { useMutation } from "@tanstack/solid-query";
import type { DialogController } from "@ui-sdk/solid/dialog";
import { Field as SDKField, FieldDescription, FieldLabel } from "@ui-sdk/solid/field";
import { For, Show, createMemo, createSignal, createUniqueId, untrack } from "solid-js";

import * as UI from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";

import { HUB_DEADLINE_MS } from "../api-client.ts";
import { authClient, hasAuthCode, isAuthAccessError } from "../auth-client.ts";
import { fieldText, GIVEN_NAME, type FormRefusal } from "../form.ts";
import { DATE_TIME_ZONED } from "../format.ts";
import { isLoopback } from "../hub-address.ts";
import {
  ROLE_LABEL,
  asRole,
  invitationLink,
  rolesOf,
  type Member,
  type MemberRole,
} from "../organization.ts";
import { CopyableCode } from "./CopyButton.tsx";
import { Field } from "./Field.tsx";
import { FormDialog } from "./FormDialog.tsx";
import { Instant } from "./Instant.tsx";

/** The role a form's checked Role choice names; the choices are required, so one is checked. */
function chosenRole(form: FormData): MemberRole | undefined {
  return rolesOf(fieldText(form, "role"))[0];
}

// A roster refresh updates the draft before sending and after refusal. While the Hub
// answers, both the selected role and the roles offered belong to the form that was sent.
function whileEditing<T>(read: () => T, readOnly: () => boolean) {
  return createMemo((previous: T | undefined) =>
    readOnly() && previous !== undefined ? previous : read(),
  );
}

function RoleChoices(props: {
  owner: boolean;
  own?: boolean;
  readOnly: boolean;
  value?: MemberRole | null;
  defaultValue?: MemberRole;
  choose?: (role: MemberRole | null) => void;
}) {
  const owner = whileEditing(
    () => props.owner,
    () => props.readOnly,
  );
  return (
    <Field label="Role">
      <RadioGroup
        name="role"
        required
        readOnly={props.readOnly}
        defaultValue={props.defaultValue}
        value={props.value}
        onValueChange={(role) => props.choose?.(rolesOf(role ?? "")[0] ?? null)}
      >
        <For
          each={owner() ? (["member", "admin", "owner"] as const) : (["member", "admin"] as const)}
        >
          {(role) => (
            <SDKField
              render={(part) => (
                <UI.Field
                  {...part}
                  role={undefined}
                  orientation="horizontal"
                  class="relative min-h-8 touch:min-h-11"
                />
              )}
            >
              <RadioGroupItem class="z-10" value={role} />
              <UI.FieldContent>
                {/* The permission description is part of the target. Keep the radio above the label. */}
                <FieldLabel
                  render={(part) => (
                    <UI.FieldLabel
                      {...part}
                      class="after:absolute after:inset-0 after:cursor-pointer"
                    />
                  )}
                >
                  {ROLE_LABEL[role]}
                </FieldLabel>
                <FieldDescription render={(part) => <UI.FieldDescription {...part} />}>
                  {role === "member"
                    ? "Submits, reads and controls jobs and Batches. Each job spends money on models. Sees Runners and members."
                    : role === "admin"
                      ? "Also manages API keys, reads Usage, sets the spend limit, removes Runners, invites and removes members and changes their roles, owners excepted."
                      : `Also invites, changes and removes owners${props.own ? "." : ", you included."}`}
                </FieldDescription>
              </UI.FieldContent>
            </SDKField>
          )}
        </For>
      </RadioGroup>
    </Field>
  );
}

export function InvitationAddressNote() {
  return (
    <Show when={isLoopback(window.location.hostname)}>
      <p class="max-w-prose">
        This page's address reaches the hub only from this machine. Replace it with the address the
        invited person will use.
      </p>
    </Show>
  );
}

export function InviteMember(props: {
  controller: DialogController;
  withdrawn: () => string | undefined;
  organizationId: string;
  owner: boolean;
  refreshInvites: () => void;
  refreshSession: () => void;
}) {
  const inviting = useMutation(() => ({
    mutationFn: (input: { email: string; role: MemberRole; organizationId: string }) =>
      // Better Auth's client has no deadline of its own, and the dialog waits for this call.
      authClient.organization.inviteMember({
        ...input,
        fetchOptions: { timeout: HUB_DEADLINE_MS },
      }),
  }));
  const instructionsId = createUniqueId();
  async function invite(element: HTMLFormElement) {
    const form = new FormData(element);
    const email = fieldText(form, "email");
    const role = chosenRole(form) ?? "member";
    try {
      const answer = await inviting.mutate({
        email,
        role,
        organizationId: props.organizationId,
      });
      return {
        link: invitationLink(answer.id),
        email: answer.email,
        role,
        expires: answer.expiresAt,
      };
    } catch (error) {
      if (isAuthAccessError(error) || hasAuthCode(error, "MEMBER_NOT_FOUND"))
        props.refreshSession();
      throw error;
    } finally {
      // Also after a failure that is not a refusal, which may come after the invitation was made.
      props.refreshInvites();
    }
  }
  return (
    <FormDialog
      controller={props.controller}
      heading={() => "Invite a member"}
      confirm="Create invitation"
      withdrawn={props.withdrawn}
      refusal={(error) => {
        let message;
        if (hasAuthCode(error, "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION"))
          message = "This address is already a member.";
        else if (hasAuthCode(error, "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION"))
          message = props.owner
            ? "This address already has a pending invitation."
            : "This address already has a pending invitation. If you can't see it in the list, ask an owner to review it.";
        if (message) return { fields: new Map([["email", message]]), alert: undefined };
        return undefined;
      }}
      send={invite}
      answer={{
        heading: (created) => (
          <>
            The invitation for <span class="font-mono">{created.email}</span>
          </>
        ),
        children: (created, focus) => (
          <>
            <CopyableCode
              name="Invitation link"
              text={created.link.href}
              label="Copy the link"
              describedBy={instructionsId}
              buttonRef={focus.buttonRef}
            >
              <Show when={isLoopback(created.link.hostname)} fallback={created.link.origin}>
                <mark class="placeholder">{created.link.origin}</mark>
              </Show>
              {created.link.pathname}
              {created.link.hash}
            </CopyableCode>
            <InvitationAddressNote />
            <p id={instructionsId}>
              Send this link to <span class="font-mono">{created.email}</span> yourself. It works
              once, until <Instant value={created.expires} format={DATE_TIME_ZONED} />, and lets
              them join as {asRole(created.role)}. It stays under Invitations until then.
            </p>
          </>
        ),
      }}
    >
      {(fields) => (
        <>
          <p>
            The hub sends no email. You get a link to send them yourself. To change a pending
            invitation, revoke it first and then invite the address again.
          </p>
          <Field label="Email" error={fields.refused("email")}>
            <Input name="email" type="email" required readonly={fields.pending()} />
          </Field>
          <RoleChoices owner={props.owner} defaultValue="member" readOnly={fields.pending()} />
        </>
      )}
    </FormDialog>
  );
}

export function RenameOrganization(props: {
  controller: DialogController;
  withdrawn: () => string | undefined;
  name: string;
  rename: (name: string) => Promise<void>;
  notice: () => HTMLElement | undefined;
}) {
  return (
    <FormDialog
      controller={props.controller}
      heading={() => "Rename the Organization"}
      confirm="Rename"
      withdrawn={props.withdrawn}
      send={(form) => props.rename(fieldText(new FormData(form), "name"))}
      notice={props.notice}
    >
      {(fields) => (
        <Field label="Name">
          <Input
            name="name"
            {...GIVEN_NAME}
            // The name as the dialog opens; a session read while it is open leaves the draft.
            defaultValue={untrack(() => props.name)}
            required
            readonly={fields.pending()}
          />
        </Field>
      )}
    </FormDialog>
  );
}

/**
 * The role of the member the dialog opened for, one for the members list. What it reads of them while
 * open comes from `current`, the roster as last read, and `member` as at the press when the
 * roster no longer lists them.
 */
export function ChangeRole(props: {
  controller: DialogController<Member>;
  owner: boolean;
  own: (member: Member) => boolean;
  current: (member: Member) => Member;
  withdrawn: (member: Member) => string | undefined;
  change: (member: Member, role: MemberRole) => Promise<void>;
  refusal: (error: unknown) => FormRefusal | undefined;
  consequences: (member: Member, role: MemberRole) => JSX.Element;
  notice: () => HTMLElement | undefined;
}) {
  return (
    <FormDialog
      controller={props.controller}
      heading={(member) =>
        props.own(member)
          ? "Change your role"
          : `Change the role of ${props.current(member).user.name}`
      }
      confirm="Change role"
      withdrawn={props.withdrawn}
      refusal={props.refusal}
      send={async (form, member) => {
        const current = props.current(member);
        const role = chosenRole(new FormData(form));
        // The role the member has now sends nothing.
        if (!role || role === current.role) return false;
        return props.change(current, role);
      }}
      notice={props.notice}
    >
      {(fields, member) => (
        <RoleFields
          readOnly={fields.pending()}
          member={props.current(member)}
          own={props.own(member)}
          owner={props.owner}
          consequences={props.consequences}
        />
      )}
    </FormDialog>
  );
}

function RoleFields(props: {
  readOnly: boolean;
  member: Member;
  own: boolean;
  owner: boolean;
  consequences: (member: Member, role: MemberRole) => JSX.Element;
}) {
  const role = whileEditing(
    () => props.member.role,
    () => props.readOnly,
  );
  // A newly read role replaces any draft based on the old one, even while this dialog stays open.
  const [choice, setChoice] = createSignal<MemberRole | null>(
    () => rolesOf(role()).find((each) => each === role()) ?? null,
  );
  const consequences = () => {
    const selected = choice();
    return selected && props.consequences(props.member, selected);
  };
  return (
    <>
      <Show when={rolesOf(role()).length > 1}>
        <p>
          {props.own ? "Your" : "Their"} role is {rolesOf(role()).join(" and ")} together; choosing
          one replaces {rolesOf(role()).length === 2 ? "both" : "them all"}.
        </p>
      </Show>
      <RoleChoices
        owner={props.owner}
        own={props.own}
        value={choice()}
        choose={setChoice}
        readOnly={props.readOnly}
      />
      {consequences()}
      <Show when={props.own}>
        <p>Once you change your own role, you cannot change it back yourself.</p>
      </Show>
    </>
  );
}
