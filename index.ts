import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AttemptService, OfferAttemptService } from "@howarewoo/pi-model-chain";
import { bindings } from "./src/bindings.ts";
import { begin } from "./src/store.ts";

export default function orca(pi: ExtensionAPI) {
  const scopes = bindings(process.env.PI_ORCA_SCOPES);
  if (!scopes.size) return;

  const root = process.env.XDG_STATE_HOME;
  const dir = join(root && isAbsolute(root) ? root : join(homedir(), ".local/state"), "pi-orca");
  const service: AttemptService = {
    async begin({ provider, model, api }) {
      if (api !== "openai-codex-responses") return;
      const scope = scopes.get(JSON.stringify([provider, model]));
      if (scope) return begin(dir, scope);
    },
  };
  // Pi's event bus is local and does not await subscribers.
  pi.events.on("model-chain.attempt.v1", (offer) => {
    if (typeof offer === "function") (offer as OfferAttemptService)(service);
  });
}
