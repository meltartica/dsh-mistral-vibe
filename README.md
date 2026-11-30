# dsh-mistral-vibe

Mistral Vibe in DeepSeek Harness: a provider route for [Mistral La Plateforme](https://docs.mistral.ai/)
that ships the current Vibe model catalogue, maps each model's thinking levels onto
`reasoning_effort`, streams reasoning back as a thinking block, and gives the route a
real settings page.

Self-contained by design: no imports from `@deepseek-ai/*` or `pi-ai`, no install-time
dependencies. The two schema helpers it needs are vendored under `vendor/`.

## Features

- **One provider route, `mistral-vibe`** — chat and streaming through
  `POST /v1/chat/completions`, with tool calls, usage, and `providerRetryPolicy`.
- **Thinking levels per model**, taken from what the catalogue actually publishes:
  `off` → `reasoning_effort: "none"`, `low`/`medium`/`high`/`max` sent verbatim. A model
  with no ladder gets no level control and never receives an unsupported effort.
- **Reasoning streamed as a block**, not as text: `delta.content` arrays of
  `{type: "thinking"}` become `reasoning-delta`, so the harness renders them as thinking.
- **A model list that is data, not code.** One fetch writes the whole list
  (shipped rows + everything the API reported) into the row's `modelsJson`; the chat
  picker, the settings page and id resolution all read that store, so nothing has to be
  fetched twice.
- **One row per model.** `/v1/models` lists every alias as its own row (64 rows for 13
  models, `type: "base"` on all of them); discovery unions each row with its `aliases`
  array and emits one entry per model.
- **`models.dev` supplies the ladder**, read field by field rather than guessed from
  ids: `type` for chattability, `modalities.input` for vision (`attachment: true` is
  also set on pdf/audio-only models), `limit.*` for the windows, `reasoning_options` for
  the levels. The catalogue is a build-time snapshot of that record; a live
  `/v1/models` read outranks it on vision, so a capability change does not have to wait
  for a release.
- **Two routes, two allowances.** A Studio key adds a second provider id,
  **Mistral Vibe (Studio)**, which authenticates with that key and never borrows the
  Vibe Code one — so a request through it spends the API allowance on purpose. With no
  Studio key the route advertises no models and stays out of the picker.
- **A settings page** at Settings → **Mistral Vibe**: both credentials with an eye toggle,
  the endpoint, and the model list with its ladder, modality and window on every row.
- **Secrets stay out of the row file.** A saved key goes to the credential store; the
  YAML keeps only the reference.
- **A live allowance meter.** `GET /v1/billing/budget` answers both of Mistral's
  buckets, so a pill left of the composer shows the one this route debits — API after
  a pasted key, Vibe while a `credentialCommand` mints a session credential — with both
  buckets and the reset date under the cursor. It reads this plugin's own route, not
  the session, so it does not depend on which model is selected. The route still
  captures rate-limit headers per credential and refuses a call locally when a header
  already reported `remaining: 0`, so one key running dry never strands the other.

## Install

Requires DeepSeek Harness with the `dsh` CLI.

```sh
# from a directory containing this repo (or publish it, then use the bare name);
# <name> is the profile you boot, e.g. `web`
dsh plugin --profile <name> add ./dsh-mistral-vibe
dsh --profile <name>
```

Then open Settings → **Models**, pick **Mistral Vibe**, and paste a Vibe Code API key.

### Other install methods

From a packed tarball (`npm run pack` produces `dsh-mistral-vibe-<version>.tgz`):

```sh
dsh plugin --profile <name> add ./dsh-mistral-vibe-<version>.tgz
```

This package is not built: `lib/` is the shipped source, so a profile loads exactly what
is in the repo.

## Configuration

Settings → **Mistral Vibe** owns every field. The same row is editable in
`cordis.patch.yml` if you prefer text.

| field | default | meaning |
| --- | --- | --- |
| `displayName` | `Mistral Vibe` | the label the picker shows for this route |
| `baseURL` | `https://api.mistral.ai/v1` | chat and model-list endpoint |
| `apiKey` | — | Vibe Code key, sent as `Authorization: Bearer` |
| `studioApiKey` | — | Studio/API key: authenticates the second route, and reads the budget; falls back to the Vibe Code key for the read |
| `apiKeyEnv` | `MISTRAL_API_KEY` | credential-store name consulted when the row is empty |
| `disabledModels` | `[]` | ids hidden from the picker, still listed on the page |
| `modelsJson` | `""` | the stored model list, written by **Fetch available models** |
| `credentialCommand` | `""` | shell command whose first output line is the bearer to send, re-read once a minute |
| `bypassRewrite` | `true` | send `x-bili-passthrough: 1` so an in-process rewriter relays the body verbatim |

Both keys are `role("secret")` and `volatile()`. The page never receives either value —
it gets `hasKey` / `hasStudioKey` booleans.

### Fetching the model list

**Fetch available models** calls `GET /v1/models` with the draft key, merges the answer
into the stored list, and saves it. What lands in the store:

- rows the shipped catalogue already serves, with their real limits and ladder;
- rows Mistral serves that the bundle does not ship, marked **new**;
- nothing that models.dev calls an `embedding`, `speech` or `transcription` record.

If the row cannot be written (read-only profile), the page says so instead of silently
dropping the result.

### Exposed deployments (HTTP/S, not just loopback)

The settings routes answer any caller: the page is served by the same web server,
and a web UI exposed over HTTP/S works with no extra setup. There is no token to
configure and no loopback check — the page carries nothing to set up.

### Thinking levels

A level is sent only when the model publishes one:

| model | levels | wire |
| --- | --- | --- |
| `deepseek-v4-1-flash-1017` | off, low, high, max | `none`, `low`, `high`, `max` |
| `mistral-large-4` | low, medium, high | verbatim |
| `mistral-medium-2604` | off, high | `none`, `high` |
| `codestral-2508`, `ministral-*`, `voxtral-*` | none | no `reasoning_effort` |

## Development

```sh
npm test                 # host + client suites, offline
npm run test:host        # adapter, discovery, settings, wire encoding
npm run test:client      # the browser half, rendered against a React stub
npm run test:contract    # the emitted stream, through the harness's own assembler
npm run check            # node --check both halves, then the suites and the audit
npm run audit:harness    # run this adapter through the installed harness's own validators
npm run sync:models      # rewrite MODEL_CATALOGUE from models.dev
npm run probe            # live /v1/models read with the stored key
npm run stamp            # rewrite the BUILD stamp in lib/index.js
```

Layout:

```
lib/index.js       host half: adapter, catalogue, discovery, HTTP surface
lib/client.js      browser half: the settings page and its nav glyph
vendor/            schemastery + cosmokit, vendored as ESM
locale/            en/zh titles for the settings entry
scripts/           sync-models, live-check, client-half-toggle
test/              host.test.mjs, contract.test.mjs, client.test.mjs
```

The suites need no network and no key: the host suite runs the real adapter against a
local SSE server, and the models.dev read is pointed at a local stub through
`MISTRAL_MODELS_DEV_URL`.

### Session-safety invariants

A stream that is wrong here does not fail a turn — it writes a session log that
later refuses to load. The rules the host actually enforces, and what this route
guarantees against each:

| rule | where it bites | this route |
| --- | --- | --- |
| a tool-call id must be unique for the whole session | `assistant/message repeats advertised tool call <id>` | ids are a 9-character hash of the provider id **plus a serial that never resets**, so a provider that numbers calls `call_1`, `call_2` per response cannot repeat across turns |
| `tool/call` must echo the advertised name and arguments byte for byte | `tool/call <id> does not match one advertised tool call` | the block-end carries the same accumulated name/arguments the deltas streamed, and `{}` when nothing arrived, so the value always parses |
| only text, reasoning and tool-call blocks | `cannot assemble incomplete block of type …` | no other block type is ever started |
| chunk types are a closed set; `argumentsDelta` is a string; every index is a non-negative safe integer | `AssistantStreamAccumulator.push` throws | enforced by the contract test, chunk by chunk |
| `usage` precedes `finish`, nothing follows `finish` | a stream that ends early loses usage | the generator yields usage then finish, last |
| each call gets its own block | two calls merging concatenates their arguments | a missing `index`, or an index reused by a different id, allocates a fresh slot |

`npm run test:contract` runs the emitted stream through the harness's real
`AssistantStreamAccumulator` and `BlockAssembler` (imported from the installed
DeepSeek Harness; the file prints SKIP when that install is absent) and then
applies the tool-lifecycle rules above. It is the only check that would have
caught the `chatcmplt` corruption before it hit a log.

### Which build is running

A host keeps an applied plugin module in memory: re-applying the entry writes
`applied` to the operation log but does **not** re-import the file, so a fix can
be on disk and still not run. `BUILD` makes that observable — it is the hash of
`lib/index.js` without the stamp line, logged on mount, returned by
`GET /mistral-vibe/config`, and printed under the model list on the settings
page. "host build unknown" means the host is still serving a module loaded
before this field existed; restart DeepSeek Harness to pick the file up.

### Route surface

| route | effect |
| --- | --- |
| `GET /mistral-vibe/config` | the row as the page needs it, plus `build` — no key values |
| `POST /mistral-vibe/config` | save `apiKey`, `studioApiKey`, `baseURL`, `displayName`, `disabledModels`, `bypassRewrite` |
| `POST /mistral-vibe/discover` | merge `GET /v1/models` into the stored list; answers `{source, added, models, persisted}` |
| `GET /mistral-vibe/quota` | both monthly buckets from `GET /v1/billing/budget`, cached 5 min per endpoint + credential |

All four answer any caller, loopback or not. They hold no credential material:
the key values never cross to the browser, and none of them is a token check.

### Which allowance a call lands in

Mistral draws Vibe usage and API usage from two allowances, and from December 2026
a call made by a third-party harness counts against the API one. Three facts
decide what a caller can do about that, all checked against the live API:

| question | answer |
| --- | --- |
| is it the model id? | no — `mistral-vibe-cli-latest`, `mistral-vibe-cli-with-tools` and `mistral-vibe-cli-fast` are aliases of ordinary models, and every row reports the same `billing_model_name` (`mistral-medium-3-5`, `mistral-small-2603`) |
| is it the host? | no — Vibe's own default is `https://api.mistral.ai/v1`, the same endpoint this route calls |
| is it readable? | yes, from `GET /v1/billing/budget` — not from `/v1/billing/subscription`, which answers `{plan_name, payg_enabled, …}` with no counter. The budget endpoint returns both buckets, which is what the composer pill draws |

What remains is the credential. Vibe's own harness never resolves a key itself: the
host hands it a credential with an expiry and a revision, which is a minted session
token, not a pasted API key. So the lever is **which bearer goes out**, and
`credentialCommand` is that lever:

```yaml
# cordis.patch.yml, in the llm-mistral-vibe row
credentialCommand: vibe auth print-token      # whatever prints a usable bearer
```

The first non-empty line of stdout is used, cached for 60 s, and ignored when it
cannot be an HTTP header value. If the command fails, the stored key is used, so a
bad command degrades instead of breaking the turn.

**Measuring it**: run the same prompt twice — once with the row untouched, once with
a command that prints the other credential — then compare the two meters in the
Mistral console. There is no API that answers this, so the console is the test.

Three ways to keep Vibe-allowance usage, in order of how well they hold up:

1. **Drive Vibe itself.** Run `mistral-vibe` locally and expose it to the harness as
   a local route; the traffic is genuinely the product's, and the allowance applies
   by design.
2. **Send a Vibe session credential** through `credentialCommand`. Cheapest to wire,
   but the token expires, and a client that is not Vibe can still be told apart from
   one that is.
3. **Rotate keys across seats.** Mechanically `credentialCommand` can print a
   different key each minute; each account's free allowance then applies separately.
   It needs paid seats (the Free plan loses API usage entirely), and an account that
   looks like a pool gets enforced against.

If neither allowance was ever exhausted, none of this matters: the change moves
which counter a call debits, not the size of the allowance.

### Auditing against the installed harness

`npm run audit:harness` imports the harness's **real** `LlmRuntime` and
`BlockAssembler` from
`%LOCALAPPDATA%\Programs\DSH NEXT\resources\app\node_modules\@deepseek-ai\dsh-llm`
(or `DSH_LLM_PATH`) and feeds this adapter's output through them, so the checks
are the harness's own code rather than a restatement of it:

| check | the failure it prevents |
| --- | --- |
| catalog passes `listModels` validation | duplicate or unnamed id → `INVALID_CATALOG` |
| every advertised id passes `normalizeModelInfo` | bad `name` / window / maxTokens → `INVALID_MODEL_INFO`, `INVALID_MODEL_CONTEXT` |
| a retired alias echoes the requested id | `resolved.id !== model` → `INVALID_MODEL_INFO` on every turn |
| an unknown id still returns valid metadata | a session that stored a dropped id keeps working |
| ladders have unique efforts and a known default | `INVALID_MODEL_REASONING` |
| a streamed reply builds through `BlockAssembler` | an unknown chunk, a bad index or a non-string `argumentsDelta` |

It exits 0 with `SKIP` when no harness is installed, so it is safe in CI.

## Notes / limitations

- **The allowance is readable, the spend is derived.** `GET /v1/billing/budget` answers
  `usage_percentage` and `initial_budget` per bucket; the spent figure on the pill is
  computed from those two, because the endpoint has no amount field. It needs the key's
  `see_org_inference_usage` permission — a `403` means the key cannot read it, and the
  pill stays hidden rather than inventing a number. `/v1/billing/subscription` still
  answers a plan name and nothing else, and `/v1/billing/usage` is still
  `404 no Route matched`.
- **The pill picks its bucket from the credential, not from the session.** Composer
  occupants are handed no props, so the route cannot see which provider the model picker
  is on. Both of this plugin's routes spend the same allowance, and the Host half reports
  which one that is (`spends`), so the pill follows the setting rather than the selection.
  A `credentialCommand` that prints a plain API key instead of a Vibe session credential
  still lands on the API allowance, and the pill will name the Vibe one.
- **A discovered model's ladder depends on models.dev.** An id models.dev does not know
  keeps "levels unknown": no level control, and no `reasoning_effort` on the wire.
- **Replay is sanitised.** Every request is rebuilt from the fields Mistral declares:
  `role`, `content`, and `tool_calls` with `id`/`type`/`function`. Reasoning replays the
  way Vibe replays it — as `{"type":"thinking","thinking":[{"type":"text",…}]}` chunks
  inside `content`, gated on the model declaring an effort ladder — never as a sibling
  `reasoning_content` field, which Mistral answers with a body-wide `422 extra_forbidden`.
- **An in-process request rewriter is asked to stay out of the way.** billion-context
  ("bili") injects a blank `reasoning_content` into any assistant turn carrying
  `tool_calls` when the model id matches `/deepseek/i` — which is every
  `deepseek-v4-1-flash-1017` turn that used a tool — and Mistral rejects the field.
  Every request here therefore carries `x-bili-passthrough: 1`, bili's own verbatim-relay
  marker; Mistral ignores unknown headers. Set `bypassRewrite: false` to stop sending it
  behind a gateway that rejects unknown headers. The trade-off is that bili does no
  folding on this route while the header is on.
- **Tool-call ids are hashed, never truncated.** Harness ids share a long prefix
  (`chatcmpltool…`), so the first nine alphanumerics were the same string for every
  call in a message — `chatcmplt` — and the session log then refused to load:
  "assistant/message repeats advertised tool call chatcmplt". Ids are now a 9-character
  hash of the whole id, with a per-turn collision guard.
- **Alias ids still resolve.** `mistral-medium-latest` is not a row of its own; a session
  that selected it resolves to `mistral-medium-2604` with that entry's limits.

## License

MIT © Meltartica — see [LICENSE](LICENSE).
