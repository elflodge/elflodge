import { Outlet, createFileRoute, useRouteContext } from "@tanstack/solid-router";
import { Show } from "solid-js";

import { FallbackPage } from "../../components/FallbackPage.tsx";
import { Notice } from "../../components/Notice.tsx";
import {
  canManageKeys,
  canReadUsage,
  canSetDefaultModel,
  canSetSecrets,
} from "../../permissions.ts";

// The pages about the Organization. A member removed from it keeps their session, and with it their
// password, which they can still change; these pages are no longer theirs.
export const Route = createFileRoute("/_signed-in/_member")({
  beforeLoad: ({ context: { membership } }) => {
    const member = membership.status === "member" ? membership : undefined;
    return {
      member,
      managesKeys: canManageKeys(membership),
      readsUsage: canReadUsage(membership),
      setsDefaultModel: canSetDefaultModel(membership),
      setsSecrets: canSetSecrets(membership),
    };
  },
  component: Member,
});

function Member() {
  const session = useRouteContext({ from: "/_signed-in" });
  return (
    <Show
      when={session().membership.status === "member"}
      fallback={
        <FallbackPage heading="Organization access" focusHeading>
          <Notice role="alert">
            {session().membership.status === "hubNotSetUp"
              ? "The hub is not set up."
              : "This account is no longer a member of the Organization."}
          </Notice>
        </FallbackPage>
      }
    >
      <Outlet />
    </Show>
  );
}
