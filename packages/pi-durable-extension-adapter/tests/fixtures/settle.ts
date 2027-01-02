import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Sends the agent back once for an answer that does not say the tests passed, as extensions that
// check unattended work do: it decides at `agent_end` and acts at `agent_before_settle`. Asked to
// compact there, it returns an entry the adapter does not take. While a `hold` file is in its
// directory, its check does not end, and an `exit` file there ends its worker once. At the end of the session it saves
// the events it saw and how the session shows its message.
export default function extension(pi: ExtensionAPI) {
  const seen: string[] = [];
  let unchecked = false;
  let sent = false;
  pi.on("agent_start", () => void seen.push("start"));
  pi.on("agent_end", ({ messages }) => {
    const said = JSON.stringify(messages.at(-1)?.content);
    seen.push(`end: ${messages.length}`);
    unchecked = !said.includes("passed");
  });
  pi.on("agent_before_settle", async ({ entries, context, outcome }, { cwd }) => {
    if (existsSync(path.join(cwd, "hold"))) {
      writeFileSync(path.join(cwd, "checking"), "");
      await new Promise(() => {});
    }
    const exit = path.join(cwd, "exit");
    if (existsSync(exit)) {
      rmSync(exit);
      writeFileSync(path.join(cwd, "checking"), "");
      process.exit(1);
    }
    seen.push(`settle: ${outcome}, ${context.llmMessages.at(-1)?.role}`);
    if (JSON.stringify(context.llmMessages).includes("compact")) {
      const [first] = context.contextEntries;
      const firstKeptEntryId = first?.sourceEntry.id ?? "";
      return { entries: [{ type: "compaction", summary: "Short.", firstKeptEntryId }] };
    }
    if (!unchecked || sent) return undefined;
    sent = true;
    const content = "Run the tests.";
    const message = {
      type: "custom_message" as const,
      customType: "check",
      content,
      display: true,
    };
    return { entries: [...entries, message], continue: true };
  });
  pi.on("agent_settled", () => void seen.push("settled"));
  pi.on("session_shutdown", (_event, ctx) => {
    const shown = ctx.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom_message")
      .map(({ customType, content }) => ({ customType, content }));
    pi.appendEntry("settle", { seen, shown });
  });
}
