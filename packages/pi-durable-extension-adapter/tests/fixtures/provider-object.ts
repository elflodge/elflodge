import { basename } from "node:path";

import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Three ways to bring models: a provider of its own as an object, whose list it fetches; a copy of
// one of Pi's with another stream; and settings that fetch their list.
export default function extension(pi: ExtensionAPI) {
  let owner = "";
  pi.on("session_start", (_event, ctx) => {
    owner = basename(ctx.cwd);
    // Looks models up while its own providers' keys are being read, as an extension that picks one.
    ctx.modelRegistry.getAvailable();
  });
  const faux = createFauxCore({
    provider: "objects",
    api: "objects",
    models: [{ id: "echo" }, { id: "fetched" }],
  });
  const [echo, fetched] = faux.models;
  let models = [echo];
  let listed = [echo];
  const answer =
    (label: string): typeof faux.streamSimple =>
    (model, transcript, options) => {
      const last = transcript.messages.at(-1);
      const text = last?.role === "user" ? contentText(last.content) : "";
      faux.setResponses([fauxAssistantMessage(`${owner} ${label} ${options?.apiKey}: ${text}`)]);
      return faux.streamSimple({ ...model, api: faux.api }, transcript, options);
    };

  pi.registerProvider({
    id: "objects",
    name: "Objects",
    auth: {
      apiKey: {
        name: "Objects key",
        async resolve({ ctx, credential }) {
          const key = credential?.key ?? (await ctx.env("OBJECTS_KEY"));
          return key ? { auth: { apiKey: key } } : undefined;
        },
      },
      oauth: {
        name: "Objects account",
        login: () => Promise.reject(new Error("Signs in with Pi")),
        refresh: async ({ refresh }) => ({
          type: "oauth",
          access: `renewed by ${refresh}`,
          refresh: "next",
          expires: Date.now() + 3_600_000,
        }),
        toAuth: async ({ access }) => ({ apiKey: access }),
      },
    },
    getModels: () => models,
    async refreshModels(context) {
      if (!context.allowNetwork) return;
      await context.publish({ update: () => void (models = [echo, fetched]) });
    },
    stream: answer("object"),
    streamSimple: answer("object"),
  });
  pi.registerProvider({ ...openaiProvider(), streamSimple: answer("copy") });
  pi.registerProvider("listed", {
    api: faux.api,
    baseUrl: "https://listed.example",
    apiKey: "unused",
    models: [echo],
    streamSimple: answer("settings"),
    refreshModels: async ({ allowNetwork }) => {
      if (allowNetwork) listed = [echo, fetched];
      return listed;
    },
  });
}
