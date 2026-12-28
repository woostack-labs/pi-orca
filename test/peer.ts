// A fresh offline SDK process. The parent sees only physical dispatch IDs and lifecycle markers.
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { mock } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const [route, scenario, epoch, provider] = process.argv.slice(2);
const cwd = process.cwd();
const agentDir = getAgentDir();
const settingsManager = SettingsManager.inMemory({
  packages: SettingsManager.create(cwd, agentDir).getPackages(),
  retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, provider: { maxRetries: 0 } },
  compaction: { enabled: false },
});
const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, "auth.json"),
  modelsPath: null,
  refreshOnCreate: false,
});

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
let attempts = 0;
modelRuntime.registerProvider(provider, {
  api: scenario === "other-api" ? "openai-completions" : "openai-codex-responses",
  apiKey: "fixture",
  baseUrl: "https://fixture.invalid",
  models: ["a", "b"].map((id) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1024,
    cost,
  })),
  streamSimple(model, _context, options) {
    const first = ++attempts === 1;
    const hold = first && scenario === "race" ? once(process, "message") : undefined;
    const stream = createAssistantMessageEventStream();
    if (scenario === "crash" && model.id === "a") {
      process.send!({ model: model.id }, () => process.exit(42));
      return stream;
    }
    process.send!({ model: model.id });
    const failures: Record<string, string> = {
      confirmed: "usage_limit_reached",
      unverified: "usage_limit_reached",
      rate: "429",
      outage: "503",
      billing: "billing",
    };
    const error = first && model.id === "a" ? failures[scenario] : undefined;
    const message: AssistantMessage = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now() + attempts,
      content: [{ type: "text", text: "fixture" }],
      stopReason: error ? "error" : "stop",
      ...(error ? { errorMessage: error } : {}),
      usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
    };
    void (async () => {
      if (hold) await hold;
      if (error) {
        await options?.onProviderStreamEvent?.(
          {
            type: "error",
            error: {
              code: error,
              ...(scenario === "unverified" ? {} : { resets_at: Date.now() / 1000 + 60 }),
            },
          },
          model,
        );
      }
      stream.push({ type: "start", partial: message });
      if (error) stream.push({ type: "error", reason: "error", error: message });
      else stream.push({ type: "done", reason: "stop", message });
      stream.end();
    })();
    return stream;
  },
});

const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noSkills: true,
  noThemes: true,
  noPromptTemplates: true,
  noContextFiles: true,
});
await loader.reload();
assert.equal(loader.getExtensions().errors.length, 0);
assert.equal(loader.getExtensions().extensions.length, 2);
const { session } = await createAgentSession({
  cwd,
  agentDir,
  resourceLoader: loader,
  modelRuntime,
  settingsManager,
  model: modelRuntime.getModel(provider, "a")!,
  thinkingLevel: "off",
  sessionManager: SessionManager.inMemory(cwd),
  tools: [],
});
let errors = 0;
try {
  await session.bindExtensions({
    mode: "print",
    onError() {
      errors++;
    },
  });
  if (route === "named") await session.setModel(modelRuntime.getModel("chain", "pair")!);
  mock.timers.enable({ apis: ["Date"], now: Number(epoch) });
  if (scenario === "race") {
    const start = once(process, "message");
    process.send!("ready");
    await start;
  }
  await session.prompt("fixture");
  assert.equal(errors, 0);
  const last = session.messages.at(-1);
  assert(last?.role === "assistant" && last.stopReason === "stop");
  process.send!("settled");
} finally {
  await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
  process.disconnect!();
}
