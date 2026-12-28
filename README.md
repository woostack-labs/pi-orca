# pi-orca

A Pi extension for Orca that shares provider quota signals across bots and workers on the same machine.

If one process confirms that a Codex subscription bucket is exhausted, the others can skip that bucket until reset. [pi-model-chain](https://github.com/woostack-labs/pi-model-chain) still chooses the model, effort, retries and fallback. This extension never sends a request of its own.

## Install

Use Node 24 or newer on macOS or Linux. Tested with Pi 1.11.0 and the [attempt hook in pi-model-chain #68](https://github.com/woostack-labs/pi-model-chain/pull/68). Install that exact revision, not a second copy alongside an older release. From this checkout, run in each participating Pi profile:

```sh
pi install git:github.com/woostack-labs/pi-model-chain@f41ddd1ffa430d04aa3037c147cd1a89c6d0c5bb
pi install .
pi list
```

Keep the checkout in place. Configure a [named chain or real-model fallback](https://github.com/woostack-labs/pi-model-chain/blob/f41ddd1ffa430d04aa3037c147cd1a89c6d0c5bb/docs/configuration.md). Without the hook, or for unmapped models, direct calls and cache warming, there is no sharing.

## Bind a quota pool

Generate a **non-secret random label once per account**. Give the same label to processes using that account. Never use credentials, an account ID or a personal identifier.

```sh
node -p "require('node:crypto').randomBytes(16).toString('hex')"
```

Set `PI_ORCA_SCOPES` in the environment that launches each Pi process, then restart it. Replace the placeholders with the label and the exact physical model ID from `pi --list-models`:

```sh
export PI_ORCA_SCOPES='[{"provider":"openai-codex","model":"<model-id>","account":"<32-lowercase-hex-digits>","bucket":"standard"}]'
```

Add one entry per model. Use the same bucket label only for models that draw from the same allowance (1–64 lowercase letters, digits, underscores or hyphens). Provider, account and bucket must all match to share. Pi does not identify the login in this hook. Only bind a provider with one known, stable login; change the label and restart when switching accounts. Leave uncertain targets out. Invalid lists, duplicate targets or multiple accounts for one provider disable sharing.

## What counts

Only the companion's `subscription-exhausted` result starts a cooldown: a failed `openai-codex-responses` stream with structured `usage_limit_reached` evidence and a verified future reset within 31 days. HTTP 429 alone, error text, billing failures and outages do not count. Transports that omit this evidence cannot trigger sharing.

At reset, the next real attempt gets a two-minute probe lease. A success clears the hold. An inconclusive probe releases the lease; an abandoned one expires. Late results cannot overwrite a newer lease. A session already on a backup follows model-chain's own probe schedule.

Processes must run as the same OS user and share a local state directory. The private SQLite file under `$XDG_STATE_HOME/pi-orca` (default `~/.local/state/pi-orca`) stores only a scope digest, a random generation and reset/lease times. Invalid records and resets older than 31 days are discarded. Unsafe or corrupt storage bypasses sharing; a lock timeout temporarily declines the attempt.

## Verify

Run `npm ci --ignore-scripts` then `npm run check`. The integration test installs the packed extension and pinned companion into empty profiles and runs independent Pi processes against a scripted offline provider. Store tests cover malformed state and stale completions. No live subscription or provider transport is tested.
