# dsh-mistral-vibe

Mistral on the La Plateforme API as a DeepSeek Harness provider route: the Vibe model
catalogue, thinking levels mapped onto `reasoning_effort`, reasoning streamed back as a
thinking block, and a settings page of its own.

Self-contained by design: no imports from `@deepseek-ai/*` or `pi-ai`, no install-time
dependencies. The two schema helpers it needs are vendored under `vendor/`.

## What it does

- **Two routes, two credentials.** `mistral-vibe` sends the Vibe Code key;
  `mistral-vibe-studio` sends a Studio key and never borrows the other one, so it spends
  the API allowance on purpose. With no Studio key it advertises no models and stays out
  of the picker. When the Vibe allowance is spent, a turn is retried once on the Studio
  key instead of failing — the two keys debit different buckets, so the turn still
  finishes.
- **Thinking levels per model**, limited to what the model publishes: `off` goes out as
  `reasoning_effort: "none"`, the rest verbatim. A model with no ladder gets no level
  control and is never sent an unsupported effort.
- **Reasoning as a block.** `{type: "thinking"}` chunks in `delta.content` become
  `reasoning-delta`, so the harness renders thinking instead of inlining it.
- **One row per model.** `/v1/models` answers 64 rows for 13 models, one per alias;
  discovery unions each id with its `aliases` array and emits one entry per model.
- **Metadata from models.dev**, read field by field rather than guessed from ids: `type`
  for chattability, `modalities.input` for vision (`attachment: true` is also set on
  pdf/audio-only models), `limit.*` for the windows, `reasoning_options` for the levels.
  A live `/v1/models` read outranks it on vision, so a capability change does not wait
  for a release.
- **A settings page** at Settings → **Mistral Vibe**: both credentials with an eye
  toggle, the endpoint, and the model list with ladder, modality and window per row.
- **A live allowance meter** left of the composer, drawn from `GET /v1/billing/budget`:
  the bucket this route debits, with both buckets and the reset date under the cursor.
  When the read fails it says why instead of disappearing.
- **Secrets stay out of the row file.** A saved key goes to the credential store and the
  YAML keeps only the reference; the page receives `hasKey` booleans, never a value.

## Install

Requires DeepSeek Harness with the `dsh` CLI.

```sh
# from a directory containing this repo, or the bare name once published;
# <name> is the profile you boot, e.g. `web`
dsh plugin --profile <name> add ./dsh-mistral-vibe
dsh --profile <name>
```

Then open Settings → **Models**, pick **Mistral Vibe**, and paste a Vibe Code API key.
The package is not built: `lib/` is the shipped source, so a profile loads exactly what
is in the repo. A tarball works too (`npm run pack` writes `dsh-mistral-vibe-<v>.tgz`):

```sh
dsh plugin --profile <name> add ./dsh-mistral-vibe-<version>.tgz
```

## Settings

Settings → **Mistral Vibe** owns every field. The same row is editable in
`cordis.patch.yml` if you prefer text.

| field | default | meaning |
| --- | --- | --- |
| `displayName` | `Mistral Vibe` | the label the picker shows |
| `baseURL` | `https://api.mistral.ai/v1` | chat and model-list endpoint |
| `apiKey` | — | Vibe Code key, sent as `Authorization: Bearer` |
| `studioApiKey` | — | Studio key: authenticates the second route and reads the budget |
| `apiKeyEnv` | `MISTRAL_API_KEY` | credential-store name consulted when the row is empty |
| `credentialCommand` | `""` | shell command whose first output line is the bearer to send, re-read once a minute |
| `disabledModels` | `[]` | ids hidden from the picker, still listed on the page |
| `modelsJson` | `""` | the stored model list, written by **Fetch available models** |
| `maxRequestBytes` | `2500000` | largest body sent; older turns are dropped to fit, because the gateway answers `503` near 5 MB |
| `bypassRewrite` | `true` | send `x-bili-passthrough: 1` so an in-process rewriter relays the body verbatim |

Both keys are `role("secret")` and `volatile()`. `hasKey` counts a key in the credential
store **or** in the environment under `apiKeyEnv`, so a key exported in a shell reads as
configured. If the credential store exists but refuses a write, saving fails loudly —
a key is never written into `cordis.patch.yml` as a fallback.

## Route surface

| route | effect |
| --- | --- |
| `GET /mistral-vibe/config` | the row as the page needs it, plus `build` — no key values |
| `POST /mistral-vibe/config` | save keys, `baseURL`, `displayName`, `disabledModels`, `credentialCommand`, `maxRequestBytes`, `bypassRewrite` |
| `POST /mistral-vibe/discover` | merge `GET /v1/models` into the stored list; answers `{source, added, models, persisted}` |
| `GET /mistral-vibe/quota` | both monthly buckets from `GET /v1/billing/budget`, cached 5 min per endpoint and credential |

