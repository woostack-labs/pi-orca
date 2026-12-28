import assert from "node:assert/strict";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";

// Keep Pi's Anthropic provider and SDK intact. Only the network boundary is synthetic.
export async function anthropic(scenario: string, dispatch: () => Promise<void>) {
  const credentials = new InMemoryCredentialStore();
  const oauth = scenario !== "api-key";
  await credentials.modify("anthropic", async () =>
    oauth
      ? {
          type: "oauth",
          access: "fixture-sk-ant-oat",
          refresh: "fixture",
          expires: Number.MAX_SAFE_INTEGER,
        }
      : { type: "api_key", key: "fixture" },
  );
  globalThis.fetch = async (_input, init) => {
    if (oauth) assert(new Headers(init?.headers).get("authorization")?.startsWith("Bearer "));
    await dispatch();
    if (scenario === "rate") return new Response("429", { status: 429 });
    if (scenario === "outage") return new Response("Unavailable", { status: 503 });
    if (scenario === "limit" || scenario === "corroborate") {
      return Response.json(
        {
          type: "error",
          error: { type: "rate_limit_error", message: "Too many requests" },
        },
        { status: 429 },
      );
    }
    const events = [
      {
        type: "message_start",
        message: {
          id: "fixture",
          role: "assistant",
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    return new Response(
      events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  return credentials;
}
