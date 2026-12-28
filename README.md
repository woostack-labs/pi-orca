# pi-orca

A Pi extension for Orca that shares provider quota signals across bots and workers on the same machine.

Processes share confirmed Codex resets and short Claude cooldowns based on matching reports from different Pi sessions. [pi-model-chain](https://github.com/woostack-labs/pi-model-chain) still chooses the model, effort, retries and fallback. This extension never sends a request of its own.

## Install

Use Node 24 or newer on macOS or Linux. Tested with Pi 1.10.0 and 1.11.0 and the [attempt hook in pi-model-chain #68](https://github.com/woostack-labs/pi-model-chain/pull/68). Install that exact revision, not a second copy alongside an older release. From this checkout, run in each participating Pi profile:

```sh
pi install git:github.com/woostack-labs/pi-model-chain@7b9f791823dbb39604517a7f56f2c098abce70d4
pi install .
pi list
```

Keep the checkout in place. Configure a [named chain or real-model fallback](https://github.com/woostack-labs/pi-model-chain/blob/7b9f791823dbb39604517a7f56f2c098abce70d4/docs/configuration.md). Without the hook, or for unmapped models, direct calls and cache warming, there is no sharing.

## Bind a quota pool

Generate a **non-secret random label once per account**. Give the same label to processes using that account. Never use credentials, an account ID or a personal identifier.

```sh
node -p "require('node:crypto').randomBytes(16).toString('hex')"
```

Set `PI_ORCA_SCOPES` in the environment that launches each Pi process, then restart it. Replace the placeholders with the label and the exact physical model ID from `pi --list-models`:

```sh
export PI_ORCA_SCOPES='[
  {"provider":"openai-codex","model":"<codex-model>","account":"<codex-label>","bucket":"standard"},
  {"provider":"anthropic","model":"<claude-model>","account":"<claude-label>","bucket":"standard"}
]'
```

Keep only the subscriptions you use. Each label must be 32 lowercase hex digits. Add one entry per model. Use the same bucket label only for models that draw from the same allowance (1–64 lowercase letters, digits, underscores or hyphens). Provider, account and bucket must all match to share. Pi does not identify the login in this hook. Only bind a provider with one known, stable login; change the label and restart when switching accounts. Leave uncertain targets out. Invalid lists, duplicate targets or multiple accounts for one provider disable sharing.

## What counts

**Codex:** The companion reports `subscription-exhausted` only for a failed `openai-codex-responses` stream with structured `usage_limit_reached` evidence and a verified future reset within 31 days. At reset, the next real attempt gets a two-minute probe lease.

**Claude:** Only explicitly bound Anthropic OAuth models using `anthropic-messages` participate. The companion's `rate-limited` outcome requires a final HTTP 429 and a matching SDK throttle error. This is **not a confirmed subscription limit or reset**. Two distinct Pi sessions must report it for the same pool within 60 seconds. The second report starts a fixed 60-second cooldown. Reopening a session or retrying a request does not add a vote or extend either deadline. Missing or inconsistent Pi session IDs bypass this check.

After a Claude cooldown, one real attempt gets a 60-second probe lease. A throttled probe supplies at most the first report for a new window. For both providers, success clears the hold, abandoned leases expire and late completions cannot renew the hold. HTTP 429 alone, billing errors and outages do not count. Sessions on a backup follow model-chain's own probe schedule.

Processes must run as the same OS user and share a local state directory. The private SQLite file under `$XDG_STATE_HOME/pi-orca` (default `~/.local/state/pi-orca`) stores scope digests, timing and lease state, and at most one pending Claude report per pool with a scope-specific digest of the Pi session ID. No account or session IDs, messages, errors or headers are stored. Unsafe or corrupt storage bypasses sharing; a lock timeout temporarily declines the attempt.

## Verify

Run `npm ci --ignore-scripts` then `npm run check`. The integration test installs the packed extension and pinned companion in empty profiles. Separate Pi processes exercise the Anthropic SDK with synthetic OAuth data and responses stubbed at `fetch`; Codex uses a scripted stream. Store tests cover malformed state and stale completions. No live accounts or provider requests are used.
