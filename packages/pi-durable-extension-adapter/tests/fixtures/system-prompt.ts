import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Handlers that add to the system prompt in the two ways Pi's docs give, returning it and setting
// `forceSystemPrompt`, around one that returns its own text alone when the prompt asks it to.
export default function extension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => ({
    systemPrompt: `${event.systemPrompt}\n\nThe user likes milk.`,
  }));
  pi.on("before_agent_start", (event) =>
    event.prompt === "replace" ? { systemPrompt: "You are a pirate." } : undefined,
  );
  pi.on("before_agent_start", (event) => {
    const options = event.systemPromptOptions;
    options.promptGuidelines.push("Be kind.");
    options.forceSystemPrompt = `${event.systemPrompt}\n\nThe shop opens at nine.`;
  });
}
