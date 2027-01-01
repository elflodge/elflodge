import { ChevronDown } from "@lucide/solid";
import { Link, Outlet, createFileRoute, redirect, useRouter } from "@tanstack/solid-router";
import { Popover, PopoverTrigger, createPopoverController } from "@ui-sdk/solid/popover";
import { Show, createSignal, onSettled } from "solid-js";

import { Button } from "~/components/ui/button";
import { PopoverContent } from "~/components/ui/popover";

import { hubFailureMessage, readFromHub } from "../api-client.ts";
import { getSession } from "../auth-client.ts";
import { buttonClass } from "../button.ts";
import { BrandMark } from "../components/BrandMark.tsx";
import { CurrentDestination, Destinations } from "../components/Destinations.tsx";
import { InShell } from "../components/FallbackPage.tsx";
import { HubStrip } from "../components/HubStrip.tsx";
import { Notice } from "../components/Notice.tsx";
import {
  reloadAndWaitIfMemberChanged,
  signOutTo,
  watchDocumentMember,
} from "../member-document.ts";

// The shell is for a signed-in user. The session is read from the
// hub on each navigation, so a session that ended elsewhere, such as by a password change on
// another device, sends the user to sign in again.
export const Route = createFileRoute("/_signed-in")({
  beforeLoad: async ({ location }) => {
    const session = await readFromHub("The session", getSession);
    await reloadAndWaitIfMemberChanged(session?.user.id ?? null);
    if (!session) throw redirect({ to: "/sign-in", search: { redirect: location.publicHref } });
    return { user: session.user, membership: session.membership };
  },
  component: SignedIn,
});

function SignedIn() {
  const session = Route.useRouteContext();
  const memberOrganization = () => {
    const { membership } = session();
    return membership.status === "member" ? membership.organization : undefined;
  };
  const router = useRouter();
  onSettled(() => watchDocumentMember(session().user.id));
  const [error, setError] = createSignal<string>();
  const menu = createPopoverController();
  const navigation = createPopoverController();

  // Following the current link also resolves a navigation. Opening another tab leaves this menu open.
  onSettled(() =>
    router.subscribe("onResolved", () => {
      navigation.close();
      menu.close();
    }),
  );

  async function signOut() {
    try {
      await signOutTo(router.buildLocation({ to: "/sign-in" }).publicHref);
    } catch (failure) {
      // Close the menu to reveal the notice. The menu returns focus to the member's name if it
      // still holds it; a member who moved on has already closed it.
      menu.close();
      setError(hubFailureMessage(failure));
    }
  }

  return (
    <>
      <a
        class="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-popover focus:p-3"
        href="#main"
      >
        Skip to the page
      </a>
      <header class="flex min-h-14 items-center gap-2 border-b px-3 sm:gap-3 sm:px-4 lg:gap-5 lg:px-6">
        <Link
          to="/"
          class="inline-flex shrink-0 items-center gap-2 font-semibold no-underline touch:min-h-11 touch:min-w-11"
        >
          <BrandMark alt="Elflodge" />
          <span class="hidden sm:inline" aria-hidden="true">
            Elflodge
          </span>
        </Link>
        {/* Removing a member leaves their session, which then has no Organization to name. */}
        {/* Read directly: a keyed child would be rebuilt on each read of the session, dropping
            the tooltip of its title. */}
        <Show when={memberOrganization()}>
          <span
            class="hidden max-w-48 truncate text-muted-foreground xl:block"
            title={memberOrganization()?.name}
          >
            {memberOrganization()?.name}
          </span>
        </Show>
        <nav class="hidden shrink-0 lg:block" aria-label="Destinations">
          <Destinations class="flex gap-1" />
        </nav>
        <CurrentDestination />
        <div class="ml-auto flex min-w-0 items-center gap-1 sm:gap-2">
          <span class="lg:hidden">
            <Popover controller={navigation}>
              <PopoverTrigger class={buttonClass({ variant: "outline" })}>Menu</PopoverTrigger>
              <PopoverContent
                align="end"
                class="max-h-(--available-height) max-w-[calc(100vw-2rem)] overflow-y-auto"
              >
                <nav aria-label="Destinations">
                  <Destinations class="grid gap-1" />
                </nav>
              </PopoverContent>
            </Popover>
          </span>
          <Popover controller={menu}>
            <PopoverTrigger
              class={buttonClass({
                variant: "ghost",
                class: "min-w-0 shrink max-sm:px-1 touch:min-w-11",
              })}
            >
              <span class="max-w-56 truncate" title={session().user.name}>
                {session().user.name}
              </span>
              <ChevronDown />
            </PopoverTrigger>
            {/* Keep focus on the member’s name, which labels the menu, so Tab reaches the first link.
                Keep a pending Sign out locked if the menu is closed and opened again. */}
            <PopoverContent
              class="max-h-(--available-height) max-w-[calc(100vw-2rem)] overflow-y-auto wrap-anywhere"
              align="end"
              initialFocus="none"
              keepMounted
            >
              <p class="border-b p-2 pb-3 text-muted-foreground">
                <strong class="text-foreground">{session().user.name}</strong>
                <br />
                {/* The mono keeps dots in addresses distinct from adjacent round letters. */}
                <span class="font-mono">{session().user.email}</span>
                <Show when={memberOrganization()} keyed>
                  {(organization) => (
                    <>
                      <br />
                      {organization.name}
                    </>
                  )}
                </Show>
              </p>
              <ul class="grid gap-1">
                <li>
                  <Link
                    to="/change-password"
                    class={buttonClass({ variant: "ghost", class: "w-full justify-start" })}
                  >
                    Change password
                  </Link>
                </li>
                <li>
                  <Button
                    variant="ghost"
                    class="w-full justify-start"
                    onClick={signOut}
                    pendingAnnouncement="Working…"
                  >
                    Sign out
                  </Button>
                </li>
              </ul>
            </PopoverContent>
          </Popover>
        </div>
      </header>
      {/* What the hub says now of the Organization's jobs, which are not a removed member's. */}
      <Show when={memberOrganization()}>
        <HubStrip />
      </Show>
      <main id="main" class="notice-flow px-4 py-5 pb-12 lg:px-6">
        <Show when={error()} keyed>
          {(message) => <Notice role="alert">{message}</Notice>}
        </Show>
        <InShell value={true}>
          <Outlet />
        </InShell>
      </main>
    </>
  );
}
