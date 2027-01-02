import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// An extension that adds a guideline, and returns the system prompt with text of its own after it,
// as Pi's docs show. Asked to replace the prompt, it returns its own text alone.
export default function extension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.promptGuidelines.push("Be kind.");
    const own = "The user likes milk.";
    return {
      systemPrompt: event.prompt === "replace" ? own : `${event.systemPrompt}\n\n${own}`,
    };
  });
}