All four answer any caller, loopback or not, and none is a token check: the page is
served by the same web server, so an exposed GUI needs no extra setup. No route returns
credential material.

## Thinking levels

A level is sent only when the model publishes one:

| model | levels | wire |
| --- | --- | --- |
| `deepseek-v4-1-flash-1017` | off, low, high, max | `none`, `low`, `high`, `max` |
| `mistral-large-4` | low, medium, high | verbatim |
| `mistral-medium-2604` | off, high | `none`, `high` |
| `codestral-2508`, `ministral-*`, `voxtral-*` | none | no `reasoning_effort` |

An id models.dev does not know keeps "levels unknown": no level control, no
`reasoning_effort` on the wire.

## Fetching the model list

**Fetch available models** calls `GET /v1/models` with the draft key, merges the answer
into the store and saves it. What lands there:

- rows the shipped catalogue already serves, with their real limits and ladder;
- rows Mistral serves that the bundle does not ship, marked **new**;
- nothing that models.dev calls an `embedding`, `speech` or `transcription` record.

If the row cannot be written (read-only profile), the page says so instead of silently
dropping the result.

## Allowances and the credential

Mistral draws Vibe usage and API usage from two allowances, and from December 2026 a call
made by a third-party harness counts against the API one. Two facts decide what a caller
can do about it, both checked against the live API:

| question | answer |
| --- | --- |
| is it the model id? | no — `mistral-vibe-cli-*` are aliases of ordinary models, and every sibling row reports the same `billing_model_name` |
| is it the host? | no — Vibe's own default is `https://api.mistral.ai/v1`, the endpoint this route calls |

Since 2026-12-01 this is measurable rather than argued. A single call from this route left
`vibe_budget` at 7.908555618666667% and moved `api_budget` from 91.63154117333333% to
91.63159017333334%, on an account whose $150 Vibe allowance had just reset for the month.
The Vibe allowance is real and untouched; this route simply cannot reach it any more, and
no header, alias or key swap changes that — only a Mistral client, or an account whose API
allowance has room.

What remains is the credential: Vibe's harness never resolves a key itself, its host hands
it a minted session token. So the lever is which bearer goes out, and `credentialCommand`
is that lever:

```yaml
# cordis.patch.yml, in the llm-mistral-vibe row
credentialCommand: vibe auth print-token      # whatever prints a usable bearer
```

The first non-empty line of stdout is used, cached for 60 s, and ignored when it cannot be
an HTTP header value. If the command fails, the stored key is used, so a bad command
degrades instead of breaking the turn.

The pill therefore names the bucket the credential implies: API after a pasted key, Vibe
while a `credentialCommand` is set, and — once Mistral has refused a call — whichever
bucket that refusal named. Composer occupants are handed no props, so it cannot see which
provider the model picker is on. Both buckets and the reset date are under the cursor.
Measuring a switch means comparing the two meters in the Mistral console; no API answers
that.

**The one working switch is the credential.** Measured on 2026-11-30 with both keys on the
same EDU account: the key in the row answered `402 billing_vibe_budget_exhausted` for
every model, while a Studio key answered `200` and moved `api_budget` from 0% to 0.000061%.
Same account, same endpoint, same body — the bucket follows the key, not the request. So a
spent Vibe allowance retries once on the Studio key (before anything is streamed, so the
retry cannot duplicate output), and the pill follows the bucket that served.

