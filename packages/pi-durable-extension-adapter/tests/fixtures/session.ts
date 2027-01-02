import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Saves, at the end of the session, what it reads of the session as a whole.
export default function extension(pi: ExtensionAPI) {
  pi.on("session_shutdown", (_event, { sessionManager }) =>
    pi.appendEntry("session", {
      header: sessionManager.getHeader(),
      leaf: sessionManager.getLeafEntry()?.id === sessionManager.getLeafId(),
      messages: sessionManager.buildSessionProjection().messages.map((message) => message.role),
    }),
  );
}
