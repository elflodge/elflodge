import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// An extension that adds a guideline, and returns the system prompt with text of its own after it,
// as Pi's docs show.
export default function extension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.promptGuidelines.push("Be kind.");
    return { systemPrompt: `${event.systemPrompt}\n\nThe user likes milk.` };
  });
}