Ranked ways to keep Vibe-allowance usage: drive `mistral-vibe` itself and expose it as a
local route (the traffic is genuinely the product's); send a Vibe session credential
through `credentialCommand` (cheapest, but the token expires); rotate keys across paid
seats (an account that looks like a pool gets enforced against). If neither allowance was
ever exhausted, none of this matters: the change moves which counter a call debits, not
the size of the allowance.

## Development

```sh
npm test                 # host + contract + client suites, offline
npm run test:host        # adapter, discovery, settings, wire encoding
npm run test:contract    # the emitted stream, through the harness's own assembler
npm run test:client      # the browser half, rendered against a React stub
npm run check            # node --check both halves, the suites, then the audit
npm run audit:harness    # this adapter through the installed harness's own validators
npm run sync:models      # rewrite MODEL_CATALOGUE from models.dev
npm run probe            # live /v1/models read with the stored key
npm run stamp            # rewrite the BUILD stamp in lib/index.js
```

```
lib/index.js       host half: adapter, catalogue, discovery, HTTP surface
lib/client.js      browser half: the settings page and its composer pill
vendor/            schemastery + cosmokit, vendored as ESM
locale/            en/zh titles for the settings entry
scripts/           sync-models, audit-harness, stamp-build, live-check
test/              host.test.mjs, contract.test.mjs, client.test.mjs
```

The suites need no network and no key: the host suite runs the real adapter against a
local SSE server, and the models.dev read is pointed at a stub through
`MISTRAL_MODELS_DEV_URL`. `npm run audit:harness` imports the harness's real
`LlmRuntime` and `BlockAssembler` (from `%LOCALAPPDATA%\Programs\DSH NEXT\…` or
`DSH_LLM_PATH`) and feeds this adapter through them, so the checks are the harness's own
code: catalogue validation, per-model metadata, the retired-alias echo, ladder defaults,
both provider ids, and a streamed reply built into a message. It prints `SKIP` and exits
0 when no harness is installed.

### Session-safety invariants

A stream that is wrong here does not fail a turn — it writes a session log that later
refuses to load.

| rule | this route |
| --- | --- |
| a tool-call id must be unique for the whole session | a 9-character hash of the provider id plus a serial that never resets, so `call_1`/`call_2` per response cannot repeat across turns |
| `tool/call` must echo the advertised name and arguments byte for byte | the block-end carries the same accumulated values the deltas streamed, `{}` when nothing arrived |
| only text, reasoning and tool-call blocks | no other block type is ever started |
| chunk types are closed, `argumentsDelta` is a string, indexes are non-negative integers | enforced by the contract test, chunk by chunk |
| `usage` precedes `finish`, nothing follows it | the generator yields usage then finish, last |
| each call gets its own block | a missing or reused `index` allocates a fresh slot instead of merging |

`npm run test:contract` runs the emitted stream through the harness's real
`AssistantStreamAccumulator` and `BlockAssembler` and applies these rules. It is the only
check that would have caught a `chatcmplt`-style corruption before it reached a log.

### Which build is running

A host keeps an applied plugin in memory: re-applying the entry writes `applied` to the
operation log but does not re-import the file, so a fix can be on disk and still not run.
`BUILD` makes that observable — it is the hash of `lib/index.js` without its stamp line,
logged on mount, returned by `GET /mistral-vibe/config`, and printed under the model list.
"host build unknown" means the host still serves a module loaded before the field existed;
restart DeepSeek Harness to pick the file up.

## Notes / limitations

- **The allowance is readable, the spend is derived.** `GET /v1/billing/budget` answers
  `usage_percentage` and `initial_budget` per bucket; the spent figure is computed from
  those, because the endpoint has no amount field. It needs the key's
  `see_org_inference_usage` permission — a `403` leaves a muted "allowance —" pill whose
  tooltip names the missing permission, rather than inventing a number.
  `/v1/billing/subscription` answers a plan name and nothing else; `/v1/billing/usage` is
  `404 no Route matched`.
- **A spent allowance says which one.** A `402` carries Mistral's own type —
  `{"message":"Vibe budget exhausted.","type":"billing_vibe_budget_exhausted","code":"2304"}`
  — so the turn fails with that sentence plus where to read the reset, not with "lack of
  credit". With a Studio key configured the turn does not fail at all: it is retried on
  that credential and finishes on the API allowance.
- **Rate-limit headers are captured, but Mistral sends none.** No `ratelimit-*` header
  appears on a `200`, `401` or `402` from Mistral, so the capture is dormant: the local
  refusal only acts when something in front of the API adds those headers. Then they are
  read per credential, and a reading expires after ten minutes — a zeroed budget whose
  reset cannot be parsed would otherwise refuse every call forever, since a refused call
  never sends the request that would refresh the reading.
- **Replay is sanitised.** Every request is rebuilt from the fields Mistral declares:
  `role`, `content`, and `tool_calls` with `id`/`type`/`function`. Reasoning replays the
  way Vibe replays it — `{"type":"thinking","thinking":[{"type":"text",…}]}` chunks inside
  `content`, gated on the model declaring a ladder — never as a sibling
  `reasoning_content`, which Mistral answers with a body-wide `422 extra_forbidden`.
- **An in-process request rewriter is asked to stay out of the way.** billion-context
  injects a blank `reasoning_content` into any assistant turn carrying `tool_calls` when
  the model id matches `/deepseek/i`, which is every `deepseek-v4-1-flash-1017` turn that
  used a tool, and Mistral rejects the field. Every request therefore carries
  `x-bili-passthrough: 1`, bili's verbatim-relay marker; Mistral ignores unknown headers.
  Set `bypassRewrite: false` to stop sending it behind a gateway that rejects unknown
  headers, at the cost of bili doing no folding on this route.
- **Tool-call ids are hashed, never truncated.** Harness ids share a long prefix
  (`chatcmpltool…`), so the first nine alphanumerics were `chatcmplt` for every call and
  the log refused to load.
- **Alias ids still resolve.** `mistral-medium-latest` is not a row of its own; a session
  that selected it resolves to `mistral-medium-2604` with that entry's limits.

## License

MIT © Meltartica — see [LICENSE](LICENSE).
