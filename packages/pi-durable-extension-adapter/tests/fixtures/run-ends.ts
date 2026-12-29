import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// An extension that records each run's start and end, the end by the messages it is given, which it
// saves at the end of the session.
export default function extension(pi: ExtensionAPI) {
  const runs: string[] = [];
  pi.on("agent_start", () => void runs.push("start"));
  pi.on("agent_end", ({ messages }, ctx) => {
    const said = messages.flatMap((message) => {
      if (message.role === "user") return [`${message.content}`];
      if (message.role !== "assistant") return [];
      return [message.errorMessage ?? message.stopReason];
    });
    runs.push(`end${ctx.isIdle() ? " idle" : ""}: ${said.join(", ")}`);
  });
  pi.on("agent_settled", ({ aborted }) => void runs.push(aborted ? "settled, aborted" : "settled"));
  pi.on("session_shutdown", () => pi.appendEntry("runs", runs));
}
