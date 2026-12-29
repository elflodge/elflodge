import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// An extension that records each run's start and end, the end as its last message tells it, which it
// saves at the end of the session.
export default function extension(pi: ExtensionAPI) {
  const ends: string[] = [];
  pi.on("before_agent_start", ({ prompt }) => void ends.push(`start ${prompt}`));
  pi.on("agent_end", async ({ messages }) => {
    // Handlers are waited for, so what comes next is recorded after this.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const last = messages.at(-1);
    if (last?.role !== "assistant") return;
    const error = last.errorMessage === undefined ? "" : `: ${last.errorMessage}`;
    ends.push(`end ${last.stopReason}${error}`);
  });
  pi.on("agent_settled", ({ aborted }) => void ends.push(aborted ? "settled, aborted" : "settled"));
  pi.on("session_shutdown", () => pi.appendEntry("ends", ends));
}
