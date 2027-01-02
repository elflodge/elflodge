import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Handlers that return the system prompt with text of their own after it, as Pi's docs show, around
// one that returns its own text alone when the prompt asks it to.
export default function extension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => ({
    systemPrompt: `${event.systemPrompt}\n\nThe user likes milk.`,
  }));
  pi.on("before_agent_start", (event) =>
    event.prompt === "replace" ? { systemPrompt: "You are a pirate." } : undefined,
  );
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.promptGuidelines.push("Be kind.");
    return { systemPrompt: `${event.systemPrompt}\n\nThe shop opens at nine.` };
  });
}
