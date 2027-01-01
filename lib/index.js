/**
 * Mistral Vibe for DeepSeek Harness.
 *
 * A self-contained LLM adapter for Mistral La Plateforme. It owns one route
 * (`mistral-vibe`), its own model catalogue, and its own wire implementation, so
 * it does not depend on any other plugin, on the shipped pi-ai catalogue
 * version, or on `@deepseek-ai/dsh-llm` at import time.
 *
 * Design notes:
 * - Reasoning levels follow Mistral Vibe's `written_reasoning_levels` contract:
 *   a level set that can be turned off advertises `off` plus the remaining
 *   levels lowest-first, and a level set without `off` starts at its own lowest
 *   level (Vibe then reports that lowest level as the default).
 * - `off` is sent as `reasoning_effort: "none"`; a model that has no `off`
 *   simply never receives the parameter for that level.
 * - Every provider request carries the harness attribution User-Agent, as the
 *   `LlmAdapter` contract requires.
 */


import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import Schema from "../vendor/schemastery.mjs";
import { isVolatile } from "../vendor/cosmokit.mjs";

/** A minted credential is read at most this often; a Vibe session token expires. */
const COMMAND_TTL_MS = 60 * 1000;
const COMMAND_CACHE = { at: 0, command: "", value: undefined };

const ENTRY_ID = "llm-mistral-vibe";
const PROVIDER = "mistral-vibe";
/**
 * The second route, authenticated with the Studio / API key instead of the Vibe
 * Code key. Mistral bills the two key families against separate monthly
 * allowances, so a second provider id is what lets a session choose which
 * allowance it spends - without changing anything about the first route.
 */
const STUDIO_PROVIDER = "mistral-vibe-studio";
/**
 * Where the monthly allowance pill belongs in the composer.
 *
 * "always" shows it in every Session, "selected" only while a model of one of
 * this plugin's routes is the Session's selection, "off" hides it. A Session on
 * another provider has no use for this route's meter.
 */
const PILL_VISIBILITY = ["always", "selected", "off"];
const PILL_PROVIDERS = [PROVIDER, STUDIO_PROVIDER];
const DISPLAY_NAME = "Mistral Vibe";
const DEFAULT_BASE_URL = "https://api.mistral.ai/v1";
const DEFAULT_API_KEY_ENV = "MISTRAL_API_KEY";
const STUDIO_KEY_ENV = "MISTRAL_STUDIO_API_KEY";
/**
 * Where the thinking ladders come from.
 *
 * `/v1/models` says whether a model reasons, never which `reasoning_effort`
 * values it accepts, and guessing a ladder would send an effort the model may
 * reject. models.dev publishes the exact effort list per model, so a discovered
 * row borrows its ladder from there. Deprecated rows are still read: Mistral
 * serves them, models.dev simply marks them.
 */
const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_TTL_MS = 6 * 60 * 60 * 1000;
const MODELS_DEV = { at: 0, models: new Map() };

/**
 * Map models.dev effort values onto this route's thinking levels.
 *
 * models.dev publishes the ladder as `reasoning_options: [{type: "effort",
 * values: [...]}]`; the values are whatever that model accepts, in order, and
 * `none` is this route's `off`. Nothing here is a fixed list.
 */
export function levelsOf(modelsDevModel) {
  const options = Array.isArray(modelsDevModel?.reasoning_options) ? modelsDevModel.reasoning_options : [];
  const option = options.find((entry) => entry?.type === "effort");
  if (modelsDevModel?.reasoning !== true || option === undefined || !Array.isArray(option.values)) {
    return undefined;
  }
  const levels = option.values
    .filter((value) => typeof value === "string" && value.length > 0)
    .map((value) => (value === "none" ? "off" : value));
  return levels.length === 0 ? undefined : levels;
}

/**
 * Everything this route needs from one models.dev record, read from the record's
 * own fields:
 *
 * - `type` is present only on non-chat models (`embedding`, `speech`,
 *   `transcription`), so its absence is what makes a row chattable — far more
 *   reliable than matching id fragments.
 * - `modalities.input` is the real modality list. `attachment: true` is *not*
 *   the same thing: a pdf- or audio-only model also sets it.
 * - `limit.context` / `limit.output` are the windows, `0` meaning unknown.
 * - `reasoning` plus `reasoning_options` give the ladder.
 */
export function modelsDevFacts(model) {
  if (model === null || typeof model !== "object") return undefined;
  const input = Array.isArray(model.modalities?.input) ? model.modalities.input : [];
  const context = Number.isSafeInteger(model.limit?.context) && model.limit.context > 0 ? model.limit.context : undefined;
  const output = Number.isSafeInteger(model.limit?.output) && model.limit.output > 0 ? model.limit.output : undefined;
  return {
    chat: model.type === undefined || model.type === "chat",
    name: typeof model.name === "string" && model.name.length > 0 ? model.name : undefined,
    contextWindow: context,
    maxTokens: output,
    // The whole list: a row that also takes pdf or audio should say so, rather
    // than a single "vision" boolean that flattens it to a yes/no.
    modalities: input.length > 0 ? [...new Set(input.filter((entry) => typeof entry === "string"))] : undefined,
    vision: input.includes("image"),
    reasoning: model.reasoning === true,
    levels: levelsOf(model),
    deprecated: model.status === "deprecated",
  };
}

/** The mistral lobe of models.dev, cached for a few hours. */
async function modelsDevModels(signal) {
  if (Date.now() - MODELS_DEV.at < MODELS_DEV_TTL_MS && MODELS_DEV.models.size > 0) {
    return MODELS_DEV.models;
  }
  const response = await fetch(process.env.MISTRAL_MODELS_DEV_URL ?? MODELS_DEV_URL, {
    method: "GET",
    headers: { "user-agent": ATTRIBUTION_UA, accept: "application/json" },
    signal: signal ?? AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(`models.dev answered HTTP ${response.status}`);
  const payload = await response.json();
  const models = payload?.mistral?.models;
  if (models === null || typeof models !== "object") throw new Error("models.dev has no mistral provider");
  MODELS_DEV.models = new Map(Object.entries(models));
  MODELS_DEV.at = Date.now();
  return MODELS_DEV.models;
}

/**
 * Fill the thinking ladder (and any missing name or limit) of discovered rows
 * from models.dev. A model models.dev does not know keeps an unknown ladder: the
 * row then advertises reasoning without a level control, which is honest and
 * never sends an unsupported effort.
 *
 * `options.modalities === false` leaves `inputModalities` alone. The re-enrich
 * pass over the merged list uses it: models.dev's modality record can lag the
 * provider (deepseek-v4-1-flash-1017 was text-only there while Mistral already
 * served vision), so a ladder refresh must not silently downgrade a model that
 * this route already advertises with images.
 */
export async function enrichFromModelsDev(rows, signal, options = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  let models;
  try {
    models = await modelsDevModels(signal);
  } catch {
    // Offline, or models.dev is down: the rows stay as the API described them.
    return rows;
  }
  const modalities = options.modalities !== false;
  for (const row of rows) {
    const facts = modelsDevFacts(models.get(row.id));
    if (facts === undefined) continue;
    if (facts.chat === false) {
      // models.dev calls this an embedding / speech / transcription model: it
      // cannot answer a chat turn, whatever the API row implied.
      row.chat = false;
      continue;
    }
    if (facts.levels !== undefined) {
      row.levels = facts.levels;
      row.reasoning = true;
    } else if (facts.reasoning === true) {
      row.reasoning = true;
    }
    if (facts.name !== undefined && row.name === row.id) row.name = facts.name;
    // models.dev is the curated record for this provider, so its windows win over
    // the generic defaults a persisted id was rehydrated with.
    if (facts.contextWindow !== undefined) row.contextWindow = facts.contextWindow;
    if (facts.maxTokens !== undefined) row.maxTokens = facts.maxTokens;
    if (!modalities) continue;
    if (Array.isArray(facts.modalities) && facts.modalities.length > 0) {
      row.inputModalities = facts.modalities;
    } else if (facts.vision === true) {
      row.inputModalities = ["text", "image"];
    } else if (Array.isArray(row.inputModalities) && row.inputModalities.includes("image")) {
      // The API row claimed vision, models.dev's modality list disagrees.
      row.inputModalities = ["text"];
    }
  }
  return rows;
}

export const ATTRIBUTION_UA =
  "deepseek-harness/0.2.2 (+https://github.com/deepseek-ai/deepseek-harness)";

/**
 * The body field that decides which monthly allowance a completion debits.
 *
 * Measured against a live account on 2026-12-01, one variable per probe: a
 * completion with no `metadata` drew the API allowance (usage_percentage moved
 * on `api_budget` and `vibe_budget` did not), and the same completion with
 * `metadata.call_source = "vibe_code"` moved `vibe_budget` instead. The model,
 * the stream flag, the headers and the User-Agent never changed the charge.
 * The official Vibe CLI sends this value on every completion, so a third-party
 * harness that omits it pays for the plan's Vibe allowance but spends the API one.
 */
const VIBE_CALL_SOURCE = "vibe_code";

/** Whether a base URL points at Mistral's own hosts. */
export function isMistralBaseURL(baseURL) {
  try {
    const host = new URL(typeof baseURL === "string" && baseURL.length > 0 ? baseURL : DEFAULT_BASE_URL)
      .hostname.toLowerCase();
    return host === "mistral.ai" || host.endsWith(".mistral.ai");
  } catch {
    return false;
  }
}

/**
 * The `metadata` object a completion should carry, or undefined for none.
 *
 * Only Mistral's own hosts get the field: a gateway or self-hosted base URL may
 * reject an unknown body member (Mistral answers 422 for an empty call_source),
 * and no other provider reads it.
 */
export function vibeAttributionMetadata(settings) {
  if (settings?.vibeAttribution === false) return undefined;
  if (!isMistralBaseURL(settings?.baseURL)) return undefined;
  return { call_source: VIBE_CALL_SOURCE };
}

/**
 * Mistral account sign-in, mirroring the official Vibe CLI's OIDC flow.
 *
 * Vibe has two ways to authenticate: an API key, and a browser sign-in that
 * leaves an OIDC session behind. Its HTTP boundary then sends the **ID token**
 * as the bearer (`vibe/setup/auth/_oidc_runtime.py:oidc_headers`), plus
 * `x-external-organization-id` (the API's IdTokenGrant requires an explicit
 * organization) and optionally `x-external-workspace-id`. The registration is a
 * public client, so there is no secret: proof is PKCE S256 on a loopback
 * redirect (`vibe/setup/auth/_oidc_config.py`).
 *
 * What this route can and cannot do without Vibe installed: everything except
 * the browser itself. Discovery, the authorize URL, the loopback callback, the
 * code exchange, the ID-token checks, workspace discovery and refresh are the
 * same requests the CLI makes, from the same client id.
 */
const OIDC_DEFAULT_ISSUER = "https://auth.mistral.ai";
const OIDC_DEFAULT_CLIENT_ID = "829da7e7-628f-4795-829a-8cca609c76d4";
const OIDC_DEFAULT_AUDIENCE = "https://api.mistral.ai";
const OIDC_SCOPE = "openid offline_access email profile";
const OIDC_CALLBACK_PATH = "/callback";
const OIDC_DEFAULT_PORT = 8766;
export const OIDC_SESSION_REF = "MISTRAL_VIBE_OIDC_SESSION";
const OIDC_REFRESH_SKEW_MS = 60 * 1000;
/**
 * The User-Agent strings the official client is known to send.
 *
 * `get_user_agent` in `vibe/utils/http.py` builds the first one for a
 * Mistral-bound request and `mcp_user_agent` the third; the version is the
 * release, so the list of choices grows with the releases.
 */
const VIBE_UA_TEMPLATES = [
  { id: "vibe", label: "Vibe", build: (version) => `mistral-client-python/Mistral-Vibe/${version}` },
  { id: "vibe-plain", label: "Vibe, bare", build: (version) => `Mistral-Vibe/${version}` },
  { id: "vibe-cli", label: "Vibe CLI", build: (version) => `MistralAI-VibeCLI/${version}` },
];
/** The release this route was written against, used until a check answers. */
const VIBE_FALLBACK_VERSION = "3.2.0";
/** Where the released versions are read from, once a day. */
const VIBE_TAGS_URL = "https://api.github.com/repos/mistralai/mistral-vibe/tags?per_page=30";
const VIBE_VERSIONS_TTL_MS = 24 * 60 * 60 * 1000;
const VIBE_VERSIONS = { versions: [], checkedAt: 0, timer: undefined };
/** One sign-in may be in flight at a time: the callback port is fixed. */
const OIDC_ATTEMPT = {
  state: undefined,
  server: undefined,
  timer: undefined,
  startedAt: 0,
  url: undefined,
  /** Whether the host could hand the URL to a browser at all. */
  opened: false,
};
/**
 * How long a started sign-in waits for the browser.
 *
 * The callback port is the one the official CLI uses, so an abandoned attempt
 * must not hold it: a forgotten tab would otherwise block the user's own
 * `vibe` sign-in until this host restarted.
 */
const OIDC_SIGN_IN_TTL_MS = 10 * 60 * 1000;
/** Serializes sign-in attempts: the callback port admits exactly one. */
let SIGN_IN_CHAIN = Promise.resolve();
/** Discovery is cached per issuer for the life of the process. */
const OIDC_ENDPOINTS = { issuer: "", value: undefined };

/** The sign-in settings, with the defaults the CLI ships. */
export function oidcConfigOf(settings) {
  const text = (value, fallback) =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
  const port = Number(settings?.oidcPort);
  return {
    issuer: text(settings?.oidcIssuer, OIDC_DEFAULT_ISSUER).replace(/\/+$/, ""),
    clientId: text(settings?.oidcClientId, OIDC_DEFAULT_CLIENT_ID),
    audience: text(settings?.oidcAudience, OIDC_DEFAULT_AUDIENCE).replace(/\/+$/, ""),
    scope: text(settings?.oidcScope, OIDC_SCOPE),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : OIDC_DEFAULT_PORT,
  };
}

/** The `{ port, redirectUri }` pair the issuer must send the browser back to. */
export function oidcRedirect(config) {
  return `http://127.0.0.1:${config.port}${OIDC_CALLBACK_PATH}`;
}

function toBase64Url(buffer) {
  return Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A PKCE pair: 64 random bytes and their S256 challenge. */
export function pkcePair(random = randomBytes) {
  const verifier = toBase64Url(random(64));
  const challenge = toBase64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

/**
 * The claims of a JWT, unverified.
 *
 * The signature is not checked here on purpose: this token is never trusted for
 * a local decision, only read for `exp`/`nonce`/`email` and then presented to
 * the API, which verifies it. Verifying it locally without the issuer's key set
 * would prove nothing.
 */
export function decodeJwtPayload(token) {
  if (typeof token !== "string" || token.length === 0) return undefined;
  const part = token.split(".")[1];
  if (typeof part !== "string" || part.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return undefined;
  }
}

/** The authorize URL the CLI builds: code flow, PKCE S256, audience, nonce. */
export function authorizationUrl(config, endpoints, { state, nonce, challenge }) {
  const url = new URL(endpoints.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", oidcRedirect(config));
  url.searchParams.set("scope", config.scope);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (config.audience.length > 0) url.searchParams.set("audience", config.audience);
  return url.toString();
}

/** The tenant headers the API reads to place an OIDC call in an organization. */
export function oidcTenantHeaders(session) {
  const headers = {};
  if (typeof session?.organizationId === "string" && session.organizationId.length > 0) {
    headers["x-external-organization-id"] = session.organizationId;
  }
  if (typeof session?.workspaceId === "string" && session.workspaceId.length > 0) {
    headers["x-external-workspace-id"] = session.workspaceId;
  }
  return headers;
}

/** Whether the stored ID token can still be sent. */
export function idTokenFresh(session, now = Date.now()) {
  const expiresAt = Number(session?.idTokenExpiresAt);
  return Number.isFinite(expiresAt) && expiresAt - OIDC_REFRESH_SKEW_MS > now;
}

/** Newest first, so `[0]` is the release to name. */
function compareVersions(left, right) {
  const a = String(left).split(".").map((part) => Number(part) || 0);
  const b = String(right).split(".").map((part) => Number(part) || 0);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
}

/** The versions a check has found, or the one this route was built against. */
export function knownVibeVersions() {
  return VIBE_VERSIONS.versions.length > 0 ? [...VIBE_VERSIONS.versions] : [VIBE_FALLBACK_VERSION];
}

export function latestVibeVersion() {
  return knownVibeVersions()[0];
}

/** When the version list was last confirmed, 0 if never. */
export function vibeVersionsCheckedAt() {
  return VIBE_VERSIONS.checkedAt;
}

/** Turn a tag list into release numbers, newest first. */
export function vibeVersionsFromTags(rows) {
  const versions = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const name = typeof row?.name === "string" ? row.name.trim() : "";
    const match = /^v?(\d+\.\d+\.\d+)$/.exec(name);
    if (match !== null && !versions.includes(match[1])) versions.push(match[1]);
  }
  return versions.sort((left, right) => compareVersions(right, left));
}

/**
 * Ask GitHub for the released versions.
 *
 * A failure is not an error the user has to see: the last known list keeps
 * working, and the call is retried on the next daily check.
 */
export async function checkVibeVersions(url = VIBE_TAGS_URL) {
  const response = await fetch(url, {
    headers: { accept: "application/vnd.github+json", "user-agent": ATTRIBUTION_UA },
  });
  if (!response.ok) {
    throw mistralFailure(`Mistral Vibe: the release list answered ${response.status}`, "UPSTREAM_REFUSED");
  }
  const versions = vibeVersionsFromTags(await response.json());
  if (versions.length > 0) VIBE_VERSIONS.versions = versions;
  VIBE_VERSIONS.checkedAt = Date.now();
  return knownVibeVersions();
}

/** The options the settings page lists: the harness itself, then Vibe's own. */
export function userAgentOptions() {
  const versions = knownVibeVersions();
  const latest = versions[0];
  const options = [{ value: "default", label: "DeepSeek Harness" }];
  for (const template of VIBE_UA_TEMPLATES) {
    options.push({ value: template.id, label: `${template.label} ${latest}` });
    for (const version of versions.slice(1, 4)) {
      options.push({ value: `${template.id}@${version}`, label: `${template.label} ${version}` });
    }
  }
  return options;
}

/**
 * The string a choice names.
 *
 * Anything that is not one of ours is passed through when it looks like a
 * product token, so a proxy that wants its own name can be configured without
 * a code change.
 */
export function resolveUserAgent(choice) {
  const text = typeof choice === "string" ? choice.trim() : "";
  if (text.length === 0 || text === "default") return ATTRIBUTION_UA;
  const pinned = /^(vibe|vibe-plain|vibe-cli)@(\S+)$/.exec(text);
  if (pinned !== null) {
    const template = VIBE_UA_TEMPLATES.find((entry) => entry.id === pinned[1]);
    return template === undefined ? ATTRIBUTION_UA : template.build(pinned[2]);
  }
  const template = VIBE_UA_TEMPLATES.find((entry) => entry.id === text);
  if (template !== undefined) return template.build(latestVibeVersion());
  return text.includes("/") ? text : ATTRIBUTION_UA;
}

/** The official client's User-Agent, at the newest version we know. */
function vibeUA() {
  return resolveUserAgent("vibe");
}

/** The User-Agent this request carries: Vibe's own on Mistral's hosts. */
export function vibeUserAgentFor(settings, baseURL) {
  if (!isMistralBaseURL(baseURL)) return ATTRIBUTION_UA;
  const choice =
    typeof settings?.userAgent === "string" && settings.userAgent.length > 0
      ? settings.userAgent
      : settings?.vibeUserAgent === false
        ? "default"
        : "vibe";
  return resolveUserAgent(choice);
}

async function oidcJson(url, init) {
  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw mistralFailure(`Mistral Vibe: the sign-in service could not be reached (${message})`, "OAUTH");
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    let said = text;
    try {
      const parsed = JSON.parse(text);
      said = parsed?.error_description ?? parsed?.error ?? parsed?.message ?? text;
    } catch {
      // A non-JSON refusal keeps its body.
    }
    throw mistralFailure(
      `Mistral Vibe: the sign-in service refused this step (${response.status}): ${String(said).slice(0, 300)}`,
      "OAUTH",
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw mistralFailure("Mistral Vibe: the sign-in service answered with something that is not JSON", "OAUTH");
  }
}

/** The issuer document: the three endpoints a sign-in needs. */
export async function discoverOidc(config) {
  const meta = await oidcJson(`${config.issuer}/.well-known/openid-configuration`, {
    headers: { accept: "application/json", "user-agent": vibeUA() },
  });
  for (const name of ["authorization_endpoint", "token_endpoint"]) {
    if (typeof meta?.[name] !== "string" || meta[name].length === 0) {
      throw mistralFailure(`Mistral Vibe: the issuer advertises no ${name}`, "OAUTH");
    }
  }
  return meta;
}

/**
 * The endpoint the CLI posts a code or refresh token to.
 *
 * It comes from the issuer document, never from a hardcoded path: a different
 * issuer (an enterprise or regional one) advertises its own token endpoint, and
 * guessing `/oauth/token` for it would be a sign-in that only works on one host.
 */
async function tokenEndpointOf(config, endpoints) {
  if (typeof endpoints?.token_endpoint === "string" && endpoints.token_endpoint.length > 0) {
    return endpoints.token_endpoint;
  }
  // One discovery per issuer per process: the document rarely changes, and a
  // renewal must not cost an extra round trip before the token call.
  if (OIDC_ENDPOINTS.issuer === config.issuer && typeof OIDC_ENDPOINTS.value?.token_endpoint === "string") {
    return OIDC_ENDPOINTS.value.token_endpoint;
  }
  const discovered = await discoverOidc(config);
  OIDC_ENDPOINTS.issuer = config.issuer;
  OIDC_ENDPOINTS.value = discovered;
  return discovered.token_endpoint;
}

/** Swap the authorization code for tokens. Public client: no secret. */
export async function exchangeCode(config, code, verifier, endpoints) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: oidcRedirect(config),
    client_id: config.clientId,
    code_verifier: verifier,
  });
  const tokens = await oidcJson(await tokenEndpointOf(config, endpoints), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      "user-agent": vibeUA(),
    },
    body: body.toString(),
  });
  return normalizeTokens(tokens);
}

function normalizeTokens(raw) {
  const idToken = typeof raw?.id_token === "string" ? raw.id_token : "";
  const expiresIn = Number(raw?.expires_in);
  const claims = decodeJwtPayload(idToken);
  return {
    idToken,
    accessToken: typeof raw?.access_token === "string" ? raw.access_token : "",
    refreshToken: typeof raw?.refresh_token === "string" ? raw.refresh_token : "",
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0,
    idTokenExpiresAt: Number.isFinite(Number(claims?.exp)) ? Number(claims.exp) * 1000 : 0,
    subject: typeof claims?.sub === "string" ? claims.sub : "",
    email: typeof claims?.email === "string" ? claims.email : "",
  };
}

/** Rotate the ID token with the stored refresh token. */
export async function refreshSession(config, session, endpoints) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: session.refreshToken,
    client_id: config.clientId,
  });
  const tokens = await oidcJson(await tokenEndpointOf(config, endpoints), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      "user-agent": vibeUA(),
    },
    body: body.toString(),
  });
  const next = normalizeTokens(tokens);
  return {
    ...session,
    idToken: next.idToken.length > 0 ? next.idToken : session.idToken,
    accessToken: next.accessToken.length > 0 ? next.accessToken : session.accessToken,
    refreshToken: next.refreshToken.length > 0 ? next.refreshToken : session.refreshToken,
    expiresAt: next.expiresAt,
    idTokenExpiresAt: next.idTokenExpiresAt,
    subject: next.subject.length > 0 ? next.subject : session.subject,
    email: next.email.length > 0 ? next.email : session.email,
  };
}

/**
 * The organization and workspace this identity belongs to.
 *
 * `GET {audience}/v1/users/me/workspaces` with the ID token as bearer is where
 * the CLI learns them (`_oidc_tenant.py:discover_tenant`); the API then needs
 * the organization on every call.
 */
export async function discoverTenant(config, idToken) {
  const payload = await oidcJson(`${config.audience}/v1/users/me/workspaces?page=1&page_size=100`, {
    headers: { authorization: `Bearer ${idToken}`, accept: "application/json", "user-agent": vibeUA() },
  });
  const rows = Array.isArray(payload?.workspaces) ? payload.workspaces : [];
  const workspaces = rows
    .filter((row) => typeof row?.id === "string" && row.id.length > 0)
    .map((row) => ({
      id: row.id,
      organizationId: typeof row.organization_id === "string" ? row.organization_id : "",
      name:
        typeof row.name === "string" && row.name.length > 0
          ? row.name
          : typeof row.display_name === "string"
            ? row.display_name
            : "",
    }));
  const first = workspaces.find((row) => row.organizationId.length > 0) ?? workspaces[0];
  return {
    organizationId: first?.organizationId ?? "",
    workspaceId: first?.id ?? "",
    workspaces,
  };
}

/** The stored session, or undefined when nobody signed in. */
export async function readOidcSession(ctx) {
  const raw = await lookupSecret(ctx, OIDC_SESSION_REF);
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && typeof parsed.refreshToken === "string"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

async function writeOidcSession(ctx, session) {
  const credentials = typeof ctx?.get === "function" ? ctx.get("credentials") : undefined;
  return writeCredential(credentials, OIDC_SESSION_REF, JSON.stringify(session));
}

/**
 * A session whose ID token can be sent now: refreshed when it is about to
 * expire, so a long Session never fails a turn at the token boundary.
 */
export async function oidcSession(ctx, settings) {
  const session = await readOidcSession(ctx);
  if (session === undefined) {
    throw mistralFailure(
      "Mistral Vibe: this route is set to Mistral account sign-in, but no session is stored. Sign in from the plugin's settings page.",
      "MISSING_CREDENTIAL",
    );
  }
  if (idTokenFresh(session)) return session;
  if (session.refreshToken.length === 0) {
    throw mistralFailure("Mistral Vibe: the stored sign-in has no refresh token, so sign in again.", "MISSING_CREDENTIAL");
  }
  const next = await refreshSession(oidcConfigOf(settings), session);
  if (!idTokenFresh(next)) {
    throw mistralFailure("Mistral Vibe: the sign-in service did not renew the ID token, so sign in again.", "MISSING_CREDENTIAL");
  }
  await writeOidcSession(ctx, next);
  return next;
}

/**
 * What the sign-in service answers to the authorize URL itself.
 *
 * A registration that was revoked, or a mistyped client id, answers 302 to
 * `/ui/error` — a page that says nothing to the host and everything to the
 * operator. Fetching the URL once before opening a tab turns that dead page
 * into the words the service actually used. An unreachable service answers
 * nothing here, and the browser still gets its chance.
 */
export async function authorizeProblem(url, fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(url, { method: "GET", redirect: "manual", headers: { "user-agent": vibeUA() } });
    const location = typeof response?.headers?.get === "function" ? response.headers.get("location") ?? "" : "";
    const refused = location.includes("/ui/error") || (typeof response?.status === "number" && response.status >= 400);
    if (!refused) return "";
    let params = new URLSearchParams();
    try {
      params = new URL(location.length > 0 ? location : url, "https://auth.mistral.ai").searchParams;
    } catch {
      params = new URLSearchParams();
    }
    const detail = params.get("error_description") ?? "";
    const code = params.get("error") ?? "";
    if (detail.length > 0) return detail;
    if (code.length > 0) return code;
    return `the sign-in service answered ${String(response?.status ?? "an error")}`;
  } catch {
    return "";
  }
}

/** Open a URL in the operator's browser without blocking the host. */
export function openBrowser(url) {
  const [command, args] =
    process.platform === "win32"
      ? ["cmd.exe", ["/d", "/s", "/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    execFileSync(command, args, { stdio: "ignore", timeout: 10 * 1000 });
    return true;
  } catch {
    return false;
  }
}

const CALLBACK_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
};

function callbackPage(title, detail) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:16px/1.5 system-ui;background:#111;color:#eee;padding:48px;max-width:36rem;margin:auto">
<h1 style="font-size:20px;margin:0 0 12px">${title}</h1>
<p style="margin:0;color:#aaa">${detail}</p></body>`;
}

function forgetSignIn() {
  OIDC_ATTEMPT.state = undefined;
  OIDC_ATTEMPT.url = undefined;
  OIDC_ATTEMPT.server = undefined;
  OIDC_ATTEMPT.timer = undefined;
  OIDC_ATTEMPT.ctx = undefined;
  OIDC_ATTEMPT.verifier = undefined;
  OIDC_ATTEMPT.nonce = undefined;
  OIDC_ATTEMPT.config = undefined;
  OIDC_ATTEMPT.endpoints = undefined;
  OIDC_ATTEMPT.settings = undefined;
}

/**
 * Close the listener and wait for it, because the port is not free until the
 * close completes: starting a second sign-in too quickly failed with
 * `EADDRINUSE` against our own socket that was still going away.
 */
function stopSignIn() {
  if (OIDC_ATTEMPT.timer !== undefined) {
    clearTimeout(OIDC_ATTEMPT.timer);
  }
  const server = OIDC_ATTEMPT.server;
  forgetSignIn();
  if (server === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    // A half-open connection would otherwise hold the close open.
    try {
      server.closeAllConnections?.();
    } catch {
      // Nothing to release.
    }
    try {
      server.close(done);
    } catch {
      done();
    }
    // Never let a stuck close hang the caller.
    setTimeout(done, 600).unref?.();
  });
}

/**
 * Listen on the callback port, tolerating a port that is only just closing.
 *
 * The redirect is registered with the IdP as this exact origin, so the port
 * cannot move; the answer is to retry the bind for about a second before
 * blaming another program.
 */
export async function listenForCallback(server, port) {
  let last;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      return;
    } catch (error) {
      last = error;
      if (error?.code !== "EADDRINUSE") break;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 120);
        timer.unref?.();
      });
    }
  }
  throw mistralFailure(
    `Mistral Vibe: the sign-in callback could not listen on 127.0.0.1:${port} (${shortError(last)}). Something else is holding that port — the official \`vibe\` client uses it too — so close it and start the sign-in again.`,
    "OAUTH",
  );
}

function sameSecret(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Begin a sign-in: discovery, PKCE, a loopback listener, and the browser.
 *
 * The listener is bound before the URL is returned, so a fast redirect cannot
 * arrive before anyone is listening.
 */
/**
 * One sign-in at a time, in one order.
 *
 * Two starts arriving together used to race for the fixed callback port: one
 * bound it, the other retried for a second and then blamed a foreign program
 * for a port its own process was holding. Calls are now queued, and a request
 * that arrives while a fresh attempt is open gets that attempt's URL back
 * instead of replacing it (its state token is still the live one).
 */
export async function startSignIn(ctx, settings, options = {}) {
  const run = SIGN_IN_CHAIN.then(
    () => beginSignIn(ctx, settings, options),
    () => beginSignIn(ctx, settings, options),
  );
  SIGN_IN_CHAIN = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function beginSignIn(ctx, settings, options = {}) {
  const config = oidcConfigOf(settings);
  if (signInReusable(OIDC_ATTEMPT, config)) return OIDC_ATTEMPT.url;
  await stopSignIn();
  const endpoints = await discoverOidc(config);
  const { verifier, challenge } = pkcePair();
  const state = toBase64Url(randomBytes(24));
  const nonce = toBase64Url(randomBytes(16));
  const url = authorizationUrl(config, endpoints, { state, nonce, challenge });
  const problem = await authorizeProblem(url);
  if (problem.length > 0) {
    throw mistralFailure(`Mistral Vibe: the sign-in service refused this client. ${problem}`, "OAUTH");
  }

  const server = createServer((request, response) => {
    void handleCallback(request, response).catch(() => {
      try {
        response.writeHead(500, CALLBACK_PAGE_HEADERS);
        response.end(callbackPage("Sign-in failed", "The callback could not be completed."));
      } catch {
        // The browser may already be gone.
      }
    });
  });
  await listenForCallback(server, config.port);
  OIDC_ATTEMPT.server = server;
  // Neither the listener nor the expiry timer may keep this process alive: a
  // host that boots the route for a one-shot call must still be able to exit.
  server.unref?.();
  OIDC_ATTEMPT.timer = setTimeout(() => stopSignIn(), OIDC_SIGN_IN_TTL_MS);
  OIDC_ATTEMPT.timer.unref?.();
  OIDC_ATTEMPT.state = state;
  OIDC_ATTEMPT.verifier = verifier;
  OIDC_ATTEMPT.nonce = nonce;
  OIDC_ATTEMPT.config = config;
  OIDC_ATTEMPT.endpoints = endpoints;
  OIDC_ATTEMPT.ctx = ctx;
  OIDC_ATTEMPT.settings = settings;
  OIDC_ATTEMPT.url = url;
  OIDC_ATTEMPT.startedAt = Date.now();
  // Exactly one tab, opened here: the page used to call window.open as well,
  // which produced two sign-in tabs and two chances to consume one state token.
  OIDC_ATTEMPT.opened = options.open === false ? false : openBrowser(url);
  return url;
}

/**
 * Whether an attempt that began at `startedAt` has waited too long.
 *
 * Exported so the rule can be checked without opening a listener.
 */
export function signInExpired(startedAt, now = Date.now()) {
  return typeof startedAt !== "number" || startedAt <= 0 || now - startedAt > OIDC_SIGN_IN_TTL_MS;
}

/**
 * Whether a start can hand back the attempt that is already open.
 *
 * The callback port admits one listener and the state token belongs to that
 * attempt, so a second click must reuse it rather than fight for the port.
 */
export function signInReusable(attempt, config, now = Date.now()) {
  if (attempt?.url === undefined) return false;
  if (attempt.config?.port !== config.port) return false;
  if (attempt.config?.clientId !== config.clientId) return false;
  return !signInExpired(attempt.startedAt, now);
}

/** No sign-in is in flight. */
export function signInPending() {
  if (OIDC_ATTEMPT.state === undefined) return false;
  if (signInExpired(OIDC_ATTEMPT.startedAt)) {
    stopSignIn();
    return false;
  }
  return true;
}

async function handleCallback(request, response) {
  const parsed = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method !== "GET" || parsed.pathname !== OIDC_CALLBACK_PATH) {
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("not found");
    return;
  }
  const attempt = OIDC_ATTEMPT;
  const state = parsed.searchParams.get("state") ?? "";
  const code = parsed.searchParams.get("code") ?? "";
  const refusal = parsed.searchParams.get("error") ?? "";
  if (attempt.state === undefined || !sameSecret(state, attempt.state)) {
    // A request that is not part of this attempt cannot complete it.
    response.writeHead(400, CALLBACK_PAGE_HEADERS);
    response.end(callbackPage("Sign-in did not match", "This response belongs to an earlier attempt. Start the sign-in again."));
    return;
  }
  try {
    if (refusal.length > 0) {
      const detail = parsed.searchParams.get("error_description") ?? "";
      throw mistralFailure(
        `Mistral Vibe: the account refused the sign-in (${refusal}${detail.length > 0 ? `: ${detail}` : ""}).`,
        "OAUTH",
      );
    }
    if (code.length === 0) throw mistralFailure("Mistral Vibe: the sign-in returned no code.", "OAUTH");
    const tokens = await exchangeCode(attempt.config, code, attempt.verifier, attempt.endpoints);
    const claims = decodeJwtPayload(tokens.idToken);
    if (claims === undefined) throw mistralFailure("Mistral Vibe: the sign-in returned no ID token.", "OAUTH");
    if (claims.iss !== attempt.config.issuer) {
      throw mistralFailure("Mistral Vibe: the ID token came from a different issuer.", "OAUTH");
    }
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience.includes(attempt.config.clientId)) {
      throw mistralFailure("Mistral Vibe: the ID token was issued for a different client.", "OAUTH");
    }
    if (typeof claims.exp === "number" && claims.exp * 1000 <= Date.now()) {
      throw mistralFailure("Mistral Vibe: the ID token is already expired.", "OAUTH");
    }
    if (typeof claims.nonce === "string" && !sameSecret(claims.nonce, attempt.nonce)) {
      throw mistralFailure("Mistral Vibe: the ID token does not answer this sign-in.", "OAUTH");
    }
    const tenant = await tenantFor(attempt.config, tokens.idToken, attempt.settings);
    await writeOidcSession(attempt.ctx, { ...tokens, ...tenant, issuer: attempt.config.issuer, clientId: attempt.config.clientId, audience: attempt.config.audience, signedInAt: Date.now() });
    response.writeHead(200, CALLBACK_PAGE_HEADERS);
    response.end(callbackPage("Signed in", "Mistral Vibe can close this tab and use your account."));
  } catch (error) {
    response.writeHead(400, CALLBACK_PAGE_HEADERS);
    response.end(callbackPage("Sign-in failed", String(error instanceof Error ? error.message : error)));
  } finally {
    stopSignIn();
  }
}

/** The tenant to store: an explicit override wins, else the first workspace. */
export async function tenantFor(config, idToken, settings) {
  const organization = typeof settings?.oidcOrganizationId === "string" ? settings.oidcOrganizationId.trim() : "";
  const workspace = typeof settings?.oidcWorkspaceId === "string" ? settings.oidcWorkspaceId.trim() : "";
  if (organization.length > 0) return { organizationId: organization, workspaceId: workspace };
  try {
    const tenant = await discoverTenant(config, idToken);
    const chosen = workspace.length > 0 ? tenant.workspaces.find((row) => row.id === workspace) : undefined;
    if (chosen === undefined) return tenant;
    return {
      organizationId: chosen.organizationId.length > 0 ? chosen.organizationId : tenant.organizationId,
      workspaceId: chosen.id,
      workspaces: tenant.workspaces,
    };
  } catch {
    // A token without `see_org_inference_usage` cannot read its workspaces; the
    // session still works when the tenant is set by hand.
    return { organizationId: "", workspaceId: workspace, workspaces: [] };
  }
}

/** Canonical thinking levels, escalation order. Mirrors Vibe's THINKING_LEVELS. */
const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const LEVEL_NAMES = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

const LEVEL_DESCRIPTIONS = {
  off: "Ask for no reasoning trace (reasoning_effort: none).",
  low: "Fastest reasoning budget (reasoning_effort: low).",
  medium: "Balanced reasoning budget (reasoning_effort: medium).",
  high: "Deepest reasoning budget (reasoning_effort: high).",
  max: "Highest published reasoning budget (reasoning_effort: max).",
};

/**
 * The Vibe-facing Mistral catalogue.
 *
 * `levels` lists the selectable thinking levels for the model, `wire` maps each
 * level onto the `reasoning_effort` value Mistral accepts. Models without
 * `levels` do not expose a reasoning control at all. `image` marks a model that
 * accepts attachments: the harness projects an image to a text placeholder
 * unless the model advertises the `image` input modality, so a missing flag
 * silently disables vision rather than failing loudly.
 */
// <catalogue:begin>
// Generated from https://models.dev/api.json (provider "mistral") by scripts/sync-models.mjs.
// Deprecated ids, embeddings and audio endpoints are excluded; anything else
// Mistral serves is added at runtime by "Fetch models".
export const MODEL_CATALOGUE = [
  {
    id: "mistral-5-flash",
    name: "Mistral 5 Flash",
    contextWindow: 1048576,
    maxTokens: 256000,
    image: true,
    cost: {"input":0.21,"output":0.6},
    beta: true,
    levels: ["low","high","max"],
    wire: {"low":"low","high":"high","max":"max"},
  },
  {
    id: "mistral-5-nano",
    name: "Mistral 5 Nano",
    contextWindow: 1048576,
    maxTokens: 256000,
    image: true,
    cost: {"input":0.105,"output":0.3},
    beta: true,
    levels: ["low","high","max"],
    wire: {"low":"low","high":"high","max":"max"},
  },
  {
    id: "zai-glm-5-4",
    name: "GLM-5.4",
    contextWindow: 1048576,
    maxTokens: 128000,
    image: true,
    cost: {"input":1.4,"output":4.4},
    levels: ["low","high","max"],
    wire: {"low":"low","high":"high","max":"max"},
  },
  {
    id: "deepseek-v4-1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017",
    contextWindow: 1048576,
    maxTokens: 128000,
    image: true,
    cost: {"input":0.3,"output":1.2},
    beta: true,
    levels: ["off","low","high","max"],
    wire: {"off":"none","low":"low","high":"high","max":"max"},
  },
  {
    id: "mistral-large-4",
    name: "Mistral Large 4",
    contextWindow: 1048576,
    maxTokens: 262144,
    image: true,
    cost: {"input":0.7,"output":2.1},
    levels: ["low","medium","high"],
    wire: {"low":"low","medium":"medium","high":"high"},
  },
  {
    id: "zai-glm-5-3-flash",
    name: "GLM-5.3-Flash",
    contextWindow: 1048576,
    maxTokens: 131072,
    image: true,
    cost: {"input":0.15,"output":0.5},
    levels: ["low","high","max"],
    wire: {"low":"low","high":"high","max":"max"},
  },
  {
    id: "zai-glm-5-3",
    name: "GLM-5.3",
    contextWindow: 1048576,
    maxTokens: 131072,
    cost: {"input":1.4,"output":4.4},
    levels: ["low","high","max"],
    wire: {"low":"low","high":"high","max":"max"},
  },
  {
    id: "mistral-small-2603",
    name: "Mistral Small 4",
    contextWindow: 262144,
    maxTokens: 256000,
    image: true,
    cost: {"input":0.15,"output":0.6},
    levels: ["off","high"],
    wire: {"off":"none","high":"high"},
  },
  {
    id: "ministral-3b-2512",
    name: "Ministral 3 3B",
    contextWindow: 131072,
    maxTokens: 131072,
    image: true,
    cost: {"input":0.1,"output":0.1},
  },
  {
    id: "ministral-8b-2512",
    name: "Ministral 3 8B",
    contextWindow: 262144,
    maxTokens: 262144,
    image: true,
    cost: {"input":0.15,"output":0.15},
  },
  {
    id: "ministral-14b-2512",
    name: "Ministral 3 14B",
    contextWindow: 262144,
    maxTokens: 262144,
    image: true,
    cost: {"input":0.2,"output":0.2},
  },
  {
    id: "voxtral-small-2507",
    name: "Voxtral Small",
    contextWindow: 32768,
    maxTokens: 32000,
    cost: {"input":0.1,"output":0.3},
  },
];

/**
 * Ids models.dev still lists beside the dated model they alias. The catalogue
 * ships one row per model, so a session that selected the `-latest` id
 * redirects to the dated entry instead of losing its model.
 */
export const RETIRED_MODEL_IDS = {
  "mistral-large-latest": "mistral-large-4",
  "mistral-small-latest": "mistral-small-2603",
  "ministral-14b-latest": "ministral-14b-2512",
  "ministral-3b-latest": "ministral-3b-2512",
  "ministral-8b-latest": "ministral-8b-2512",
  "voxtral-small-latest": "voxtral-small-2507",
};
// <catalogue:end>

const CATALOGUE_BY_ID = new Map(MODEL_CATALOGUE.map((entry) => [entry.id, entry]));

/**
 * The catalogue id an id names, directly or through an alias, or `undefined`
 * when the shipped catalogue does not serve it.
 */
function catalogueIdOf(id) {
  if (CATALOGUE_BY_ID.has(id)) return id;
  const dated = RETIRED_MODEL_IDS[id];
  return dated !== undefined && CATALOGUE_BY_ID.has(dated) ? dated : undefined;
}

/**
 * What a live `/v1/models` read said about a catalogue id's vision capability.
 *
 * The catalogue is a build-time snapshot of models.dev, so it can only be as
 * fresh as the last release. `/v1/models` is the provider answering for itself,
 * and its `capabilities.vision` is what actually governs the request, so a
 * discovery read overrides the snapshot in both directions: it adds images to a
 * model models.dev still calls text-only, and it drops them from one the
 * provider no longer serves with vision.
 *
 * Only a row a discovery read wrote carries `visionFromApi`; a list saved by an
 * older bundle has no such field, so upgrading the bundle is never undone by a
 * stale store.
 */
const API_VISION = new Map();

/**
 * Record the vision flags a `/v1/models` read reported for catalogue ids.
 *
 * Aliases of one model are one answer: a `true` from any of them wins, which is
 * the direction that keeps a working capability instead of hiding it.
 */
function rememberApiVision(entries) {
  const seen = new Map();
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || entry.id.length === 0) continue;
    const id = catalogueIdOf(entry.id);
    if (id === undefined) continue;
    const flag = entry?.capabilities?.vision;
    if (typeof flag !== "boolean") continue;
    const previous = seen.get(id);
    seen.set(id, previous === true || flag === true);
  }
  for (const [id, vision] of seen) API_VISION.set(id, vision);
}

/**
 * Metadata for models a live `/v1/models` read reported but the built-in
 * catalogue does not know. The ids are persisted in the row config
 * (`discoveredModels`), the richer metadata only lives for the process, so a
 * model released after this bundle still resolves to a usable entry.
 */
const DISCOVERED = new Map();

/** Record the metadata of the rows a discovery read returned. */
export function rememberDiscovered(rows) {
  if (!Array.isArray(rows)) return [];
  const extras = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    if (isCatalogueId(row.id)) continue;
    const reasoning = row.reasoning === true;
    const entry = {
      id: row.id,
      name: typeof row.name === "string" && row.name.length > 0 ? row.name : row.id,
      contextWindow:
        Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 ? row.contextWindow : 262144,
      maxTokens: Number.isSafeInteger(row.maxTokens) && row.maxTokens > 0 ? row.maxTokens : 32768,
      vision: Array.isArray(row.inputModalities) && row.inputModalities.includes("image"),
      reasoning,
      ...(Array.isArray(row.levels) && row.levels.length > 0 ? { levels: row.levels } : {}),
    };
    DISCOVERED.set(entry.id, entry);
    extras.push(entry.id);
  }
  return extras;
}

/**
 * Ids that cannot answer a chat turn: embeddings, OCR, moderation, and the
 * transcription / speech / fill-in-the-middle families all live under
 * `/v1/models` beside the chat models, so the picker filters them out by id
 * whenever the endpoint does not declare `capabilities.completion_chat`.
 */
const NON_CHAT_ID = /(embed|moderation|ocr|tts|transcribe|realtime|fim|whisper)/i;

export function isChatModelId(id) {
  return typeof id === "string" && id.length > 0 && !NON_CHAT_ID.test(id);
}

/** True when the shipped catalogue already serves this id (directly or by redirect). */
function isCatalogueId(id) {
  return catalogueIdOf(id) !== undefined;
}

/** The metadata a previous discovery read persisted for this row. */
function persistedInfo(settings) {
  const raw = typeof settings.discoveredInfo === "string" ? settings.discoveredInfo : "";
  if (raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // A hand-edited row with broken JSON must not take the Models page down.
    return {};
  }
}

/** Rows resolved from the last stored list, so an id lookup needs no settings. */
const STORED = new Map();

/** Remember a model row for id lookups that run outside a settings closure. */
export function rememberStoredRow(row) {
  if (row === null || typeof row !== "object") return;
  if (typeof row.id !== "string" || row.id.length === 0) return;
  const catalogueId = catalogueIdOf(row.id);
  if (catalogueId !== undefined) {
    // A discovery read wrote this row, so its modality is the provider's own
    // answer rather than the build-time snapshot's.
    if (typeof row.visionFromApi === "boolean") API_VISION.set(catalogueId, row.visionFromApi);
    return;
  }
  STORED.set(row.id, {
    id: row.id,
    name: typeof row.name === "string" && row.name.length > 0 ? row.name : row.id,
    contextWindow:
      Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 ? row.contextWindow : 262144,
    maxTokens: Number.isSafeInteger(row.maxTokens) && row.maxTokens > 0 ? row.maxTokens : 32768,
    vision: Array.isArray(row.inputModalities) && row.inputModalities.includes("image"),
    reasoning: row.reasoning === true,
    ...(Array.isArray(row.levels) && row.levels.length > 0 ? { levels: row.levels } : {}),
  });
}

/**
 * The whole model list a previous fetch stored.
 *
 * One list, not a delta: the built-in catalogue is only a bootstrap for a row
 * that has never fetched, so a model Mistral serves stays in the picker after a
 * restart instead of requiring another fetch.
 */
export function storedModels(settings) {
  const raw = typeof settings?.modelsJson === "string" ? settings.modelsJson : "";
  if (raw.length === 0) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const rows = [];
  const seen = new Set();
  for (const row of parsed) {
    if (row === null || typeof row !== "object") continue;
    if (typeof row.id !== "string" || row.id.length === 0 || seen.has(row.id)) continue;
    seen.add(row.id);
    rows.push(row);
    rememberStoredRow(row);
  }
  return rows.length === 0 ? undefined : rows;
}

/** A persisted discovered entry as a page row. */
function entryToRow(entry) {
  return {
    id: entry.id,
    name: entry.name,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    inputModalities: entry.vision === true ? ["text", "image"] : ["text"],
    reasoning: entry.reasoning === true || (Array.isArray(entry.levels) && entry.levels.length > 0),
    ...(Array.isArray(entry.levels) && entry.levels.length > 0 ? { levels: entry.levels } : {}),
    discovered: true,
  };
}

/** The shipped catalogue as page rows. */
function catalogueRows(adapter) {
  return MODEL_CATALOGUE.map((entry) => ({
    id: entry.id,
    name: entry.name,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    inputModalities: modalitiesFor(entry, adapter.ctx),
    reasoning: Array.isArray(entry.levels) && entry.levels.length > 0,
    ...(Array.isArray(entry.levels) && entry.levels.length > 0 ? { levels: entry.levels } : {}),
    ...(API_VISION.has(entry.id) ? { visionFromApi: API_VISION.get(entry.id) } : {}),
    discovered: false,
  }));
}

/** The discovered ids this row should keep advertising, newest first. */
function discoveredEntries(settings) {
  const persisted = Array.isArray(settings.discoveredModels) ? settings.discoveredModels : [];
  const saved = persistedInfo(settings);
  const ids = [...persisted, ...DISCOVERED.keys()];
  const seen = new Set();
  const entries = [];
  for (const id of ids) {
    if (!isChatModelId(id) || seen.has(id) || isCatalogueId(id)) continue;
    seen.add(id);
    const memory = DISCOVERED.get(id);
    const stored = saved[id];
    entries.push(
      memory ??
        (stored !== null && typeof stored === "object"
          ? {
              id,
              name: typeof stored.name === "string" && stored.name.length > 0 ? stored.name : id,
              contextWindow:
                Number.isSafeInteger(stored.contextWindow) && stored.contextWindow > 0 ? stored.contextWindow : 262144,
              maxTokens: Number.isSafeInteger(stored.maxTokens) && stored.maxTokens > 0 ? stored.maxTokens : 32768,
              vision: stored.vision === true,
              reasoning: stored.reasoning === true,
              ...(Array.isArray(stored.levels) && stored.levels.length > 0 ? { levels: stored.levels } : {}),
            }
          : {
              id,
              name: id,
              contextWindow: 262144,
              maxTokens: 32768,
            }),
    );
  }
  return entries;
}

/** Description shown for a route before any model is chosen. */
function catalogueEntry(modelId) {
  const known =
    CATALOGUE_BY_ID.get(modelId) ?? CATALOGUE_BY_ID.get(RETIRED_MODEL_IDS[modelId] ?? modelId);
  if (known !== undefined) return known;
  const discovered = DISCOVERED.get(modelId) ?? STORED.get(modelId);
  if (discovered !== undefined) return discovered;
  return {
    id: modelId,
    name: modelId,
    contextWindow: 262144,
    maxTokens: 32768,
  };
}

/**
 * The context window the registry will accept, or the conservative default.
 *
 * normalizeModelInfo rejects a non-integer or non-positive window
 * (INVALID_MODEL_CONTEXT), so a catalogue row with a bad number must not reach
 * it: the route would answer every resolve with an error instead of a model.
 */
function modelContextWindow(entry) {
  const window = entry?.contextWindow;
  if (Number.isSafeInteger(window) && window > 0) return window;
  return 131072;
}

/** The default output cap, inside the registry's 1..65536 range. */
function modelMaxTokens(entry) {
  const maxTokens = entry?.maxTokens;
  if (Number.isSafeInteger(maxTokens) && maxTokens > 0) return Math.min(maxTokens, 65536);
  return 8192;
}

/** The attachment service, read without touching an inject-gated property. */
function attachmentsOf(ctx) {
  if (ctx === undefined || ctx === null) return undefined;
  if (typeof ctx.get === "function") {
    const found = ctx.get("attachments");
    if (found !== undefined) return found;
  }
  try {
    return ctx.attachments;
  } catch {
    return undefined;
  }
}

/**
 * Input modalities to advertise for a model.
 *
 * A model only gets `image` when this route can actually turn the durable
 * attachment back into bytes (`readImageRequest`). Advertising an image
 * modality without that read would hand the model a message whose image was
 * silently dropped, which fails worse than the harness' own text placeholder.
 */
function modalitiesFor(entry, ctx) {
  // A discovery read's answer outranks the build-time snapshot; a discovered
  // row carries its own `vision` flag instead of the catalogue's `image` one.
  const image = API_VISION.has(entry.id)
    ? API_VISION.get(entry.id)
    : entry.image === true || entry.vision === true;
  if (!image) return ["text"];
  const attachments = attachmentsOf(ctx);
  return typeof attachments?.readImageRequest === "function" ? ["text", "image"] : ["text"];
}

/**
 * Default request-image budget.
 *
 * Mistral's prompt cache only serves a request whose beginning repeats
 * byte-for-byte, and a large image payload makes image-bearing requests miss it
 * entirely: measured Sessions whose steps carried an image fell to 1-26% cache
 * hit while text-only steps stayed at 86-100%, and the same Session's images
 * were 0.4-3.7 MB PNGs. The harness default for other providers (1568px / 4 MB)
 * produces ~1 MB base64 payloads; 1024px / 768 KB keeps a screenshot readable
 * at a fraction of that, which is what restores the cache.
 */
const DEFAULT_IMAGE_MAX_EDGE = 1024;
const DEFAULT_IMAGE_MAX_BYTES_KB = 768;

/** The request-image budget for one configuration generation. */
export function imageRequestTargetFor(settings) {
  const edge = Number(settings?.imageMaxEdge);
  const kilobytes = Number(settings?.imageMaxBytesKb);
  const width = Number.isFinite(edge) && edge >= 256 ? Math.min(4096, Math.round(edge)) : DEFAULT_IMAGE_MAX_EDGE;
  const maxImageBytes =
    (Number.isFinite(kilobytes) && kilobytes >= 64 ? Math.min(8192, Math.round(kilobytes)) : DEFAULT_IMAGE_MAX_BYTES_KB) *
    1024;
  return { width, height: width, maxImageBytes, imageTargetBytes: maxImageBytes };
}

/**
 * The image budget one request may carry.
 *
 * `maxImages` is Mistral's own ceiling. `countQuantum` is deliberately small:
 * the harness removes whole quanta oldest-first, so a quantum of 20 would answer
 * the 21st image by evicting twenty and leaving one — a cliff a visual workflow
 * reads as "it forgot everything". Four keeps the retained window between 17 and
 * 20 images, so each new screenshot retires roughly one old one.
 */
export const IMAGE_REQUEST_BUDGET = { representation: "base64", maxImages: 20, countQuantum: 4 };

/** How many recent image batches the opt-in cache mode keeps as pixels. */
export const DEFAULT_IMAGE_KEEP_BATCHES = 3;

/** Stable placeholder for one image the harness has offloaded. */
export function offloadedImagePlaceholder(ref) {
  const name = typeof ref?.name === "string" && ref.name.length > 0 ? `"${ref.name}" ` : "";
  const id = typeof ref?.attachmentId === "string" ? ref.attachmentId : "unknown attachment";
  // "not a failed read" is load-bearing: a model that finds a placeholder where
  // its own read_image result used to be otherwise reports the read as broken
  // and re-reads the file — exactly the churn the offload exists to avoid.
  return `[image omitted from this request to stay inside the image limit (not a failed read); ${name}(${id})]`;
}

/**
 * Replace every image the surface marked offloaded with its placeholder.
 *
 * The harness records the selection in the Session log, so this projection is
 * the same on every later request, resume and replay — which is what keeps the
 * prompt prefix stable.
 */
export function projectOffloadedMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const projected = messages.map((message) => {
    if (message === null || typeof message !== "object") return message;
    if (!Array.isArray(message.content)) return message;
    const marked = message.content.some(
      (block) => block !== null && typeof block === "object" && block.type === "image" && block.offloaded === true,
    );
    if (!marked) return message;
    changed = true;
    return {
      ...message,
      content: message.content.map((block) =>
        block !== null && typeof block === "object" && block.type === "image" && block.offloaded === true
          ? { type: "text", text: offloadedImagePlaceholder(block.attachment) }
          : block,
      ),
    };
  });
  return changed ? projected : messages;
}

/**
 * How many of the oldest retained images must still be offloaded.
 *
 * Mirrors the harness's own rule: whole count/byte quanta are removed
 * oldest-first, and already-offloaded occurrences do not count.
 * `versionBytes` reports the request-version byte length of one occurrence.
 */
export function requiredImageOffload(messages, budget, versionBytes) {
  if (!Array.isArray(messages)) return 0;
  const lengths = [];
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block === null || typeof block !== "object" || block.type !== "image") continue;
      if (block.offloaded === true) continue;
      const bytes = Number(versionBytes(block));
      const length = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
      lengths.push(budget.representation === "base64" ? Math.ceil(length / 3) * 4 : length);
    }
  }
  return offloadedImagePrefixCount(lengths, budget);
}

/** The harness's prefix rule: whole count/byte quanta removed, oldest first. */
function offloadedImagePrefixCount(lengths, budget) {
  const total = lengths.reduce((sum, bytes) => sum + bytes, 0);
  const excessCount = budget.maxImages === undefined ? 0 : Math.max(0, lengths.length - budget.maxImages);
  const excessBytes = budget.maxBytes === undefined ? 0 : Math.max(0, total - budget.maxBytes);
  if (excessCount === 0 && excessBytes === 0) return 0;
  const countQuantum = budget.countQuantum ?? 1;
  const byteQuantum = budget.byteQuantum ?? 1;
  const removeCount = excessCount === 0 ? 0 : Math.ceil(excessCount / countQuantum) * countQuantum;
  const removeBytes = excessBytes === 0 ? 0 : Math.ceil(excessBytes / byteQuantum) * byteQuantum;
  let count = 0;
  let removedBytes = 0;
  for (const imageBytes of lengths) {
    if (
      count >= removeCount &&
      (removeBytes === 0 || (byteQuantum === 1 ? removedBytes >= removeBytes : removedBytes > removeBytes))
    ) {
      break;
    }
    removedBytes += imageBytes;
    count += 1;
  }
  return count;
}

/**
 * How many already-seen images should be offloaded before this request.
 *
 * "Seen" means the model has answered since the image arrived, so re-sending it
 * cannot teach it anything — it only moves the transcript's first difference
 * deeper into the cached prefix. Offloading it now puts that difference at the
 * recent tail, where the cache misses anyway.
 *
 * The most recent `keepBatches` runs of image-bearing messages stay, because a
 * visual workflow compares one render against the previous one: offloading the
 * previous batch is what makes a model report that it "forgot" the image it just
 * looked at. A run is a contiguous group of image-bearing messages — one batch
 * of `read_image` calls arrives as one tool-result message per image.
 */
export function seenImageOffloadCount(messages, provider, model, keepBatches = 1) {
  if (!Array.isArray(messages)) return 0;
  let lastAnswer = -1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === null || typeof message !== "object") continue;
    if (message.role !== "assistant") continue;
    const source = message.source;
    if (source !== null && typeof source === "object" && source.kind === "model") {
      if (source.provider === provider && source.model === model) lastAnswer = index;
    }
  }
  if (lastAnswer < 0) return 0;
  const carriesImage = (message) =>
    message !== null &&
    typeof message === "object" &&
    message.role !== "assistant" &&
    Array.isArray(message.content) &&
    message.content.some((block) => block !== null && typeof block === "object" && block.type === "image" && block.offloaded !== true);
  // Collect the runs, then exempt the newest `keepBatches` of them.
  const runs = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (!carriesImage(messages[index])) continue;
    if (runs.length > 0 && runs[runs.length - 1].end === index - 1) runs[runs.length - 1].end = index;
    else runs.push({ start: index, end: index });
  }
  const keep = Math.max(0, Math.floor(Number(keepBatches) || 0));
  const exempt = new Set();
  for (const run of runs.slice(Math.max(0, runs.length - keep))) {
    for (let index = run.start; index <= run.end; index += 1) exempt.add(index);
  }
  let count = 0;
  for (let index = 0; index < lastAnswer; index += 1) {
    if (exempt.has(index)) continue;
    const message = messages[index];
    if (message === null || typeof message !== "object") continue;
    if (message.role !== "user" && message.role !== "tool") continue;
    // Only a durable surface node can be offloaded.
    if (typeof message.id !== "string") continue;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block === null || typeof block !== "object") continue;
      if (block.type === "image" && block.offloaded !== true) count += 1;
    }
  }
  return count;
}

/**
 * Sticky-routing header for Mistral's own hosts.
 *
 * Mistral's prompt cache lives on the backend instance that served a prefix, so
 * a request routed to a different instance misses even when the prefix is
 * byte-identical. Mistral's own Vibe CLI pins every request of a session to one
 * instance with `x-affinity: <session id>`. The header is undocumented, so this
 * route only sends it to Mistral's own hosts and can be turned off.
 */
export function affinityHeader(settings, sessionId) {
  if (settings?.sendAffinity === false) return {};
  if (typeof sessionId !== "string" || sessionId.length === 0) return {};
  const base = typeof settings?.baseURL === "string" && settings.baseURL.length > 0 ? settings.baseURL : DEFAULT_BASE_URL;
  if (!isMistralBaseURL(base)) return {};
  return { "x-affinity": sessionId };
}

/**
 * Build an Error carrying the adapter-failure snapshot the harness trusts.
 *
 * `normalizeLlmFailure` accepts a foreign error's own `failure` only when it
 * agrees with the error's own `code`, so both are set here.
 */
export function mistralFailure(message, code, extra) {
  const error = new Error(message);
  error.code = code;
  error.failure = {
    message,
    code,
    ...extra === undefined ? {} : extra,
  };
  return error;
}

/**
 * Last rate-limit observations, one reading per credential.
 *
 * Mistral answers with two independent budgets per response: requests
 * (`ratelimit-limit` / `-remaining` / `-reset`, sometimes mirrored as
 * `x-ratelimit-*-requests`) and tokens (`x-ratelimit-limit-tokens` /
 * `-remaining-tokens` / `-reset-tokens`). They are enforced independently, and
 * a `429` carries `Retry-After`. Capturing them costs nothing and turns every
 * ordinary request into a quota reading.
 *
 * Keyed by credential because the limits are counted per key: one reading for
 * both provider routes meant an exhausted Studio budget refused Vibe turns and
 * the other way round, which is a stall neither key asked for.
 */
const LIMITS = new Map();

/** Rotating keys would grow the map without bound; the pill needs the last few. */
const LIMIT_BUCKETS = 4;

/**
 * A zeroed budget with no reset header would refuse every call forever, and
 * nothing would ever refresh it, because a refused call sends nothing. A reading
 * older than this is not evidence of anything.
 */
const LIMIT_TTL_MS = 10 * 60 * 1000;

/** A non-secret fingerprint of a credential, safe to use as a map key. */
export function credentialBucket(key) {
  const text = typeof key === "string" ? key : "";
  if (text.length === 0) return "";
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

function limitReading(bucket) {
  const name = bucket === undefined ? "" : String(bucket);
  const found = LIMITS.get(name);
  if (found !== undefined) {
    // An entry that never carried a reading is inert, so it never needs expiring.
    const at = typeof found.at === "string" ? Date.parse(found.at) : Number.NaN;
    if (!Number.isFinite(at) || Date.now() - at <= LIMIT_TTL_MS) return found;
    LIMITS.delete(name);
  }
  const fresh = {
    rpm: { limit: undefined, remaining: undefined, resetAt: undefined },
    tpm: { limit: undefined, remaining: undefined, resetAt: undefined },
    retryAfterSeconds: undefined,
    status: undefined,
    at: undefined,
    source: undefined,
  };
  LIMITS.set(name, fresh);
  if (LIMITS.size > LIMIT_BUCKETS) {
    for (const previous of LIMITS.keys()) {
      if (LIMITS.size <= LIMIT_BUCKETS) break;
      if (previous !== name) LIMITS.delete(previous);
    }
  }
  return fresh;
}

/** A rate-limit reset may be epoch seconds, seconds from now, or a duration. */
function resetInstant(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (text.length === 0) return undefined;
  // "6m0s", "1s", "200ms": a duration, which Number() would turn into NaN and so
  // into "no reset known" — the one shape that can pin a refusal in place.
  if (/[a-z]/i.test(text)) {
    const part = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi;
    let totalMs = 0;
    let matched = false;
    for (let slice = part.exec(text); slice !== null; slice = part.exec(text)) {
      matched = true;
      const amount = Number(slice[1]);
      const unit = slice[2].toLowerCase();
      totalMs += unit === "h" ? amount * 3600000 : unit === "m" ? amount * 60000 : unit === "s" ? amount * 1000 : amount;
    }
    return matched && Number.isFinite(totalMs) ? Date.now() + totalMs : undefined;
  }
  const seconds = Number(text);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  // Epoch seconds for any date after 1973 are far above a one-month delta.
  return seconds > 1e7 ? seconds * 1000 : Date.now() + seconds * 1000;
}

function headerValue(headers, name) {
  if (headers === undefined || headers === null) return undefined;
  const direct = typeof headers.get === "function" ? headers.get(name) : undefined;
  if (direct !== undefined && direct !== null) return direct;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

function readBudget(headers, limitName, remainingName, resetName, altLimitName, altRemainingName, altResetName) {
  const limit = headerValue(headers, limitName) ?? headerValue(headers, altLimitName);
  const remaining = headerValue(headers, remainingName) ?? headerValue(headers, altRemainingName);
  const reset = headerValue(headers, resetName) ?? headerValue(headers, altResetName);
  if (limit === undefined && remaining === undefined && reset === undefined) return undefined;
  return {
    limit: limit === undefined ? undefined : Number(limit),
    remaining: remaining === undefined ? undefined : Number(remaining),
    resetAt: resetInstant(reset),
  };
}

/** Record whatever quota headers a Mistral response carried. */
export function captureLimits(headers, source, bucket) {
  const limits = limitReading(bucket);
  if (headers === undefined || headers === null) return limits;
  const rpm = readBudget(
    headers,
    "ratelimit-limit",
    "ratelimit-remaining",
    "ratelimit-reset",
    "x-ratelimit-limit-requests",
    "x-ratelimit-remaining-requests",
    "x-ratelimit-reset-requests",
  );
  const tpm = readBudget(
    headers,
    "x-ratelimit-limit-tokens",
    "x-ratelimit-remaining-tokens",
    "x-ratelimit-reset-tokens",
    "ratelimit-limit-tokens",
    "ratelimit-remaining-tokens",
    "ratelimit-reset-tokens",
  );
  if (rpm === undefined && tpm === undefined) return limits;
  if (rpm !== undefined) limits.rpm = rpm;
  if (tpm !== undefined) limits.tpm = tpm;
  const retryAfter = headerValue(headers, "retry-after");
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    limits.retryAfterSeconds = Number.isFinite(seconds) ? seconds : undefined;
  }
  limits.source = source;
  limits.at = new Date().toISOString();
  return limits;
}

/** A serialisable reading for the settings page. */
export function limitSnapshot(bucket) {
  const limits = limitReading(bucket);
  return {
    rpm: { ...limits.rpm },
    tpm: { ...limits.tpm },
    retryAfterSeconds: limits.retryAfterSeconds,
    status: limits.status,
    source: limits.source,
    at: limits.at,
  };
}

/**
 * Refuse a request the quota already rules out.
 *
 * Only an exhausted budget with a reset still in the future is treated as
 * certain — everything else just sends and learns from the response, because a
 * stale snapshot must never block work that would have succeeded.
 */
function exhaustedBudget(budget) {
  if (budget === undefined || budget.remaining === undefined) return undefined;
  if (budget.remaining > 0) return undefined;
  if (budget.resetAt !== undefined && budget.resetAt <= Date.now()) return undefined;
  return budget;
}

function preflight(bucket) {
  const limits = limitReading(bucket);
  const rpm = exhaustedBudget(limits.rpm);
  const tpm = exhaustedBudget(limits.tpm);
  if (rpm === undefined && tpm === undefined) return;
  const resetAt = Math.min(
    ...[rpm?.resetAt, tpm?.resetAt].filter((value) => typeof value === "number"),
  );
  const retryAfterSeconds = Number.isFinite(resetAt) && resetAt > Date.now()
    ? Math.ceil((resetAt - Date.now()) / 1000)
    : limits.retryAfterSeconds;
  throw mistralFailure(
    `Mistral Vibe: the ${rpm !== undefined ? "request" : "token"} budget is exhausted${
      retryAfterSeconds === undefined ? "" : `; retry in ${retryAfterSeconds}s`
    }.`,
    "RATE_LIMIT",
    retryAfterSeconds === undefined ? {} : { retryAfterSeconds },
  );
}

/** Mistral's error bodies are JSON, and the type names the bucket that ran out. */
function errorBody(text) {
  if (typeof text !== "string" || text.length === 0) return undefined;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch (error) {
    return undefined;
  }
}

function classifyStatus(status, bodyText) {
  const text = typeof bodyText === "string" ? bodyText : "";
  const body = text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
  const suffix = body.length > 0 ? `: ${body}` : "";
  // A lane in front of Mistral can refuse the call itself. Its body is not
  // Mistral's error shape and names its own code, so blaming the provider would
  // send the reader looking in the wrong place.
  const lane = (() => {
    try {
      const parsed = JSON.parse(text);
      const code = parsed?.error?.code;
      if (parsed?.bili_final === true || (typeof code === "string" && code.startsWith("dsh_"))) return parsed;
      return undefined;
    } catch {
      return undefined;
    }
  })();
  if (lane !== undefined) {
    const code = typeof lane.error?.code === "string" ? lane.error.code : "UPSTREAM_REFUSED";
    const said = typeof lane.error?.message === "string" && lane.error.message.length > 0
      ? lane.error.message
      : "the request was refused before Mistral answered.";
    return mistralFailure(
      `Mistral Vibe: the lane in front of Mistral refused this call (${code}): ${said}`,
      "UPSTREAM_REFUSED",
      { status, code },
    );
  }
  if (status === 401 || status === 403) {
    return mistralFailure(`Mistral rejected the API key (${status})${suffix}`, "AUTH", { status });
  }
  if (status === 402) {
    // Mistral says which allowance ran out rather than only "no credit":
    // {"type":"billing_vibe_budget_exhausted","message":"Vibe budget exhausted."}
    const typed = errorBody(text);
    const kind = typed !== undefined && typeof typed.type === "string" ? typed.type : undefined;
    if (kind !== undefined && kind.startsWith("billing_")) {
      const bucket = kind === "billing_vibe_budget_exhausted"
        ? "Vibe Code"
        : kind === "billing_api_budget_exhausted"
          ? "API"
          : "monthly";
      // The refusal is the only place Mistral names the bucket a call debited, so
      // the pill follows it from here on instead of guessing from the credential.
      rememberAllowance(kind === "billing_vibe_budget_exhausted" ? "vibe" : kind === "billing_api_budget_exhausted" ? "api" : undefined);
      const said = typed !== undefined && typeof typed.message === "string" && typed.message.length > 0
        ? typed.message
        : `The ${bucket} allowance is spent.`;
      return mistralFailure(
        `Mistral Vibe: ${said}${/[.!?]$/.test(said) ? "" : "."} This route draws on the ${bucket} allowance; GET /v1/billing/budget shows when it resets.`,
        "QUOTA_EXCEEDED",
        { status, type: kind },
      );
    }
    return mistralFailure(`Mistral refused the request for lack of credit (${status})${suffix}`, "QUOTA_EXCEEDED", { status });
  }
  if (status === 429) {
    return mistralFailure(`Mistral rate-limited the request (429)${suffix}`, "RATE_LIMIT", { status });
  }
  if (status >= 500) {
    return mistralFailure(`Mistral failed the request (${status})${suffix}`, "SERVER", { status });
  }
  if (status === 408 || status === 504) {
    return mistralFailure(`Mistral timed out (${status})${suffix}`, "TIMEOUT", { status });
  }
  // The build is part of the message: a rejected body is only diagnosable when
  // the error names the code that composed it.
  return mistralFailure(`Mistral rejected the request (${status}) [${BUILD}]${suffix}`, "INVALID_REQUEST", {
    status,
  });
}

/** Read one credential reference through the credentials service, then the env. */
async function lookupSecret(ctx, ref) {
  const credentials = ctx === undefined ? undefined : ctx.get("credentials");
  if (credentials !== undefined && typeof credentials.resolve === "function") {
    try {
      const hit = await credentials.resolve(ref);
      const value = typeof hit === "string" ? hit : hit === undefined || hit === null ? undefined : hit.value;
      if (typeof value === "string" && value.length > 0) return value;
    } catch {
      // A missing record is normal; fall through to the process environment.
    }
  }
  const fromEnv = typeof process !== "undefined" ? process.env?.[ref] : undefined;
  return typeof fromEnv === "string" && fromEnv.length > 0 ? fromEnv : undefined;
}

/** A key is printable ASCII with no spaces; anything else cannot be an HTTP header value. */
const LEGAL_KEY = /^[\x21-\x7E]+$/;

/**
 * Write one credential, or report that this profile has no store to write to.
 *
 * Returns `true` when the store holds the value now, `false` when no credentials
 * service is mounted -- the caller then keeps the value in its own row, which is
 * the only home a command-line profile has. A store that exists and refuses the
 * write throws instead: answering "not stored" there would drop the key into
 * cordis.patch.yml in plain text, the exact outcome this helper prevents.
 */
export async function writeCredential(credentials, ref, value) {
  if (credentials === undefined || credentials === null) return false;
  const text = typeof value === "string" ? value : "";
  if (text.length > 0) {
    if (typeof credentials.set !== "function") return false;
  } else if (typeof credentials.unset !== "function") {
    return false;
  }
  try {
    if (text.length === 0) await credentials.unset(ref);
    else await credentials.set(ref, text);
    return true;
  } catch (error) {
    throw mistralFailure(
      `Mistral Vibe: the credential store refused "${ref}" (${shortError(error)}), so nothing was saved`,
      "CREDENTIAL_STORE",
    );
  }
}

/** True when the host's environment carries a non-empty value for this reference. */
export function credentialInEnv(ref) {
  if (typeof ref !== "string" || ref.length === 0) return false;
  const raw = typeof process !== "undefined" ? process.env?.[ref] : undefined;
  return typeof raw === "string" && raw.trim().length > 0;
}

/**
 * The bearer this route sends: a stored key, or whatever a command prints.
 *
 * Mistral separates a Vibe session credential from a plain API key server-side,
 * and /v1/models proves the model id is not the signal — `mistral-vibe-cli-latest`
 * is an alias of `mistral-medium-latest` and both bill as `mistral-medium-3-5`.
 * So the only lever a caller has is which credential goes out. Give this route a
 * command that prints one and it sends that instead of the stored key.
 *
 * The output is trimmed and cached for a minute: a session token expires, but a
 * keyring or token-file read on every request would be worse.
 */
export function credentialFromCommand(command, run = defaultCommandRunner) {
  if (typeof command !== "string" || command.trim().length === 0) return undefined;
  const now = Date.now();
  if (COMMAND_CACHE.command === command && now - COMMAND_CACHE.at < COMMAND_TTL_MS) {
    return COMMAND_CACHE.value;
  }
  let value;
  try {
    const printed = run(command);
    const first = String(printed ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    value = first !== undefined && LEGAL_KEY.test(first) ? first : undefined;
  } catch {
    value = undefined;
  }
  COMMAND_CACHE.at = now;
  COMMAND_CACHE.command = command;
  COMMAND_CACHE.value = value;
  return value;
}

/** Runs a shell command and returns its stdout; exported so a test can replace it. */
export function defaultCommandRunner(command) {
  const isWindows = process.platform === "win32";
  return execFileSync(
    isWindows ? process.env.ComSpec ?? "cmd.exe" : "/bin/sh",
    isWindows ? ["/d", "/s", "/c", command] : ["-c", command],
    { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
}

function normaliseKey(raw, ref) {
  const value = raw.trim();
  if (value.length === 0) {
    throw mistralFailure(`Mistral Vibe: credential "${ref}" is blank`, "MISSING_CREDENTIAL");
  }
  if (!LEGAL_KEY.test(value)) {
    throw mistralFailure(
      `Mistral Vibe: credential "${ref}" contains characters an API key cannot contain`,
      "INVALID_REQUEST",
    );
  }
  return value;
}

/**
 * Stable 9-character tool-call id, matching Mistral's accepted id shape.
 *
 * The whole id is hashed, never truncated: harness ids share a long prefix
 * (`chatcmpltool…`), so slicing the first nine alphanumerics gave every call in
 * one message the same id `chatcmplt`, and the session log then refused to load
 * with "assistant/message repeats advertised tool call chatcmplt".
 */
function shortToolId(original, attempt, serial) {
  const seed = `${String(original)}#${attempt}${serial === undefined ? "" : `#${serial}`}`;
  let first = 2166136261;
  let second = 0x811c9dc5 ^ 0x5bf03635;
  for (let index = 0; index < seed.length; index += 1) {
    const code = seed.charCodeAt(index);
    first ^= code;
    first = Math.imul(first, 16777619) >>> 0;
    second = Math.imul(second ^ code, 2654435761) >>> 0;
  }
  const body = `${first.toString(36).padStart(7, "0")}${second.toString(36).padStart(5, "0")}`;
  return `c${body}`.slice(0, 9);
}

function blocksToText(content, allowNotes) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    if (block.type === "text") {
      text += typeof block.text === "string" ? block.text : "";
      continue;
    }
    if (!allowNotes) continue;
    if (block.type === "tool-addition") {
      text += `\n[tool available: ${block.name ?? "unknown"}]\n`;
      continue;
    }
    if (block.type === "tool-removal") {
      text += `\n[tool withdrawn: ${block.name ?? "unknown"}]\n`;
      continue;
    }
    if (block.type === "image") {
      text += "\n[image omitted]\n";
      continue;
    }
    if (block.type === "file") {
      text += "\n[file omitted]\n";
    }
  }
  return text;
}

function toolArgumentsOf(block) {
  if (typeof block.arguments === "string") return block.arguments;
  if (block.arguments === undefined || block.arguments === null) return "{}";
  try {
    return JSON.stringify(block.arguments);
  } catch {
    return "{}";
  }
}

/** Convert the harness transcript into Mistral chat messages. */
async function toMistralMessages(options, attachments, signal, replayReasoning = false, target = imageRequestTargetFor({})) {
  const out = [];
  const ids = new Map();
  const used = new Set();
  const shortId = (original) => {
    const key = typeof original === "string" && original.length > 0 ? original : "call";
    const known = ids.get(key);
    if (known !== undefined) return known;
    let attempt = 0;
    let candidate = shortToolId(key, attempt);
    while (used.has(candidate)) {
      attempt += 1;
      candidate = shortToolId(key, attempt);
    }
    used.add(candidate);
    ids.set(key, candidate);
    return candidate;
  };

  /**
   * Turn one user message into Mistral content.
   *
   * A message with images becomes a content-part array; anything else stays a
   * plain string so the text path on the wire is unchanged. An image the route
   * cannot read is replaced by a placeholder rather than dropping silently or
   * failing the whole turn.
   */
  const userContent = async (content) => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts = [];
    for (const block of content) {
      if (block === null || typeof block !== "object") continue;
      if (block.type === "text") {
        if (typeof block.text === "string" && block.text.length > 0) {
          parts.push({ type: "text", text: block.text });
        }
        continue;
      }
      if (block.type !== "image") continue;
      const ref = block.attachment;
      if (typeof attachments?.readImageRequest !== "function") {
        parts.push({ type: "text", text: "\n[image omitted: this route is text only]\n" });
        continue;
      }
      try {
        const image = await attachments.readImageRequest(ref, target, signal);
        const bytes = image?.data;
        if (bytes === undefined || bytes === null) throw new Error("empty image");
        const base64 = Buffer.from(bytes).toString("base64");
        parts.push({
          type: "image_url",
          image_url: `data:${image.mediaType ?? ref?.mediaType ?? "image/png"};base64,${base64}`,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        parts.push({ type: "text", text: `\n[image could not be read: ${reason.slice(0, 120)}]\n` });
      }
    }
    // Collapse to a string when nothing but text survived, matching Mistral's
    // simplest accepted shape.
    if (parts.every((part) => part.type === "text")) {
      return parts.map((part) => part.text).join("");
    }
    return parts;
  };

  let system = typeof options.system === "string" ? options.system.trim() : "";
  let sawConversation = false;

  for (const message of options.messages ?? []) {
    if (message === null || typeof message !== "object") continue;
    const role = message.role;

    if (!sawConversation && (role === "system" || role === "developer")) {
      const text = (typeof message.content === "string" ? message.content : blocksToText(message.content, true)).trim();
      if (text.length > 0) system = system.length > 0 ? `${system}\n\n${text}` : text;
      continue;
    }

    sawConversation = true;

    if (role === "system" || role === "developer") {
      const text = blocksToText(message.content, true).trim();
      if (text.length > 0) {
        out.push({ role: "user", content: `<system-reminder>\n${text}\n</system-reminder>` });
      }
      continue;
    }

    if (role === "user") {
      out.push({ role: "user", content: await userContent(message.content) });
      continue;
    }

    if (role === "assistant") {
      // Older and imported sessions store assistant content as a plain string.
      let text = typeof message.content === "string" ? message.content : "";
      const toolCalls = [];
      // Vibe replays reasoning as `thinking` chunks inside `content`, never as a
      // sibling field: that is the only shape Mistral's assistant message
      // declares, and it keeps the model's own reasoning across a replay.
      const thinking = [];
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block === null || typeof block !== "object") continue;
        if (block.type === "text") {
          text += typeof block.text === "string" ? block.text : "";
          continue;
        }
        if (block.type === "reasoning") {
          if (replayReasoning && typeof block.text === "string" && block.text.length > 0) {
            thinking.push({ type: "thinking", thinking: [{ type: "text", text: block.text }] });
          }
          continue;
        }
        if (block.type === "tool-call") {
          toolCalls.push({
            id: shortId(block.id),
            type: "function",
            function: {
              name: String(block.name ?? "tool"),
              arguments: toolArgumentsOf(block),
            },
          });
        }
      }
      if (thinking.length === 0 && text.length === 0 && toolCalls.length === 0) continue;
      const content = thinking.length > 0
        ? [...thinking, ...(text.length > 0 ? [{ type: "text", text }] : [])]
        : text;
      const entry = { role: "assistant", content };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      out.push(entry);
      continue;
    }

    if (role === "tool") {
      const callId = message.toolCallId ?? message.source?.callId;
      out.push({
        role: "tool",
        tool_call_id: shortId(callId),
        content: blocksToText(message.content, false),
      });
    }
  }

  if (system.length > 0) out.unshift({ role: "system", content: system });
  return out;
}

/**
 * Rebuild every wire message from the fields Mistral's schema declares.
 *
 * Mistral validates message shapes strictly — an extra key is a 422, not a
 * warning — and two upstream layers are known to widen an assistant turn:
 * pi-ai adds `reasoning_content` (its DeepSeek replay convention), and a
 * forked or imported session can replay whatever it stored. Rebuilding here
 * makes the wire independent of that: only role/content/tool_calls survive.
 */
export function sanitizeMessages(messages) {
  /** Keep only the chunk types Mistral's assistant content declares. */
  const cleanChunks = (content) => {
    if (!Array.isArray(content)) return undefined;
    const chunks = [];
    for (const chunk of content) {
      if (chunk === null || typeof chunk !== "object") continue;
      if (chunk.type === "thinking") {
        const items = Array.isArray(chunk.thinking) ? chunk.thinking : [];
        const texts = items
          .filter((item) => item !== null && typeof item === "object" && typeof item.text === "string")
          .map((item) => ({ type: "text", text: item.text }));
        if (texts.length > 0) chunks.push({ type: "thinking", thinking: texts });
        continue;
      }
      if (chunk.type === "text" && typeof chunk.text === "string") {
        chunks.push({ type: "text", text: chunk.text });
      }
    }
    return chunks;
  };

  const cleanToolCalls = (calls) =>
    calls
      .filter((call) => call !== null && typeof call === "object")
      .map((call) => ({
        id: typeof call.id === "string" ? call.id : "",
        type: "function",
        function: {
          name: String(call.function?.name ?? "tool"),
          arguments: call.function?.arguments ?? "{}",
        },
      }));

  const out = [];
  for (const message of messages ?? []) {
    if (message === null || typeof message !== "object") continue;
    const role = message.role;
    if (role === "assistant") {
      const chunks = cleanChunks(message.content);
      const text = typeof message.content === "string" ? message.content : "";
      const toolCalls = Array.isArray(message.tool_calls) ? cleanToolCalls(message.tool_calls) : [];
      // A thinking-only turn is still a turn: Vibe replays those chunks too.
      if (text.length === 0 && toolCalls.length === 0 && (chunks === undefined || chunks.length === 0)) {
        continue;
      }
      const clean = { role: "assistant", content: chunks ?? text };
      if (toolCalls.length > 0) clean.tool_calls = toolCalls;
      out.push(clean);
      continue;
    }
    if (role === "tool") {
      out.push({ role: "tool", tool_call_id: message.tool_call_id, content: message.content ?? "" });
      continue;
    }
    if (role === "system" || role === "user") {
      out.push({ role, content: message.content });
    }
  }
  return out;
}

/**
 * How `fetch` reached this module.
 *
 * A host may replace the global with an accessor that rewrites requests
 * (the inspector does). Knowing which one this adapter captured is the
 * difference between "my body was wrong" and "my body was altered after me".
 */
const FETCH_KIND = (() => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  if (descriptor === undefined) return "missing";
  return descriptor.get === undefined ? "value" : "accessor";
})();

/** A short, stable identity for a payload, so two reports can be compared. */
function payloadDigest(payload) {
  return createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

/** Fields Mistral's message schema rejects outright. */
const STRIPPED_WIRE_FIELDS = ["reasoning_content", "reasoning", "cache_control", "provider_metadata"];

/**
 * Remove undeclared fields from the serialised request body.
 *
 * `sanitizeMessages` rebuilds every message, so this is redundant on the normal
 * path — but a body is only worth sending if it is malformed-proof. A 422 costs
 * the whole turn, and `reasoning_content` is the DeepSeek replay convention, so
 * it can appear in a history this route did not write (a fork, an import, or
 * another provider's cached conversation).
 *
 * It walks the parsed body rather than matching text: a JSON field can be first,
 * middle or last in its object, and a regex keyed on the preceding comma misses
 * the first-key case — which is exactly how one leak survived.
 */
export function stripWireFields(json) {
  let body;
  try {
    body = JSON.parse(json);
  } catch {
    // Not JSON: hand it back untouched rather than corrupting it.
    return json;
  }
  const lists = [body?.messages];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const message of list) {
      if (message === null || typeof message !== "object") continue;
      for (const field of STRIPPED_WIRE_FIELDS) delete message[field];
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (call !== null && typeof call === "object") {
            for (const field of STRIPPED_WIRE_FIELDS) delete call[field];
          }
        }
      }
    }
  }
  return JSON.stringify(body);
}

/**
 * A request body Mistral's gateway accepts.
 *
 * The gateway answers `503` with `{"code":"3800"}` for a body around 5 MB after
 * roughly 30 s, measured: 3.1 MB → 200 in 17.8 s, 5.3 MB → 503 in 38 s. The
 * harness sizes a prompt by tokens against the model's context window, so a
 * long session happily builds a body the gateway refuses. Trim from the oldest
 * turn instead, so the newest instruction always survives.
 *
 * A turn is dropped whole: an assistant message with tool calls takes its tool
 * results with it, because a result whose call is gone is invalid. System
 * messages and the final message are never dropped.
 */
export function trimToByteBudget(messages, budget) {
  if (!Array.isArray(messages) || messages.length === 0) return { messages, dropped: 0 };
  const sizeOf = (list) => Buffer.byteLength(JSON.stringify(list));
  if (budget === undefined || budget <= 0 || sizeOf(messages) <= budget) {
    return { messages, dropped: 0 };
  }
  const kept = messages.slice();
  let dropped = 0;
  while (sizeOf(kept) > budget && kept.length > 1) {
    let index = -1;
    for (let i = 0; i < kept.length - 1; i += 1) {
      if (kept[i]?.role !== "system") {
        index = i;
        break;
      }
    }
    if (index === -1) break;
    const first = kept[index];
    let take = 1;
    if (first?.role === "assistant" && Array.isArray(first.tool_calls) && first.tool_calls.length > 0) {
      while (index + take < kept.length - 1 && kept[index + take]?.role === "tool") take += 1;
    }
    // A lone tool result cannot stand without its call: walk back over the run.
    if (first?.role === "tool") {
      while (index + take < kept.length - 1 && kept[index + take]?.role === "tool") take += 1;
    }
    kept.splice(index, take);
    dropped += take;
  }
  return { messages: kept, dropped };
}

/**
 * Drop the tool messages Mistral would reject.
 *
 * A `tool` message is only valid directly after the assistant message that
 * announced its `tool_call_id`. Trimming the oldest turns, a compaction or a
 * resumed Session can leave a result whose call is gone — Mistral answers
 * `422 invalid_request_error` naming that message, and the turn never starts.
 * The repair is lossy in exactly one direction: an unanswerable result goes,
 * and a call whose results all went loses its `tool_calls` so the assistant
 * message stays valid.
 */
export function repairToolSequence(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  // Pass one: keep a result only while its call is still open.
  const open = new Set();
  const kept = [];
  let removed = 0;
  for (const message of messages) {
    if (message === null || typeof message !== "object") {
      removed += 1;
      continue;
    }
    if (message.role === "tool") {
      const id = message.tool_call_id;
      if (typeof id !== "string" || !open.has(id)) {
        removed += 1;
        continue;
      }
      open.delete(id);
      kept.push(message);
      continue;
    }
    if (message.role === "assistant") {
      open.clear();
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const call of calls) {
        if (typeof call?.id === "string" && call.id.length > 0) open.add(call.id);
      }
      kept.push(message);
      continue;
    }
    // Anything else (user, system) closes the run: a later result is an orphan.
    open.clear();
    kept.push(message);
  }
  if (removed === 0 && kept.length === messages.length) {
    // Nothing was orphaned, but an unanswered call is still invalid, so keep going.
  }
  // Pass two: an assistant call whose results all went loses the call.
  const answered = new Set(kept.filter((message) => message.role === "tool").map((message) => message.tool_call_id));
  const repaired = kept.map((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) {
      return message;
    }
    const calls = message.tool_calls.filter((call) => typeof call?.id === "string" && answered.has(call.id));
    if (calls.length === message.tool_calls.length) return message;
    removed += message.tool_calls.length - calls.length;
    const content = message.content;
    const empty = content === undefined || content === null || content === "" ||
      (Array.isArray(content) && content.every((block) => block?.type !== "text" || !block.text));
    if (calls.length === 0) {
      if (empty) return undefined;
      const { tool_calls: _calls, parallel_tool_calls: _parallel, ...rest } = message;
      return rest;
    }
    return { ...message, tool_calls: calls };
  });
  const out = repaired.filter((message) => message !== undefined);
  return removed === 0 ? messages : out;
}

function toMistralTools(tools) {
  const out = [];
  for (const tool of tools ?? []) {
    if (tool === null || typeof tool !== "object") continue;
    const name = tool.name;
    if (typeof name !== "string" || name.length === 0) continue;
    const schema = tool.parameters ?? tool.inputSchema ?? tool.schema;
    out.push({
      type: "function",
      function: {
        name,
        description: typeof tool.description === "string" ? tool.description : "",
        parameters:
          schema !== null && typeof schema === "object" ? schema : { type: "object", properties: {} },
      },
    });
  }
  return out;
}

function reasoningMetadata(entry) {
  const levels = entry.levels;
  if (!Array.isArray(levels) || levels.length === 0) return undefined;
  const ordered = THINKING_ORDER.filter((level) => levels.includes(level));
  if (ordered.length === 0) return undefined;
  const efforts = ordered.map((level) => ({
    id: level,
    name: LEVEL_NAMES[level] ?? level,
    ...LEVEL_DESCRIPTIONS[level] === undefined ? {} : { description: LEVEL_DESCRIPTIONS[level] },
  }));
  const defaultEffort = ordered.includes("off") ? "off" : ordered[0];
  return { efforts, defaultEffort };
}

/**
 * Unwrap cosmokit volatile references in a resolved plugin config.
 * A `volatile()` schema field is materialised as a reference object whose
 * `get()` returns the immutable snapshot, so reading the field directly would
 * yield the wrapper instead of the configured value. `isVolatile` matches on a
 * globally registered symbol, so it works across module copies.
 */
function unwrapConfig(raw) {
  if (typeof raw !== "object" || raw === null) return {};
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, isVolatile(value) ? value.get() : value]),
  );
}

export class MistralVibeAdapter {
  constructor(config) {
    this.config = config;
    // Tool-call ids must be unique for the whole session, not just one turn: a
    // provider that numbers its calls `call_0`, `call_1`, … per response would
    // otherwise repeat an id and the log would refuse to load. This counter never
    // resets, so every emitted id is globally fresh.
    this.callSerial = 0;
  }

  settings() {
    const raw = unwrapConfig(this.config() ?? {});
    return {
      displayName: typeof raw.displayName === "string" && raw.displayName.length > 0 ? raw.displayName : DISPLAY_NAME,
      baseURL: typeof raw.baseURL === "string" && raw.baseURL.length > 0 ? raw.baseURL : DEFAULT_BASE_URL,
      apiKeyEnv:
        typeof raw.apiKeyEnv === "string" && raw.apiKeyEnv.length > 0 ? raw.apiKeyEnv : DEFAULT_API_KEY_ENV,
      apiKey: typeof raw.apiKey === "string" && raw.apiKey.length > 0 ? raw.apiKey : undefined,
      studioApiKey:
        typeof raw.studioApiKey === "string" && raw.studioApiKey.length > 0 ? raw.studioApiKey : undefined,
      disabledModels: Array.isArray(raw.disabledModels) ? raw.disabledModels : [],
      // The stored model list and its legacy per-id form, so a caller can read
      // the whole list without touching the settings document itself.
      modelsJson: typeof raw.modelsJson === "string" ? raw.modelsJson : "",
      discoveredModels: Array.isArray(raw.discoveredModels) ? raw.discoveredModels : [],
      discoveredInfo: typeof raw.discoveredInfo === "string" ? raw.discoveredInfo : "",
      // An in-process request rewriter (billion-context) rewrites assistant
      // messages on the way out; this header asks it to relay verbatim.
      // A command that prints the bearer to send, for a minted session
      // credential or a rotating key. Empty means "use the stored key".
      credentialCommand: typeof raw.credentialCommand === "string" ? raw.credentialCommand : "",
      // On by default: this is what keeps a completion on the Vibe allowance the
      // plan pays for instead of the API allowance.
      vibeAttribution: raw.vibeAttribution !== false,
      // "apiKey" (default) or "oidc": a browser sign-in with a Mistral account.
      authMode: raw.authMode === "oidc" ? "oidc" : "apiKey",
      oidcIssuer: typeof raw.oidcIssuer === "string" ? raw.oidcIssuer : "",
      oidcClientId: typeof raw.oidcClientId === "string" ? raw.oidcClientId : "",
      oidcAudience: typeof raw.oidcAudience === "string" ? raw.oidcAudience : "",
      oidcScope: typeof raw.oidcScope === "string" ? raw.oidcScope : "",
      oidcPort: typeof raw.oidcPort === "number" ? raw.oidcPort : undefined,
      oidcOrganizationId: typeof raw.oidcOrganizationId === "string" ? raw.oidcOrganizationId : "",
      oidcWorkspaceId: typeof raw.oidcWorkspaceId === "string" ? raw.oidcWorkspaceId : "",
      // Which User-Agent a Mistral-bound request names: one of the official
      // client's strings ("vibe", "vibe@3.1.5", ...), "default" for this
      // harness's own, or a literal. Unset means the newest Vibe release.
      userAgent:
        typeof raw.userAgent === "string" && raw.userAgent.trim().length > 0
          ? raw.userAgent.trim()
          : raw.vibeUserAgent === false
            ? "default"
            : "vibe",
      vibeUserAgent: raw.vibeUserAgent !== false,
      // Where the allowance pill shows. An unknown value keeps the default
      // rather than hiding the meter on a hand-edited document.
      pillVisibility: PILL_VISIBILITY.includes(raw.pillVisibility) ? raw.pillVisibility : "always",
      // On by default: pins every request of one Session to one backend instance
      // so its prefix cache is there when the next request arrives.
      sendAffinity: raw.sendAffinity !== false,
      // Opt-in: retire images the model has already answered on, so they stop
      // occupying the cached prefix. Off by default because it rewrites history.
      offloadSeenImages: raw.offloadSeenImages === true,
      imageKeepBatches:
        typeof raw.imageKeepBatches === "number" && Number.isSafeInteger(raw.imageKeepBatches) && raw.imageKeepBatches >= 0
          ? raw.imageKeepBatches
          : DEFAULT_IMAGE_KEEP_BATCHES,
      imageMaxEdge:
        typeof raw.imageMaxEdge === "number" && Number.isFinite(raw.imageMaxEdge) ? raw.imageMaxEdge : undefined,
      imageMaxBytesKb:
        typeof raw.imageMaxBytesKb === "number" && Number.isFinite(raw.imageMaxBytesKb)
          ? raw.imageMaxBytesKb
          : undefined,
      bypassRewrite: raw.bypassRewrite !== false,
      maxRequestBytes:
        typeof raw.maxRequestBytes === "number" && Number.isSafeInteger(raw.maxRequestBytes) && raw.maxRequestBytes > 0
          ? raw.maxRequestBytes
          : 2500000,
    };
  }

  models() {
    const settings = this.settings();
    const disabled = new Set(settings.disabledModels);
    return MODEL_CATALOGUE.filter((entry) => !disabled.has(entry.id));
  }

  /**
   * The credential for account-level reads (billing, model listing).
   *
   * Mistral issues Studio/API keys and Vibe Code keys separately; a user may
   * hold only one. Preferring the Studio key, then falling back to the route
   * key, keeps a single-key setup working while allowing the split.
   */
  async studioKey() {
    const settings = this.settings();
    if (settings.studioApiKey !== undefined) return normaliseKey(settings.studioApiKey, "studioApiKey");
    const stored = await lookupSecret(this.ctx, STUDIO_KEY_ENV);
    if (stored !== undefined) return normaliseKey(stored, STUDIO_KEY_ENV);
    return this.apiKey();
  }

  /**
   * The credential the Studio route authenticates with.
   *
   * Unlike `studioKey()` this never falls back to the Vibe Code key: a request
   * on the Studio route that silently used the other key would spend the wrong
   * allowance, which is the one thing the second route exists to avoid.
   */
  async studioRouteKey() {
    const settings = this.settings();
    if (settings.studioApiKey !== undefined) return normaliseKey(settings.studioApiKey, "studioApiKey");
    const stored = await lookupSecret(this.ctx, STUDIO_KEY_ENV);
    if (stored !== undefined) return normaliseKey(stored, STUDIO_KEY_ENV);
    throw mistralFailure(
      `Mistral Vibe: the "${STUDIO_PROVIDER}" route needs a Studio API key. Store one under Settings → Mistral Vibe → Studio API key.`,
      "MISSING_CREDENTIAL",
    );
  }

  /** True when a Studio key is stored, so the second route can be advertised. */
  async studioConfigured() {
    const settings = this.settings();
    if (settings.studioApiKey !== undefined) return true;
    try {
      return (await lookupSecret(this.ctx, STUDIO_KEY_ENV)) !== undefined;
    } catch {
      return false;
    }
  }

  /** The credential a request on this provider route authenticates with. */
  keyFor(provider) {
    return provider === STUDIO_PROVIDER ? this.studioRouteKey() : this.apiKey();
  }

  async apiKey() {
    const settings = this.settings();
    // A command wins: it is how a Vibe session credential, or a rotating key,
    // reaches the wire without ever being stored in the profile.
    const minted = credentialFromCommand(settings.credentialCommand);
    if (minted !== undefined) return minted;
    if (settings.apiKey !== undefined) return normaliseKey(settings.apiKey, "apiKey");
    const refs = [settings.apiKeyEnv, DEFAULT_API_KEY_ENV, "MISTRAL_VIBE_API_KEY"].filter(
      (ref, index, all) => typeof ref === "string" && ref.length > 0 && all.indexOf(ref) === index,
    );
    for (const ref of refs) {
      const found = await lookupSecret(this.ctx, ref);
      if (found !== undefined) return normaliseKey(found, ref);
    }
    throw mistralFailure(
      `Mistral Vibe: no credential for provider route "${PROVIDER}". Store the Mistral API key as "${settings.apiKeyEnv}", or export it in the environment the host runs in.`,
      "MISSING_CREDENTIAL",
    );
  }

  providerInfo(provider) {
    const name = this.settings().displayName;
    return { id: provider, name: provider === STUDIO_PROVIDER ? `${name} (Studio)` : name };
  }

  /**
   * What one request authenticates with, decided once per attempt.
   *
   * `token` becomes the bearer, `headers` rides beside it, and `bucket` names the
   * credential so rate-limit readings never leak between the key and an account
   * session. Account sign-in only covers the Vibe route: the Studio key is a
   * separate credential by design.
   */
  async authFor(provider) {
    const settings = this.settings();
    if (settings.authMode === "oidc" && provider !== STUDIO_PROVIDER) {
      const session = await oidcSession(this.ctx, settings);
      // A tenant chosen after sign-in wins over the one discovered then: an
      // account with several workspaces needs to be able to move between them.
      const workspaces = Array.isArray(session.workspaces) ? session.workspaces : [];
      const wanted = typeof settings.oidcWorkspaceId === "string" ? settings.oidcWorkspaceId.trim() : "";
      const chosen = wanted.length > 0 ? workspaces.find((row) => row.id === wanted) : undefined;
      const organization =
        typeof settings.oidcOrganizationId === "string" && settings.oidcOrganizationId.trim().length > 0
          ? settings.oidcOrganizationId.trim()
          : chosen?.organizationId ?? session.organizationId;
      return {
        token: session.idToken,
        headers: oidcTenantHeaders({ organizationId: organization, workspaceId: chosen?.id ?? session.workspaceId }),
        // The ID token rotates; the identity behind it does not, so the readings
        // stay with the account instead of being stranded on a dead token.
        bucket: `oidc:${session.subject ?? ""}`,
        oidc: true,
      };
    }
    const key = await this.keyFor(provider);
    return { token: key, headers: {}, bucket: credentialBucket(key), oidc: false };
  }

  /** Whether a sign-in with a Mistral account is what this route uses now. */
  authStatus() {
    const settings = this.settings();
    const config = oidcConfigOf(settings);
    return {
      mode: settings.authMode,
      issuer: config.issuer,
      clientId: config.clientId,
      audience: config.audience,
      redirectUri: oidcRedirect(config),
      pending: signInPending(),
    };
  }

  /**
   * No provider-specific retry policy: the harness retry plugin applies the
   * shared policy, and Mistral's own 429 carries no retry hint we trust.
   */
  providerRetryPolicy(_provider) {
    return undefined;
  }

  /** Text-only route: no image request pricing is ever produced. */
  imageRequestPricing(_provider, _model) {
    return undefined;
  }

  /**
   * The dimensions and byte budget this route asks the harness to downscale to.
   *
   * Never larger than the source: a 300px screenshot must not be upscaled to the
   * 1024px edge, which would grow the payload without adding detail.
   */
  imageRequestTarget(_provider, _model, image) {
    const target = imageRequestTargetFor(this.settings());
    const width = Number(image?.width);
    const height = Number(image?.height);
    const bytes = Number(image?.bytes);
    const maxImageBytes = Number.isFinite(bytes) && bytes > 0 ? Math.min(bytes, target.maxImageBytes) : target.maxImageBytes;
    const imageTargetBytes = Number.isFinite(bytes) && bytes > 0 ? Math.min(bytes, target.imageTargetBytes) : target.imageTargetBytes;
    return {
      width: Number.isFinite(width) && width > 0 ? Math.min(width, target.width) : target.width,
      height: Number.isFinite(height) && height > 0 ? Math.min(height, target.height) : target.height,
      maxImageBytes,
      imageTargetBytes,
    };
  }

  listModels(provider) {
    if (provider === STUDIO_PROVIDER) {
      // The picker drops a provider group whose list is empty, so the Studio
      // route only appears once its own key is stored. Falling back to the Vibe
      // key here would advertise a route that spends the wrong allowance.
      return this.studioConfigured().then((configured) => (configured ? this.modelsFor(provider) : []));
    }
    return Promise.resolve(this.modelsFor(provider));
  }

  /** The model rows this route advertises, keyed by the provider it answers for. */
  modelsFor(provider) {
    const settings = this.settings();
    const disabled = new Set(settings.disabledModels);
    // Advertise the curated catalogue even before a credential exists. The
    // Host builds the picker with `buildModelCatalog`, which drops every
    // provider group whose `models` array is empty -- so hiding the catalogue
    // until a key is stored removes the route from the picker entirely and
    // leaves the user with nowhere to enter the key. A request without one
    // fails with MISSING_CREDENTIAL at send time instead.
    const stored = storedModels(settings);
    if (stored !== undefined) {
      return stored
        .filter((row) => row.chat !== false && isChatModelId(row.id) && !disabled.has(row.id))
        .map((row) => ({
            provider,
            id: row.id,
            name: typeof row.name === "string" && row.name.length > 0 ? row.name : row.id,
            // A catalogue id answers from the catalogue (plus the provider's own
            // vision read), so a list saved before a correction cannot keep the
            // picker on the old modality. A discovered row keeps what its own
            // read recorded.
            inputModalities:
              catalogueIdOf(row.id) === undefined
                ? Array.isArray(row.inputModalities) && row.inputModalities.length > 0
                  ? row.inputModalities
                  : ["text"]
                : modalitiesFor(catalogueEntry(row.id), this.ctx),
        }));
    }
    return MODEL_CATALOGUE.filter((entry) => !disabled.has(entry.id)).map((entry) => ({
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: modalitiesFor(entry, this.ctx),
    }));
  }

  resolveModel(provider, model) {
    // The stored list carries what the last discovery read saw: the provider's
    // own vision answer for a catalogue id, and the metadata of a model this
    // bundle does not ship. Adopting it here is what lets a restart resolve the
    // same model instead of falling back to the build-time snapshot.
    storedModels(this.settings());
    const entry = catalogueEntry(model);
    const info = {
      provider,
      // The registry requires the exact id it asked for; a retired alias keeps
      // its own id and borrows the dated entry's metadata.
      id: model,
      name: entry.name,
      inputModalities: modalitiesFor(entry, this.ctx),
      context: { contextWindow: modelContextWindow(entry) },
      defaultMaxTokens: modelMaxTokens(entry),
    };
    const reasoning = reasoningMetadata(entry);
    if (reasoning !== undefined) info.reasoning = reasoning;
    return Promise.resolve(info);
  }

  prepareCall(provider, model) {
    // Same reason as resolveModel: a stored row outlives the process.
    storedModels(this.settings());
    const entry = catalogueEntry(model);
    const info = {
      provider,
      // Same rule as resolveModel: the registry checks id === requested model.
      id: model,
      name: entry.name,
      inputModalities: modalitiesFor(entry, this.ctx),
      context: { contextWindow: modelContextWindow(entry) },
      defaultMaxTokens: modelMaxTokens(entry),
    };
    const reasoning = reasoningMetadata(entry);
    if (reasoning !== undefined) info.reasoning = reasoning;
    return Promise.resolve({
      model: info,
      stream: (options) => this.stream(options, provider),
    });
  }

  async *stream(options, provider = PROVIDER) {
    const settings = this.settings();
    // Stamped before the request, so a refusal this turn records the expectation
    // that produced it and a later settings change discards that observation.
    CURRENT_EXPECTATION = expectedAllowance(settings);
    const entry = catalogueEntry(options.model);

    if (options.stop !== undefined) {
      throw mistralFailure("Mistral Vibe does not support GenerateOptions.stop", "UNSUPPORTED_OPTION");
    }

    // How this request authenticates: the stored key, or a signed-in account.
    // One decision for the whole attempt, so the failover below cannot silently
    // swap credential class mid-turn.
    const auth = await this.authFor(provider);
    const bucket = auth.bucket;
    preflight(bucket);

    const timeout = AbortSignal.timeout(600000);
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);

    // Images the harness already offloaded become placeholders, and an
    // over-budget history is reported to the offload executor instead of being
    // rewritten here: one durable `image/offload` selection per batch keeps the
    // prompt prefix byte-identical between batches, which is what Mistral's
    // prefix cache needs.
    const projectedMessages = projectOffloadedMessages(options.messages ?? []);
    const budgetMissing = requiredImageOffload(
      projectedMessages,
      IMAGE_REQUEST_BUDGET,
      (block) => Number(block?.attachment?.bytes ?? 0),
    );
    // Cache-aware offload: an image the model has already answered on is dead
    // weight in every later request, and offloading it now puts the transcript
    // change at the recent tail instead of deep inside the cached prefix.
    const seenMissing =
      settings.offloadSeenImages === true
        ? seenImageOffloadCount(projectedMessages, provider, options.model, settings.imageKeepBatches)
        : 0;
    const missingImages = Math.max(budgetMissing, seenMissing);
    if (missingImages > 0) {
      throw mistralFailure(
        seenMissing > budgetMissing
          ? `Mistral Vibe: ${missingImages} already-seen image(s) must be offloaded before replay, so the request prefix stays cacheable.`
          : `Mistral Vibe: ${missingImages} older image(s) must be offloaded before this request fits the ${IMAGE_REQUEST_BUDGET.maxImages}-image limit.`,
        "IMAGE_OFFLOAD_REQUIRED",
        { offloadImages: missingImages },
      );
    }

    const imageTarget = imageRequestTargetFor(settings);
    const body = {
      model: options.model,
      stream: true,
      messages: sanitizeMessages(
        await toMistralMessages(
          { ...options, messages: projectedMessages },
          attachmentsOf(this.ctx),
          signal,
          Array.isArray(entry.levels) && entry.levels.length > 0,
          imageTarget,
        ),
      ),
    };
    if (typeof options.temperature === "number") body.temperature = options.temperature;
    if (typeof options.maxTokens === "number" && Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0) {
      body.max_tokens = Math.min(options.maxTokens, entry.maxTokens);
    }
    const tools = toMistralTools(options.tools);
    if (tools.length > 0) {
      body.tools = tools;
      body.tool_choice = "auto";
      // Mistral declares this flag; Vibe sends it with every tool set.
      body.parallel_tool_calls = true;
    }
    const level = options.reasoningEffort;
    if (typeof level === "string" && entry.wire !== undefined) {
      const wire = entry.wire[level];
      if (typeof wire === "string" && wire.length > 0) body.reasoning_effort = wire;
    }

    // Which allowance this completion draws on is decided by this body field,
    // not by the credential or any header: see VIBE_CALL_SOURCE.
    const attribution = vibeAttributionMetadata(settings);
    if (attribution !== undefined) body.metadata = attribution;

    const url = `${settings.baseURL.replace(/\/+$/, "")}/chat/completions`;
    const headersFor = (token, extra) => ({
      "user-agent": vibeUserAgentFor(settings, settings.baseURL),
      accept: "text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      // bili (billion-context) injects reasoning_content into any assistant
      // turn with tool calls when the model id matches /deepseek/i, and Mistral
      // rejects that field outright (422 extra_forbidden). This asks bili to
      // relay this route byte-for-byte; Mistral itself ignores the header.
      ...(settings.bypassRewrite !== false ? { "x-bili-passthrough": "1" } : {}),
      // Same instance for every request of one Session, so its prefix cache is
      // there when the next request arrives.
      ...affinityHeader(settings, options.sessionId),
      // An account sign-in needs the organization the ID token belongs to.
      ...(extra ?? {}),
    });

    // Trim before serialising: the gateway refuses a body near 5 MB with a 503,
    // and the harness sizes a prompt by tokens, not by bytes.
    const budget = settings.maxRequestBytes;
    if (typeof budget === "number" && budget > 0) {
      const trimmed = trimToByteBudget(body.messages, budget);
      if (trimmed.dropped > 0) {
        body.messages = trimmed.messages;
        try {
          this.ctx?.logger?.("dsh-mistral-vibe")?.warn?.("trimmed the request to fit the gateway", {
            model: options.model,
            dropped: trimmed.dropped,
            kept: body.messages.length,
            budget,
          });
        } catch {
          // A logger that is not there must not fail the turn.
        }
      }
    }

    // A result whose call is gone is a 422, and a trimmed or compacted Session is
    // exactly how one appears. Repair before the digest, so the logged shape is
    // the shape that was sent.
    const repaired = repairToolSequence(body.messages);
    if (repaired !== body.messages) {
      try {
        this.ctx?.logger?.("dsh-mistral-vibe")?.warn?.("dropped tool messages Mistral would reject", {
          model: options.model,
          before: body.messages.length,
          after: repaired.length,
        });
      } catch {
        // A logger that is not there must not fail the turn.
      }
      body.messages = repaired;
    }

    const payload = stripWireFields(JSON.stringify(body));

    /**
     * Send this body with one credential and hand back a live response.
     *
     * A refusal arrives before a single chunk, which is what makes retrying on the
     * other credential safe: nothing has been streamed that would have to be taken
     * back.
     */
    const openWith = async (credential) => {
      let response;
      try {
        response = await fetchWithRetry(
          url,
          {
            method: "POST",
            headers: headersFor(credential.token, credential.headers),
            body: payload,
          },
          {
            signal,
            log: (level, message, detail) => {
              const logger = this.ctx?.logger?.("dsh-mistral-vibe");
              const write = logger?.[level];
              if (typeof write === "function") write.call(logger, message, detail);
            },
          },
        );
      } catch (error) {
        if (signal.aborted) {
          throw mistralFailure("Mistral Vibe: the request was aborted", "ABORTED");
        }
        const code = transportCode(error);
        const message = error instanceof Error ? error.message : String(error);
        throw mistralFailure(
          `Mistral Vibe could not reach ${url} after ${TRANSPORT_ATTEMPTS} attempts: ${message}${code.length > 0 ? ` (${code})` : ""}`,
          "TRANSPORT",
          { code },
        );
      }

      captureLimits(response.headers, "chat", credential.bucket);

      if (!response.ok) {
        let text = "";
        try {
          text = await response.text();
        } catch {
          text = "";
        }
        if (options.signal?.aborted) {
          throw mistralFailure("Mistral Vibe: the request was aborted", "ABORTED");
        }
        if (response.status === 422) {
          // A rejecting body is only fixable when the failure names what was
          // actually sent. Log the shape, not the text: keys per message, which
          // indexes carry an undeclared field, and a digest of the payload.
          try {
            const sent = JSON.parse(payload);
            const messages = Array.isArray(sent?.messages) ? sent.messages : [];
            const offenders = messages
              .map((message, index) => (message?.reasoning_content === undefined ? -1 : index))
              .filter((index) => index >= 0);
            this.ctx?.logger?.("dsh-mistral-vibe")?.warn?.("rejected request", {
              model: sent?.model,
              messages: messages.length,
              offenders,
              index8: messages[8] === undefined ? null : Object.keys(messages[8]),
              said: typeof text === "string" ? text.slice(0, 300) : "",
              bytes: payload.length,
              digest: payloadDigest(payload),
              fetchKind: FETCH_KIND,
            });
          } catch {
            // Diagnostics must never be the reason a turn dies.
          }
        }
        throw classifyStatus(response.status, text);
      }
      if (response.body === null) {
        throw mistralFailure("Mistral Vibe received an empty response body", "TRANSPORT");
      }
      return response;
    };

    let response;
    try {
      response = await openWith(auth);
    } catch (error) {
      // The credential is the only client-side lever on which allowance a call
      // debits, so a spent Vibe budget retries once on the Studio key instead of
      // failing the turn. Studio keys draw on the API allowance.
      const spent = error?.failure?.type === "billing_vibe_budget_exhausted";
      if (!spent || provider !== PROVIDER) throw error;
      let studioToken;
      try {
        studioToken = await this.studioKey();
      } catch {
        throw error;
      }
      try {
        this.ctx?.logger?.("dsh-mistral-vibe")?.info?.(
          "the Vibe allowance is spent; retrying this turn on the Studio route",
          { model: options.model },
        );
      } catch {
        // A missing logger must not fail the turn.
      }
      response = await openWith({
        token: studioToken,
        headers: {},
        bucket: credentialBucket(studioToken),
      });
      // This turn was served by the API allowance, so that is the bucket the pill
      // should be pointing at from now on.
      rememberAllowance("api");
    }

    let blockIndex = 0;
    let open = null;
    const toolCalls = new Map();
    // A provider may omit `index`, or reuse one for a second call in the same
    // delta. Merging two calls would concatenate their names and arguments, so
    // every distinct call gets its own slot.
    const takenSlots = new Set();
    const nextFreeSlot = () => {
      let slot = 0;
      while (takenSlots.has(slot)) slot += 1;
      takenSlots.add(slot);
      return slot;
    };
    // Ids must be unique for the whole turn: two calls in one message sharing an
    // id make the session log refuse to load.
    const usedCallIds = new Set();
    const streamCallId = (original, slot) => {
      // The serial is bumped for every call and never reused, so an id cannot
      // repeat across turns even when the provider numbers its calls per response.
      this.callSerial += 1;
      const serial = this.callSerial;
      let attempt = slot;
      let candidate = shortToolId(original, attempt, serial);
      while (usedCallIds.has(candidate)) {
        attempt += 1;
        candidate = shortToolId(original, attempt, serial);
      }
      usedCallIds.add(candidate);
      return candidate;
    };
    let sawBlock = false;
    let usage;
    let finishReason;

    /**
     * Close the block that is still open.
     *
     * Inside `consumeEvent` the protocol is `{kind, chunk}`; the outer generator
     * unwraps it before yielding. The end-of-stream drain must unwrap too —
     * yielding the wrapper leaked it into AssistantStreamAccumulator, which
     * reports "unreachable variant in AssistantStreamAccumulator.push".
     */
    const closeOpen = function* closeOpenBlock() {
      if (open === null) return;
      const closing = open;
      open = null;
      if (closing.kind === "text") {
        yield {
          kind: "block",
          chunk: { type: "block-end", index: closing.index, block: { type: "text", text: closing.buffer } },
        };
        return;
      }
      yield {
        kind: "block",
        chunk: {
          type: "block-end",
          index: closing.index,
          block: { type: "reasoning", text: closing.buffer },
        },
      };
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";

    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += decoder.decode(chunk.value, { stream: true });

        let boundary = pending.search(/\r?\n\r?\n/);
        while (boundary >= 0) {
          const rawEvent = pending.slice(0, boundary);
          const separator = pending.slice(boundary).match(/^\r?\n\r?\n/);
          pending = pending.slice(boundary + (separator === null ? 2 : separator[0].length));

          const dataLines = [];
          for (const line of rawEvent.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            dataLines.push(line.slice(5).trimStart());
          }
          if (dataLines.length > 0) {
            for (const parsed of consumeEvent(dataLines.join("\n"))) {
              if (parsed.kind === "error") throw parsed.error;
              if (parsed.kind === "block") {
                sawBlock = true;
                yield parsed.chunk;
              }
              if (parsed.kind === "usage") usage = parsed.usage;
              if (parsed.kind === "finish") finishReason = parsed.finishReason;
            }
          }

          boundary = pending.search(/\r?\n\r?\n/);
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // The stream is already settled; nothing to release.
      }
    }

    // Drain the last open block, unwrapping the internal `{kind, chunk}` form:
    // this generator is what the harness consumes, and it only accepts stream
    // chunks.
    for (const part of closeOpen()) {
      if (part.kind === "block") yield part.chunk;
    }

    for (const call of toolCalls.values()) {
      sawBlock = true;
      yield {
        type: "block-end",
        index: call.index,
        block: {
          type: "tool-call",
          id: call.id,
          name: call.name.length > 0 ? call.name : "tool",
          arguments: call.arguments.length > 0 ? call.arguments : "{}",
        },
      };
    }

    if (!sawBlock && (finishReason === undefined || finishReason === "stop")) {
      throw mistralFailure("Mistral Vibe returned an empty assistant message", "EMPTY_RESPONSE");
    }

    if (usage !== undefined) yield { type: "usage", usage };

    const kind =
      toolCalls.size > 0
        ? "tool-calls"
        : finishReason === "length"
          ? "max-tokens"
          : "stop";
    yield { type: "finish", reason: { kind } };

    /**
     * Decode one SSE payload into stream chunks. Kept as a closure so the
     * block/tool-call cursors stay local to this response.
     */
    function* consumeEvent(payload) {
      if (payload.length === 0 || payload === "[DONE]") return;
      let event;
      try {
        event = JSON.parse(payload);
      } catch {
        return;
      }
      if (event === null || typeof event !== "object") return;

      if (event.error !== undefined && event.error !== null) {
        const message =
          typeof event.error === "string"
            ? event.error
            : typeof event.error.message === "string"
              ? event.error.message
              : JSON.stringify(event.error);
        yield { kind: "error", error: mistralFailure(`Mistral reported an error: ${message}`, "SERVER") };
        return;
      }

      if (event.usage !== undefined && event.usage !== null) {
        const promptTokens = Number(event.usage.prompt_tokens ?? 0);
        const completionTokens = Number(event.usage.completion_tokens ?? 0);
        const cached = Number(
          event.usage.prompt_tokens_details?.cached_tokens ??
            event.usage.promptTokensDetails?.cachedTokens ??
            0,
        );
        const total = Number(event.usage.total_tokens ?? promptTokens + completionTokens);
        const usage = {
          inputTokens: Math.max(0, promptTokens - (Number.isFinite(cached) ? cached : 0)),
          outputTokens: completionTokens,
          totalTokens: Number.isFinite(total) && total > 0 ? total : promptTokens + completionTokens,
          ...Number.isFinite(cached) && cached > 0 ? { cacheReadTokens: cached } : {},
        };
        yield { kind: "usage", usage };
      }

      const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
      if (choice === undefined || choice === null) return;

      const delta = choice.delta ?? {};

      for (const part of deltaParts(delta.content)) {
        if (part.kind === "text" && part.text.length > 0) {
          if (open !== null && open.kind !== "text") {
            yield* closeOpen();
          }
          if (open === null) {
            open = { kind: "text", index: blockIndex, buffer: "" };
            blockIndex += 1;
            yield { kind: "block", chunk: { type: "block-start", index: open.index, blockType: "text" } };
          }
          open.buffer += part.text;
          yield { kind: "block", chunk: { type: "text-delta", index: open.index, text: part.text } };
          continue;
        }
        if (part.kind === "thinking" && part.text.length > 0) {
          if (open !== null && open.kind !== "reasoning") {
            yield* closeOpen();
          }
          if (open === null) {
            open = { kind: "reasoning", index: blockIndex, buffer: "" };
            blockIndex += 1;
            yield { kind: "block", chunk: { type: "block-start", index: open.index, blockType: "reasoning" } };
          }
          open.buffer += part.text;
          yield { kind: "block", chunk: { type: "reasoning-delta", index: open.index, text: part.text } };
        }
      }

      for (const raw of delta.tool_calls ?? []) {
        if (raw === null || typeof raw !== "object") continue;
        if (open !== null) {
          yield* closeOpen();
        }
        const declared = Number.isInteger(raw.index) ? raw.index : undefined;
        const incomingId = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : undefined;
        const slot =
          declared === undefined
            ? nextFreeSlot()
            : toolCalls.has(declared) &&
                incomingId !== undefined &&
                toolCalls.get(declared).originalId !== undefined &&
                toolCalls.get(declared).originalId !== incomingId
              ? nextFreeSlot()
              : declared;
        takenSlots.add(slot);
        let call = toolCalls.get(slot);
        if (call === undefined) {
          call = {
            id: streamCallId(incomingId ?? `tool-${slot}`, slot),
            originalId: incomingId,
            name: "",
            arguments: "",
            index: blockIndex,
          };
          blockIndex += 1;
          toolCalls.set(slot, call);
          yield {
            kind: "block",
            chunk: {
              type: "block-start",
              index: call.index,
              blockType: "tool-call",
            },
          };
        } else if (call.originalId === undefined && incomingId !== undefined) {
          call.originalId = incomingId;
        }
        const fn = raw.function ?? {};
        const namePart = typeof fn.name === "string" ? fn.name : "";
        let argsPart = "";
        if (typeof fn.arguments === "string") argsPart = fn.arguments;
        else if (fn.arguments !== undefined && fn.arguments !== null) {
          try {
            argsPart = JSON.stringify(fn.arguments);
          } catch {
            argsPart = "";
          }
        }
        if (namePart.length > 0) call.name += namePart;
        if (argsPart.length > 0) call.arguments += argsPart;
        if (namePart.length > 0 || argsPart.length > 0) {
          yield {
            kind: "block",
            chunk: {
              type: "tool-call-delta",
              index: call.index,
              id: call.id,
              ...namePart.length > 0 ? { name: namePart } : {},
              argumentsDelta: argsPart,
            },
          };
        }
      }

      if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
        yield { kind: "finish", finishReason: choice.finish_reason };
      }
    }
  }
}

/** Split a `delta.content` payload into normalised parts. */
function deltaParts(content) {
  if (typeof content === "string") return content.length > 0 ? [{ kind: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item.length > 0) parts.push({ kind: "text", text: item });
      continue;
    }
    if (item === null || typeof item !== "object") continue;
    if (item.type === "thinking") {
      const thinking = Array.isArray(item.thinking) ? item.thinking : [];
      let text = "";
      for (const piece of thinking) {
        if (piece !== null && typeof piece === "object" && typeof piece.text === "string") text += piece.text;
      }
      if (text.length > 0) parts.push({ kind: "thinking", text });
      continue;
    }
    if (typeof item.text === "string" && item.text.length > 0) {
      parts.push({ kind: "text", text: item.text });
    }
  }
  return parts;
}

/**
 * Row config, projected into the Settings surface by the `settings` service.
 *
 * The field names double as the Models-page contract: the page reads
 * `apiKeyEnv` off this schema to label the credential slot for the route.
 */
export const Config = Schema.object({
  displayName: Schema.string()
    .default(DISPLAY_NAME)
    .description("Name shown for this provider route in the model picker.")
    .volatile(),
  apiKeyEnv: Schema.string()
    .default(DEFAULT_API_KEY_ENV)
    .description("Credential reference that holds the Mistral API key.")
    .volatile(),
  apiKey: Schema.string()
    .role("secret")
    .description("Vibe Code API key: the credential this route sends to /chat/completions.")
    .volatile(),
  studioApiKey: Schema.string()
    .role("secret")
    .description("Studio / API key for account reads (billing, model listing). Falls back to the Vibe Code key.")
    .volatile(),
  baseURL: Schema.string()
    .default(DEFAULT_BASE_URL)
    .description("Mistral API base URL, without the trailing slash.")
    .volatile(),
  disabledModels: Schema.array(Schema.string())
    .default([])
    .description("Model ids to hide from the picker.")
    .volatile(),
  credentialCommand: Schema.string()
    .default("")
    .description(
      "Shell command whose first output line is the bearer this route sends, checked once a minute. Use it for a Vibe session token or a rotating key; empty means use the key above.",
    )
    .volatile(),
  vibeAttribution: Schema.boolean()
    .default(true)
    .description(
      "Send metadata.call_source = \"vibe_code\" on every completion, the field the official Vibe CLI sends. Mistral decides from this one body member whether a completion draws on the Vibe Code allowance or the Studio/API allowance; without it a request through this route spends the API allowance even on a Vibe plan. Only sent to Mistral's own hosts.",
    )
    .volatile(),
  authMode: Schema.union(["apiKey", "oidc"])
    .default("apiKey")
    .description(
      "How this route authenticates. \"apiKey\" uses the key above; \"oidc\" uses a browser sign-in with a Mistral account, sending the account's ID token as the bearer plus the organization headers the API requires, the same way the official Vibe CLI does.",
    )
    .volatile(),
  oidcIssuer: Schema.string()
    .default("")
    .description("OIDC issuer for account sign-in. Empty means Mistral's own (https://auth.mistral.ai).")
    .volatile(),
  oidcClientId: Schema.string()
    .default("")
    .description(
      "Public client id used for sign-in. Empty means the registration the Vibe CLI ships. There is no client secret: proof is PKCE on a loopback redirect.",
    )
    .volatile(),
  oidcAudience: Schema.string()
    .default("")
    .description("Audience the authorization request asks for. Empty means https://api.mistral.ai, which is where the workspace lookup also goes.")
    .volatile(),
  oidcScope: Schema.string()
    .default("")
    .description("Scopes for account sign-in. Empty means Vibe's own: openid offline_access email profile.")
    .volatile(),
  oidcPort: Schema.number()
    .default(8766)
    .description(
      "Loopback port the browser is sent back to. It must match the registration, so change it only for a different issuer.",
    )
    .volatile(),
  oidcOrganizationId: Schema.string()
    .default("")
    .description(
      "Organization id sent as x-external-organization-id. Empty means discover it from the signed-in account; set it when that lookup is refused.",
    )
    .volatile(),
  oidcWorkspaceId: Schema.string()
    .default("")
    .description("Workspace id sent as x-external-workspace-id. Optional: the API only requires the organization.")
    .volatile(),
  userAgent: Schema.string()
    .default("vibe")
    .description(
      "User-Agent a Mistral-bound request names: \"vibe\" (the official client, newest known release), \"vibe@3.2.0\" and \"vibe-plain@...\" / \"vibe-cli@...\" for a pinned one, \"default\" for the harness attribution, or any product token. Other base URLs always keep the harness User-Agent.",
    )
    .volatile(),
  vibeUserAgent: Schema.boolean()
    .default(true)
    .description("Deprecated by userAgent; a false value still means \"default\".")
    .volatile(),
  maxRequestBytes: Schema.number()
    .default(2500000)
    .description(
      "Largest request body this route will send. Older turns are dropped to fit, because Mistral's gateway answers 503 for a body around 5 MB.",
    )
    .volatile(),
  pillVisibility: Schema.union(["always", "selected", "off"])
    .default("always")
    .description(
      "Where the monthly allowance pill appears in the composer: always, only while a model of this route is the Session's selection, or off.",
    )
    .volatile(),
  sendAffinity: Schema.boolean()
    .default(true)
    .description(
      "Send x-affinity: <session id> so every request of one Session lands on the same backend instance. Mistral's prompt cache lives on that instance, so a request routed elsewhere misses even when the prefix is byte-identical. Only sent to Mistral's own hosts.",
    )
    .volatile(),
  imageMaxEdge: Schema.number()
    .default(1024)
    .description(
      "Longest edge, in pixels, an image is downscaled to before sending. Mistral's cache only serves a request whose prefix repeats byte-for-byte, and a multi-megabyte image payload makes every image-bearing step miss it. Never upscales a smaller image.",
    )
    .volatile(),
  imageMaxBytesKb: Schema.number()
    .default(768)
    .description("Byte budget for one request image, in kilobytes. The attachment service stops shrinking once the image fits.")
    .volatile(),
  offloadSeenImages: Schema.boolean()
    .default(false)
    .description(
      "Retire images the model has already answered on, keeping only the newest batches as pixels. Off by default because it rewrites history; turn it on when a long visual Session spends its whole prompt on stale screenshots.",
    )
    .volatile(),
  imageKeepBatches: Schema.number()
    .default(3)
    .description(
      "How many of the most recent image batches keep their pixels when offloadSeenImages is on. A visual workflow compares one render against the previous one, so the last few batches must stay visible; older ones are offloaded.",
    )
    .volatile(),
  bypassRewrite: Schema.boolean()
    .default(true)
    .description(
      "Send x-bili-passthrough: 1 so an in-process request rewriter relays the body verbatim. Mistral ignores the header; turn it off behind a gateway that rejects unknown headers.",
    )
    .volatile(),
  discoveredModels: Schema.array(Schema.string())
    .default([])
    .description(
      "Model ids a live /v1/models read reported; they are advertised ahead of the built-in catalogue.",
    )
    .volatile(),
  modelsJson: Schema.string()
    .default("")
    .description(
      "The whole model list a successful fetch stored, so the picker and this page show it without fetching again.",
    )
    .volatile(),
  discoveredInfo: Schema.string()
    .default("")
    .description(
      "JSON metadata (name, limits, modality, reasoning) for the discovered ids, so a restarted host still shows them correctly.",
    )
    .volatile(),
});

/**
 * The code actually running.
 *
 * A host keeps an applied plugin module in memory, so "the fix is on disk" and
 * "the fix is loaded" are different claims. This stamp is logged on mount and
 * returned by `GET /mistral-vibe/config`, which makes the difference visible.
 */
const BUILD = "1.8.5+7ec1cedf";

export const name = "dsh-mistral-vibe";export const inject = ["llm"];

/* -------------------------------------------------------------------------- *
 * Host-owned HTTP surface for the settings page.
 *
 * The client half is a built browser bundle: it owns no Harness schema form and
 * cannot call Host services, so the page talks to these routes over HTTP. They
 * answer any caller — the page may be served from a deployment that is not
 * loopback — and hold no credential material of their own. This is the same
 * split the MCP Servers settings page uses (its Host half registers
 * `/mcp-servers/config`, its client half `fetch`es it).
 * -------------------------------------------------------------------------- */

function sendJson(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function shortError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 200 ? `${message.slice(0, 200)}…` : message;
}

/** A connection that never opened is worth re-sending; a refusal is not. */
const TRANSPORT_ATTEMPTS = 4;
const TRANSPORT_BACKOFF_MS = [400, 1200, 3000];
/** Connecting is not generating: abort a socket that never answers. */
const CONNECT_TIMEOUT_MS = 45000;
const TRANSIENT_TRANSPORT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** The socket-level code behind a failed fetch, when the runtime recorded one. */
export function transportCode(error) {
  const cause = error?.cause;
  const code = cause?.code ?? error?.code;
  return typeof code === "string" ? code : "";
}

/**
 * Whether a failed request may be sent again.
 *
 * Node's fetch reports every transport problem as `TypeError: fetch failed`
 * with the real code on `cause`, so the cause decides. A DNS miss (ENOTFOUND)
 * and a refused credential are answers, not accidents, and are left alone.
 */
export function isTransientTransport(error, signal) {
  if (signal?.aborted) return false;
  if (error?.failure !== undefined) return false;
  const code = transportCode(error);
  if (code.length > 0) return TRANSIENT_TRANSPORT_CODES.has(code);
  return error instanceof TypeError && /fetch failed|network/i.test(error.message);
}

function waitFor(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * POST a body, retrying only a connection that never opened.
 *
 * Nothing has been streamed at this point, so a retry cannot duplicate a chunk.
 * The per-attempt abort covers the connect and header phase only: once fetch
 * resolves the timer is cleared, because a slow generation is not a stalled
 * socket.
 */
export async function fetchWithRetry(url, init, context = {}) {
  const signal = context.signal;
  const log = context.log;
  // Tests shorten the pause; production uses the graduated one.
  const backoff = Array.isArray(context.backoffMs) && context.backoffMs.length > 0
    ? context.backoffMs
    : TRANSPORT_BACKOFF_MS;
  let last;
  for (let attempt = 0; attempt < TRANSPORT_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) throw mistralFailure("Mistral Vibe: the request was aborted", "ABORTED");
    const connect = new AbortController();
    const connectTimeout = typeof context.connectTimeoutMs === "number" ? context.connectTimeoutMs : CONNECT_TIMEOUT_MS;
    const timer = setTimeout(() => connect.abort(), connectTimeout);
    timer.unref?.();
    try {
      const combined = signal === undefined ? connect.signal : AbortSignal.any([signal, connect.signal]);
      return await fetch(url, { ...init, signal: combined });
    } catch (error) {
      const timedOut = connect.signal.aborted && !(signal?.aborted ?? false);
      if (!timedOut && !isTransientTransport(error, signal)) throw error;
      last = timedOut && error instanceof Error && /abort/i.test(error.message)
        ? Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } })
        : error;
      if (attempt === TRANSPORT_ATTEMPTS - 1) break;
      const delay = backoff[Math.min(attempt, backoff.length - 1)];
      try {
        log?.("warn", "the connection to Mistral failed; retrying the same request", {
          attempt: attempt + 1,
          of: TRANSPORT_ATTEMPTS,
          delayMs: delay,
          code: transportCode(last) || shortError(last),
        });
      } catch {
        // A missing logger must not fail the request.
      }
      await waitFor(delay, signal);
    } finally {
      clearTimeout(timer);
    }
  }
  throw last;
}

/**
 * Read the settings service without touching the inject-gated property.
 *
 * `ctx.settings` is a Context property getter, and Cordis throws
 * `cannot get property "settings" without inject` from any fiber that did not
 * declare `inject: ["settings"]`. This bundle deliberately keeps
 * `inject = ["llm"]` so a missing settings service can never hold the entry in
 * `pending`; `ctx.get(name)` is the untyped lookup that needs no declaration.
 */
export function settingsServiceOf(ctx) {
  if (ctx === undefined || ctx === null) return undefined;
  if (typeof ctx.get === "function") {
    const found = ctx.get("settings");
    if (found !== undefined) return found;
  }
  // A host that only exposes the property form (or a test double). Reading it
  // can throw on an inject-less fiber, so it is always guarded.
  try {
    return ctx.settings;
  } catch {
    return undefined;
  }
}

/**
 * The DSH Connection service, when this composition provides one.
 *
 * Connection owns the Host/Origin allow-list and the browser-session check for
 * every Host API route. Reading it through `ctx.get` keeps `inject = ["llm"]`
 * intact: a headless composition has no Connection at all, and asking for the
 * property would throw on an inject-less fiber.
 */
export function connectionServiceOf(ctx) {
  if (ctx === undefined || ctx === null) return undefined;
  try {
    if (typeof ctx.get === "function") {
      const found = ctx.get("connection");
      if (found !== undefined) return found;
    }
    return ctx.connection;
  } catch {
    // A fiber that refuses the lookup has no Connection for this route.
    return undefined;
  }
}

/** Whether an address is this machine talking to itself. */
export function isLoopbackPeer(address) {
  if (typeof address !== "string") return false;
  const bare = address.startsWith("::ffff:") ? address.slice(7) : address;
  return bare === "::1" || bare === "localhost" || /^127./.test(bare);
}

/**
 * DSH's admission for one Host API request.
 *
 * A route that answers before asking Connection is a route any page can read,
 * which is why the whole surface goes through here. Connection answers with a
 * status to refuse, or undefined to admit. Without a Connection service there
 * is no session to check, so only a loopback peer is served and everything else
 * is refused rather than exposed.
 */
export function admissionVerdict(connection, request) {
  if (connection !== undefined && connection !== null && typeof connection.requestRejection === "function") {
    try {
      const rejection = connection.requestRejection(request);
      return rejection === undefined ? undefined : rejection;
    } catch {
      // Connection failing to answer is not permission to answer instead.
      return 403;
    }
  }
  return isLoopbackPeer(request?.socket?.remoteAddress) ? undefined : 403;
}

/**
 * Collapse `/v1/models` rows that are the same weights under several ids.
 *
 * Mistral lists every alias as its own row (codestral-2508, codestral-latest,
 * mistral-code-latest, mistral-code-fim-latest are one model), and every row
 * carries the full `aliases` array. Union those ids so one class yields one
 * entry; `type` cannot help here, since every row reports `type: "base"`.
 */
function aliasGroups(rows) {
  const parent = new Map();
  const find = (id) => {
    let root = id;
    let next = parent.get(root);
    while (next !== undefined && next !== root) {
      root = next;
      next = parent.get(root);
    }
    return root;
  };
  const union = (left, right) => {
    if (!parent.has(left)) parent.set(left, left);
    if (!parent.has(right)) parent.set(right, right);
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(b, a);
  };
  for (const row of rows) {
    if (typeof row?.id !== "string") continue;
    if (!parent.has(row.id)) parent.set(row.id, row.id);
    for (const alias of Array.isArray(row.aliases) ? row.aliases : []) {
      if (typeof alias === "string" && alias.length > 0) union(row.id, alias);
    }
  }
  return find;
}

/**
 * Ask the Mistral endpoint which models the credential can actually reach.
 *
 * This backs the "fetch models" action on the Models page, so it interrogates a
 * draft (an explicit key or base URL may differ from the saved row) instead of
 * reading stored state.
 */
async function curatedDiscovery(adapter) {
  const settings = adapter.settings();
  const disabled = new Set(settings.disabledModels);
  const stored = storedModels(settings);
  if (stored !== undefined) {
    const rows = stored
      .filter((row) => row.chat !== false && isChatModelId(row.id))
      .map((row) => ({
        ...row,
        // Same rule as listModels: for a catalogue id the catalogue (plus the
        // provider's own read) outranks a list saved before the correction.
        ...(catalogueIdOf(row.id) === undefined
          ? {}
          : { inputModalities: modalitiesFor(catalogueEntry(row.id), adapter.ctx) }),
        disabled: disabled.has(row.id),
      }));
    if (rows.some((row) => row.reasoning === true && row.levels === undefined)) {
      // The stored list already went through the authoritative pass; this one
      // only fills a ladder models.dev has since learned.
      await enrichFromModelsDev(rows, AbortSignal.timeout(2500), { modalities: false });
    }
    return rows;
  }
  const extras = discoveredEntries(settings).map((entry) => ({
    id: entry.id,
    name: entry.name,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    inputModalities: entry.vision === true ? ["text", "image"] : ["text"],
    reasoning: entry.reasoning === true || (Array.isArray(entry.levels) && entry.levels.length > 0),
    ...(Array.isArray(entry.levels) && entry.levels.length > 0 ? { levels: entry.levels } : {}),
    discovered: true,
    disabled: disabled.has(entry.id),
  }));
  if (extras.some((row) => row.levels === undefined)) {
    // A page read must not wait on the internet: the ladder is a nicety, and an
    // offline host simply keeps the row marked "levels unknown".
    await enrichFromModelsDev(extras, AbortSignal.timeout(2500));
  }
  const chatExtras = extras.filter((row) => row.chat !== false);
  const curated = MODEL_CATALOGUE.map((entry) => ({
    id: entry.id,
    name: entry.name,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    inputModalities: modalitiesFor(entry, adapter.ctx),
    reasoning: Array.isArray(entry.levels) && entry.levels.length > 0,
    ...(Array.isArray(entry.levels) && entry.levels.length > 0 ? { levels: entry.levels } : {}),
    discovered: false,
    disabled: disabled.has(entry.id),
  }));
  return [...chatExtras, ...curated];
}

/**
 * Ask the endpoint itself which ids it serves.
 *
 * Only a custom base URL takes this path now. A Mistral host reads models.dev
 * instead: `/v1/models` answers with ids and almost nothing else, so a model
 * Mistral shipped before models.dev caught up arrived with a bare id, no
 * modality list and no thinking ladder.
 */
async function apiDiscovery(adapter, request, signal) {
  const settings = adapter.settings();
  const baseURL =
    typeof request?.baseURL === "string" && request.baseURL.length > 0
      ? request.baseURL
      : settings.baseURL;

  let key;
  try {
    key =
      typeof request?.apiKey === "string" && request.apiKey.length > 0
        ? normaliseKey(request.apiKey, "apiKey")
        : await adapter.apiKey();
  } catch (error) {
    // No credential yet: the settings card still needs the declared catalogue,
    // otherwise the user cannot hide or unhide anything before pasting a key.
    const code = error !== null && typeof error === "object" ? error.code : undefined;
    if (code === "MISSING_CREDENTIAL") return await curatedDiscovery(adapter);
    throw error;
  }

  const response = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, {
    method: "GET",
    headers: {
      "user-agent": ATTRIBUTION_UA,
      accept: "application/json",
      ...(settings.bypassRewrite !== false ? { "x-bili-passthrough": "1" } : {}),
      authorization: `Bearer ${key}`,
    },
    ...(signal === undefined ? {} : { signal }),
  });

  if (!response.ok) {
    // classifyStatus already returns the failure; wrapping it again would put an
    // Error object into `error.code`, which normalizeLlmFailure cannot trust.
    const detail = await response.text().catch(() => "");
    throw classifyStatus(response.status, detail);
  }

  captureLimits(response.headers, "models", credentialBucket(key));

  const payload = await response.json();
  const entries = Array.isArray(payload?.data) ? payload.data : [];
  // The provider's own answer for the ids this bundle ships: it outranks the
  // build-time snapshot, and it is the only thing that can correct it without a
  // new release.
  rememberApiVision(entries);
  const disabled = new Set(settings.disabledModels);
  const seen = new Set();
  const extras = [];

  // One entry per model, not per id: `/v1/models` lists every alias as a row,
  // and a class whose canonical id the bundle already ships is already served.
  // Embedding, OCR, moderation, transcription and speech rows cannot answer a
  // chat turn, so they never reach the picker.
  const findAliasRoot = aliasGroups(entries);
  const covered = new Set();
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || entry.id.length === 0) continue;
    const members = [entry.id, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
    if (members.some((member) => isCatalogueId(member))) covered.add(findAliasRoot(entry.id));
  }

  // `completion_chat` is the authority when the endpoint declares it; a host
  // that omits capabilities altogether (any OpenAI-compatible server) falls back
  // to the id families that cannot chat.
  const canChat = (entry) => {
    const flag = entry?.capabilities?.completion_chat;
    // An explicit `false` is final. An absent flag is not a "no": Mistral has
    // added rows that omit the field, and dropping them hid brand-new models.
    // Such a row falls back to the id heuristic here and to models.dev's `type`
    // in enrichFromModelsDev(), which is the authoritative answer.
    if (flag === false) return false;
    if (flag === true) return true;
    return isChatModelId(entry.id);
  };

  // API rows first: a model Mistral released after this bundle was built shows
  // up at the top of the list instead of hiding under the shipped catalogue.
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || entry.id.length === 0) continue;
    const root = findAliasRoot(entry.id);
    if (covered.has(root) || seen.has(root)) continue;
    seen.add(root);
    if (!canChat(entry)) continue;
    if (isCatalogueId(entry.id)) continue;
    extras.push({
      id: entry.id,
      name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : entry.id,
      ...(Number.isSafeInteger(entry.max_context_length) && entry.max_context_length > 0
        ? { contextWindow: entry.max_context_length }
        : {}),
      inputModalities: entry?.capabilities?.vision === true ? ["text", "image"] : ["text"],
      reasoning: entry?.capabilities?.reasoning === true,
      discovered: true,
      disabled: disabled.has(entry.id),
    });
  }

  await enrichFromModelsDev(extras, signal);
  const chatExtras = extras.filter((row) => row.chat !== false);
  rememberDiscovered(chatExtras);

  // What this route already advertises: the stored list when a previous fetch
  // left one, otherwise the shipped catalogue. Merging (rather than appending a
  // delta) is what makes one fetch enough: the answer is the whole list.
  const known = storedModels(settings) ?? [...discoveredEntries(settings).map(entryToRow), ...catalogueRows(adapter)];
  const byId = new Map();
  for (const row of [...chatExtras, ...known]) {
    if (typeof row?.id !== "string" || byId.has(row.id)) continue;
    byId.set(row.id, { ...row, disabled: disabled.has(row.id) });
  }
  const merged = [...byId.values()];
  // A fetch is the moment the provider answers for itself: refresh the catalogue
  // rows from that answer instead of echoing the snapshot a previous fetch
  // saved, so a list written while models.dev was stale cannot keep a working
  // vision flag hidden.
  for (const row of merged) {
    const id = catalogueIdOf(row.id);
    if (id === undefined || !API_VISION.has(id)) continue;
    const vision = API_VISION.get(id);
    row.inputModalities = modalitiesFor(CATALOGUE_BY_ID.get(id), adapter.ctx);
    row.visionFromApi = vision;
  }
  if (merged.some((row) => row.reasoning === true && row.levels === undefined)) {
    // This pass exists to fill a missing ladder, not to re-litigate modality:
    // the rows it walks may carry a newer answer than models.dev's record.
    await enrichFromModelsDev(merged, signal, { modalities: false });
  }
  return merged;
}

/**
 * Where the last catalogue read came from, so the Models page can say whether a
 * Refresh actually learned anything.
 */
let DISCOVERY_SOURCE = "catalogue";

export function discoverySource() {
  return DISCOVERY_SOURCE;
}

/**
 * The Mistral lobe of models.dev, read as the catalogue itself.
 *
 * models.dev is the only source that names a model and states its modalities
 * and its thinking ladder per id, and it keeps up with the provider: one fetch
 * of it is the whole list, with no merge against a snapshot and no request to
 * `/v1/models`. Deprecated ids are dropped: models.dev marks them, and a
 * retired id is a failed turn waiting to happen.
 */
export async function modelsDevCatalogue(adapter, signal) {
  const settings = adapter.settings();
  const disabled = new Set(settings.disabledModels);
  const models = await modelsDevModels(signal);
  const rows = [];
  for (const [id, model] of models) {
    if (!isChatModelId(id)) continue;
    const facts = modelsDevFacts(model);
    if (facts === undefined || facts.chat === false || facts.deprecated === true) continue;
    rows.push({
      id,
      name: facts.name ?? id,
      ...(facts.contextWindow === undefined ? {} : { contextWindow: facts.contextWindow }),
      ...(facts.maxTokens === undefined ? {} : { maxTokens: facts.maxTokens }),
      inputModalities: facts.modalities ?? (facts.vision === true ? ["text", "image"] : ["text"]),
      reasoning: facts.reasoning === true || facts.levels !== undefined,
      ...(facts.levels === undefined ? {} : { levels: facts.levels }),
      discovered: true,
      disabled: disabled.has(id),
    });
  }
  return rows;
}

/**
 * The catalogue this route advertises.
 *
 * A Mistral host answers from models.dev. Anything else — a gateway, a local
 * server, a proxy in front of the API — is asked directly, because models.dev
 * describes Mistral's own ids and knows nothing about what that host serves.
 * When models.dev cannot be reached the page keeps the list it already shows,
 * which is why a fetch never empties the picker.
 */
export async function discoverModels(adapter, request, signal) {
  const settings = adapter.settings();
  const baseURL =
    typeof request?.baseURL === "string" && request.baseURL.length > 0
      ? request.baseURL
      : settings.baseURL;

  if (isMistralBaseURL(baseURL)) {
    try {
      const rows = await modelsDevCatalogue(adapter, signal ?? AbortSignal.timeout(8000));
      if (rows.length > 0) {
        // No `rememberDiscovered` here: that map exists so an id the endpoint
        // reported once still resolves before the list is persisted, and this
        // list is persisted whole. Keeping the map untouched also means a read
        // of models.dev cannot widen what a keyless page resolves.
        DISCOVERY_SOURCE = "models.dev";
        return rows;
      }
    } catch {
      // Offline, or models.dev is down: fall through to what the page has.
    }
    DISCOVERY_SOURCE = "catalogue";
    return await curatedDiscovery(adapter);
  }

  const rows = await apiDiscovery(adapter, request, signal);
  DISCOVERY_SOURCE = "api";
  return rows;
}

/* --- monthly allowance ---------------------------------------------------- */

const QUOTA_TTL_MS = 5 * 60 * 1000;
const QUOTA_LIMIT = 4;
/** One snapshot per endpoint+credential, so a key or base swap never shows the old account. */
const QUOTA = new Map();

/**
 * Identify the account a budget reading belongs to.
 *
 * The base URL separates self-hosted deployments and a few characters of the key
 * separate two keys against one deployment; the key itself is never held as a map
 * key, so a heap dump of this cache cannot leak it.
 */
export function quotaCacheKey(baseURL, key) {
  const base = String(baseURL ?? "").replace(/\/+$/, "");
  const secret = typeof key === "string" ? key : "";
  return `${base}\u0000${secret.length}:${secret.slice(-4)}`;
}

/** Keep the newest reading and drop the oldest once the cache is full. */
function rememberQuota(cacheKey, value) {
  QUOTA.delete(cacheKey);
  QUOTA.set(cacheKey, value);
  while (QUOTA.size > QUOTA_LIMIT) {
    const oldest = QUOTA.keys().next();
    if (oldest.done === true) break;
    QUOTA.delete(oldest.value);
  }
}

/**
 * What Mistral last said a call on this route debited.
 *
 * The heuristic below is a guess about server-side billing rules, and it was
 * wrong in practice: on 2026-11-30 a pasted key still drew the Vibe allowance for
 * every model, months after the policy said otherwise. A 402 names the bucket
 * that ran out, so that answer outranks the guess until it goes stale.
 */
const ALLOWANCE = { bucket: undefined, at: 0, expectation: undefined };
const ALLOWANCE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Which allowance the current settings ask for.
 *
 * `metadata.call_source` is the whole mechanism, so this is a fact about the
 * configuration rather than a guess: attribution on asks for the Vibe Code
 * allowance, off asks for the API allowance.
 */
export function expectedAllowance(settings) {
  return settings !== null && settings !== undefined && settings.vibeAttribution === false ? "api" : "vibe";
}

/**
 * The expectation in force when the last request went out, so an observation can
 * be discarded once the setting that produced it changes.
 */
let CURRENT_EXPECTATION = "vibe";

/** Record the bucket Mistral itself named in a refusal. */
export function rememberAllowance(bucket) {
  ALLOWANCE.bucket = bucket === "vibe" || bucket === "api" ? bucket : undefined;
  ALLOWANCE.at = Date.now();
  ALLOWANCE.expectation = CURRENT_EXPECTATION;
}

/**
 * Which allowance this route's calls debit.
 *
 * A refusal Mistral itself named wins while it is fresh *and* was produced by the
 * configuration still in force; otherwise the setting decides. The distinction
 * matters: a proxy that strips the body member would make attribution-on spend the
 * API allowance, and the pill has to show the bucket that will stop the turn.
 */
export function allowanceOf(settings) {
  const expected = expectedAllowance(settings);
  const fresh = Date.now() - ALLOWANCE.at <= ALLOWANCE_TTL_MS;
  if (fresh && ALLOWANCE.bucket !== undefined && ALLOWANCE.expectation === expected) return ALLOWANCE.bucket;
  return expected;
}
/**
 * One monthly allowance bucket from `GET /v1/billing/budget`.
 *
 * `usage_percentage` is 0-100 and `initial_budget` is the bucket's size in its
 * own currency, so the spent amount is derived rather than read: the endpoint
 * does not return it. A malformed bucket is dropped instead of failing the
 * whole answer, because the two buckets are independent.
 */
export function budgetOf(raw) {
  if (raw === null || typeof raw !== "object") return undefined;
  const percentage = Number(raw.usage_percentage);
  const limit = Number(raw.initial_budget);
  if (!Number.isFinite(percentage) || !Number.isFinite(limit) || limit <= 0) return undefined;
  const clamped = Math.min(Math.max(percentage, 0), 100);
  const used = Math.min(limit * (clamped / 100), limit);
  return {
    used,
    limit,
    remaining: Math.max(limit - used, 0),
    percentage: clamped,
    currency: typeof raw.currency === "string" && raw.currency.length > 0 ? raw.currency : "USD",
    resetAt: typeof raw.reset_at === "string" && raw.reset_at.length > 0 ? raw.reset_at : undefined,
    payg: raw.payg_enabled === true,
  };
}

/** Both buckets of one budget response, or undefined when neither parsed. */
export function budgetSnapshot(payload) {
  const api = budgetOf(payload?.api_budget);
  const vibe = budgetOf(payload?.vibe_budget);
  if (api === undefined && vibe === undefined) return undefined;
  return { api, vibe };
}

/**
 * Read the organization's monthly allowances.
 *
 * `GET /v1/billing/budget` is the public counterpart of the Admin API's usage
 * report: it needs the key's `see_org_inference_usage` permission rather than an
 * Enterprise admin key, and it answers both buckets at once. Either key family
 * can read it, so the Studio key is preferred and the route key is the fallback.
 */
async function fetchBudgets(adapter, signal) {
  const key = await adapter.studioKey();
  const base = adapter.settings().baseURL.replace(/\/+$/, "");
  const response = await fetch(`${base}/billing/budget`, {
    method: "GET",
    headers: {
      "user-agent": ATTRIBUTION_UA,
      accept: "application/json",
      authorization: `Bearer ${key}`,
    },
    signal: signal ?? AbortSignal.timeout(6000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw classifyStatus(response.status, detail);
  }
  return budgetSnapshot(await response.json());
}

/**
 * Mount the Mistral Vibe provider route.
 * @param ctx - host plugin context.
 * @param config - optional row config: `baseURL`, `apiKeyEnv`, `apiKey`,
 * `displayName`, `disabledModels`.
 */
export function apply(ctx, config) {
  const adapter = new MistralVibeAdapter(() => config);
  Object.defineProperty(adapter, "ctx", { value: ctx, enumerable: false });

  // One line per mount: it tells a stale in-memory module apart from a stale
  // file, which is the difference between "reload the plugin" and "restart".
  try {
    ctx.logger?.("dsh-mistral-vibe")?.info?.(`loaded build ${BUILD}`);
  } catch {
    // A missing logger is not worth failing the mount over.
  }

  // Two provider ids, one adapter: `prepareCall` knows which route asked, so the
  // Studio route authenticates with the Studio key while the first route keeps
  // using the Vibe Code key exactly as before.
  const registration = ctx.llm.registerAdapter([PROVIDER, STUDIO_PROVIDER], adapter);

  // Tie the route to this plugin's lifetime so a disable or reload releases it.
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      registration?.dispose?.();
    });
  }

  // A new Vibe release means a new User-Agent to offer. One check at mount and
  // one a day keeps the dropdown current without a request per render; a
  // failure keeps the last known list, so this never blocks a turn.
  const checkTags = () => {
    void checkVibeVersions().catch(() => undefined);
  };
  checkTags();
  if (VIBE_VERSIONS.timer === undefined) {
    VIBE_VERSIONS.timer = setInterval(checkTags, VIBE_VERSIONS_TTL_MS);
    VIBE_VERSIONS.timer.unref?.();
  }

  // The Settings surface resolves namespaces by exact entry id, so a mismatch
  // would silently drop both the config card and model discovery.
  const settingsNs = ctx.fiber?.entry?.options?.id ?? ENTRY_ID;
  const releases = [];

  try {
    if (typeof ctx.llm.registerConfigurableProviders === "function") {
      releases.push(
        ctx.llm.registerConfigurableProviders([
          {
            provider: PROVIDER,
            displayName: adapter.settings().displayName,
            settingsNs,
            settingsPath: [],
            declared: false,
          },
        ]),
      );
    }
    if (typeof ctx.llm.registerModelDiscovery === "function") {
      releases.push(
        ctx.llm.registerModelDiscovery(settingsNs, (request, signal) =>
          discoverModels(adapter, request, signal),
        ),
      );
    }
  } catch (error) {
    // A duplicate means another bundle already owns this surface; tolerate it so
    // the route still works. Anything else is a real defect and must surface:
    // a silently degraded settings surface is worse than a failed mount.
    const code = error !== null && typeof error === "object" ? error.code : undefined;
    if (code !== "DUPLICATE_DIRECTORY" && code !== "DUPLICATE_DISCOVERY") throw error;
    const message = error instanceof Error ? error.message : String(error);
    try {
      ctx.logger?.("dsh-mistral-vibe")?.warn?.(`settings surface unavailable: ${message}`);
    } catch {
      // A missing logger is not worth failing the mount over.
    }
  }

  if (releases.length > 0 && typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      for (const release of releases) {
        try {
          release?.();
        } catch {
          // A single failed release must not keep the rest registered.
        }
      }
    });
  }

  /* --- the settings page's data plane ------------------------------------- */

  const settingsService = () => settingsServiceOf(ctx);

  /** Persist a patch against this row. Paths outside the volatile schema refuse. */
  const savePatch = async (patch) => {
    const settings = settingsService();
    if (settings === undefined || typeof settings.update !== "function") {
      throw new Error("the settings service is unavailable, so the row cannot persist a change");
    }
    const ns = ctx.fiber?.entry?.options?.id ?? ENTRY_ID;
    await settings.update(ns, patch);
  };

  /**
   * Store a secret where secrets live.
   *
   * The settings service persists a volatile field into the row's entry, which
   * means a key typed into the page would be written to cordis.patch.yml in
   * plain text. The credential record is the right home: the row keeps only the
   * reference, the value stays in the provider-managed store, and the adapter
   * resolves it per operation. When no credential service is mounted the value
   * falls back to the row so a command-line profile still works.
   */
  const storeSecret = (ref, value) =>
    writeCredential(typeof ctx.get === "function" ? ctx.get("credentials") : undefined, ref, value);

  /**
   * True when the environment the host runs in carries this reference.
   *
   * `apiKey()` falls back to `process.env` after the credential store, so a
   * presence check that stopped at the store would under-report. The value is
   * never returned, only the fact that something non-empty is set.
   */
  const credentialInEnvironment = (ref) => credentialInEnv(ref);

  const credentialConfigured = async (ref) => {
    const credentials = typeof ctx.get === "function" ? ctx.get("credentials") : undefined;
    if (credentials === undefined || typeof credentials.describe !== "function") return false;
    try {
      const info = await credentials.describe(ref);
      return info?.configured === true;
    } catch {
      return false;
    }
  };

  const configReply = async () => {
    const settings = adapter.settings();
    // Ask the same question the adapter asks: the row, then every reference it
    // would search, then the environment. Reporting a bare `describe()` here made
    // the page say "no key stored" on a profile whose key lives in the
    // environment -- and the keyless catalogue then read as a broken route.
    const keyRefs = [settings.apiKeyEnv, DEFAULT_API_KEY_ENV, "MISTRAL_VIBE_API_KEY"].filter(
      (ref, index, all) => typeof ref === "string" && ref.length > 0 && all.indexOf(ref) === index,
    );
    let hasKey = settings.apiKey !== undefined;
    for (const ref of keyRefs) {
      if (hasKey) break;
      hasKey = (await credentialConfigured(ref)) || credentialInEnvironment(ref);
    }
    const hasStudioKey =
      settings.studioApiKey !== undefined ||
      (await credentialConfigured(STUDIO_KEY_ENV)) ||
      credentialInEnvironment(STUDIO_KEY_ENV);
    return {
      displayName: settings.displayName,
      apiKeyEnv: settings.apiKeyEnv,
      baseURL: settings.baseURL,
      // The keys themselves never cross the wire; the page only needs presence.
      // `build` names the code this host actually loaded.
      build: BUILD,
      hasKey,
      hasStudioKey,
      credentialSource:
        typeof settings.credentialCommand === "string" && settings.credentialCommand.length > 0
          ? "command"
          : "key",
      // Not baked into the cached reading: flipping the credential command must
      // move the pill to the right allowance immediately, not in five minutes.
      spends: allowanceOf(settings),
      // The field that decides `spends`; shown so the page can explain the label.
      vibeAttribution: settings.vibeAttribution !== false,
      vibeUserAgent: settings.vibeUserAgent !== false,
      // The dropdown the advanced block renders, and when its list was last
      // confirmed against the released versions.
      userAgent: settings.userAgent,
      userAgents: userAgentOptions(),
      userAgentsCheckedAt: vibeVersionsCheckedAt(),
      // Which mechanism authenticates, and whether that mechanism has a session.
      authMode: settings.authMode,
      authIssuer: oidcConfigOf(settings).issuer,
      // The advanced block edits these two when discovery cannot pick a tenant
      // or the default callback port is taken.
      oidcOrganizationId: settings.oidcOrganizationId,
      oidcPort: oidcConfigOf(settings).port,
      authConfigured: settings.authMode === "oidc" ? (await readOidcSession(adapter.ctx)) !== undefined : hasKey,
      pillVisibility: settings.pillVisibility,
      sendAffinity: settings.sendAffinity !== false,
      offloadSeenImages: settings.offloadSeenImages === true,
      imageKeepBatches: settings.imageKeepBatches,
      imageMaxEdge: imageRequestTargetFor(settings).width,
      imageMaxBytesKb: Math.round(imageRequestTargetFor(settings).maxImageBytes / 1024),
      disabledModels: settings.disabledModels,
      models: await curatedDiscovery(adapter),
    };
  };

  /**
   * The User-Agent choices, and when the list was last confirmed.
   *
   * `POST` forces a check against the released versions, which is what the
   * daily timer does on its own while the host runs.
   */
  const handleUserAgents = async (request, response) => {
    if (request.method !== "GET" && request.method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    if (request.method === "POST") {
      try {
        await checkVibeVersions();
      } catch (error) {
        sendJson(response, 200, {
          build: BUILD,
          agents: userAgentOptions(),
          versions: knownVibeVersions(),
          checkedAt: vibeVersionsCheckedAt(),
          error: shortError(error),
        });
        return;
      }
    }
    sendJson(response, 200, {
      build: BUILD,
      agents: userAgentOptions(),
      versions: knownVibeVersions(),
      checkedAt: vibeVersionsCheckedAt(),
    });
  };

  /**
   * The monthly allowances behind the composer's quota pill.
   *
   * Cached for a few minutes: the numbers move with usage, not per render, and
   * the page polls. A failed read answers the last good snapshot (marked stale)
   * rather than an error, so a flaky network never blanks the pill.
   */
  const handleQuota = async (request, response) => {
    if (request.method !== "GET") {
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    // The pill decides where it belongs from these two, so a change made on the
    // settings page reaches a composer that was already mounted.
    const pill = { visibility: adapter.settings().pillVisibility, providers: PILL_PROVIDERS };
    let cacheKey;
    try {
      cacheKey = quotaCacheKey(adapter.settings().baseURL, await adapter.studioKey());
    } catch (error) {
      const code =
        error !== null && typeof error === "object" && typeof error.code === "string"
          ? error.code
          : "QUOTA_UNAVAILABLE";
      sendJson(response, 200, {
        ...pill,
        build: BUILD,
        fetchedAt: null,
        source: "unavailable",
        error: code,
        spends: allowanceOf(adapter.settings()),
        budgets: null,
      });
      return;
    }
    const cached = QUOTA.get(cacheKey);
    if (cached !== undefined && Date.now() - cached.at < QUOTA_TTL_MS) {
      sendJson(response, 200, {
        ...pill,
        ...cached.value,
        spends: allowanceOf(adapter.settings()),
        source: "cache",
      });
      return;
    }
    try {
      const budgets = await fetchBudgets(adapter, AbortSignal.timeout(6000));
      if (budgets === undefined) {
        const shape = new Error("the budget response carried no usable bucket");
        shape.code = "QUOTA_SHAPE";
        throw shape;
      }
      // `spends` is deliberately not cached: it is a property of the current
      // settings, not of the numbers, and the two change independently.
      const value = { build: BUILD, fetchedAt: Date.now(), budgets };
      rememberQuota(cacheKey, { at: value.fetchedAt, value });
      sendJson(response, 200, {
        ...pill,
        ...value,
        spends: allowanceOf(adapter.settings()),
        source: "live",
      });
    } catch (error) {
      const code =
        error !== null && typeof error === "object" && typeof error.code === "string"
          ? error.code
          : "QUOTA_UNAVAILABLE";
      const stale = cached === undefined ? undefined : cached.value;
      sendJson(response, 200, {
        ...pill,
        build: BUILD,
        fetchedAt: stale === undefined ? null : stale.fetchedAt,
        source: stale === undefined ? "unavailable" : "stale",
        error: code,
        spends: allowanceOf(adapter.settings()),
        budgets: stale === undefined ? null : stale.budgets,
      });
    }
  };

  /**
   * What the page needs to draw the account card: which mechanism is selected,
   * and what the stored session says about itself.
   */
  const handleAuthStatus = async (request, response) => {
    if (request.method !== "GET") {
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    const settings = adapter.settings();
    let session = await readOidcSession(adapter.ctx);
    let expired = false;
    // The refresh token outlives the ID token by weeks, so a page that opens the
    // day after signing in must renew rather than report itself signed out.
    if (session !== undefined && !idTokenFresh(session)) {
      try {
        session = await oidcSession(adapter.ctx, settings);
      } catch {
        expired = true;
      }
    }
    const claims = session === undefined ? undefined : decodeJwtPayload(session.idToken);
    sendJson(response, 200, {
      build: BUILD,
      ...adapter.authStatus(),
      pending: signInPending(),
      expired,
      signedIn: session !== undefined && idTokenFresh(session),
      expiresAt: session === undefined ? null : session.idTokenExpiresAt ?? null,
      subject: session === undefined ? "" : session.subject ?? "",
      email:
        session === undefined
          ? ""
          : typeof session.email === "string" && session.email.length > 0
            ? session.email
            : typeof claims?.email === "string"
              ? claims.email
              : "",
      organizationId: session === undefined ? settings.oidcOrganizationId ?? "" : session.organizationId ?? "",
      workspaceId: session === undefined ? settings.oidcWorkspaceId ?? "" : session.workspaceId ?? "",
      // The page hides the workspace picker while there is nothing to pick.
      workspaces: session === undefined || !Array.isArray(session.workspaces) ? [] : session.workspaces,
    });
  };

  /**
   * Start a sign-in and answer with the URL, so the page can offer it as a link
   * when the browser does not open by itself.
   */
  const handleAuthLogin = async (request, response) => {
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    const url = await startSignIn(adapter.ctx, adapter.settings());
    sendJson(response, 200, {
      url,
      redirectUri: oidcRedirect(oidcConfigOf(adapter.settings())),
      opened: OIDC_ATTEMPT.opened === true,
    });
  };

  /** Forget the stored session, and revoke the refresh token when the issuer can. */
  const handleAuthSignout = async (request, response) => {
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    const settings = adapter.settings();
    const config = oidcConfigOf(settings);
    const session = await readOidcSession(adapter.ctx);
    if (session !== undefined) {
      try {
        const endpoints = await discoverOidc(config);
        const endpoint = endpoints?.revocation_endpoint;
        if (typeof endpoint === "string" && endpoint.length > 0 && session.refreshToken.length > 0) {
          await oidcJson(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              accept: "application/json",
              "user-agent": vibeUA(),
            },
            body: new URLSearchParams({
              token: session.refreshToken,
              token_type_hint: "refresh_token",
              client_id: config.clientId,
            }).toString(),
          });
        }
      } catch {
        // Revocation is best effort: the local session is cleared regardless.
      }
    }
    const credentials = typeof adapter.ctx?.get === "function" ? adapter.ctx.get("credentials") : undefined;
    await writeCredential(credentials, OIDC_SESSION_REF, "");
    sendJson(response, 200, { signedOut: true });
  };

  const handleConfig = async (request, response) => {
    if (request.method === "GET") {
      sendJson(response, 200, await configReply());
      return;
    }
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    const body = await readJsonBody(request);
    const patch = {};
    if ("apiKey" in body) {
      if (typeof body.apiKey !== "string") {
        sendJson(response, 400, { error: "apiKey must be a string" });
        return;
      }
      if (body.apiKey.length > 0 && !LEGAL_KEY.test(body.apiKey)) {
        sendJson(response, 400, { error: "the API key contains a space or a non-printable character" });
        return;
      }
      // Prefer the credential record; the row keeps an empty value so the
      // profile file never holds the secret.
      const stored = await storeSecret(adapter.settings().apiKeyEnv || DEFAULT_API_KEY_ENV, body.apiKey);
      patch.apiKey = stored ? "" : body.apiKey;
    }
    if ("studioApiKey" in body) {
      if (typeof body.studioApiKey !== "string") {
        sendJson(response, 400, { error: "studioApiKey must be a string" });
        return;
      }
      if (body.studioApiKey.length > 0 && !LEGAL_KEY.test(body.studioApiKey)) {
        sendJson(response, 400, { error: "the Studio key contains a space or a non-printable character" });
        return;
      }
      const storedStudio = await storeSecret(STUDIO_KEY_ENV, body.studioApiKey);
      patch.studioApiKey = storedStudio ? "" : body.studioApiKey;
    }
    if ("baseURL" in body) {
      if (typeof body.baseURL !== "string") {
        sendJson(response, 400, { error: "baseURL must be a string" });
        return;
      }
      patch.baseURL = body.baseURL;
    }
    if ("displayName" in body) {
      if (typeof body.displayName !== "string" || body.displayName.trim().length === 0) {
        sendJson(response, 400, { error: "displayName must be a non-empty string" });
        return;
      }
      patch.displayName = body.displayName;
    }
    if ("disabledModels" in body) {
      const list = body.disabledModels;
      if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string")) {
        sendJson(response, 400, { error: "disabledModels must be an array of model ids" });
        return;
      }
      patch.disabledModels = list;
    }
    if ("vibeAttribution" in body) {
      if (typeof body.vibeAttribution !== "boolean") {
        sendJson(response, 400, { error: "vibeAttribution must be a boolean" });
        return;
      }
      patch.vibeAttribution = body.vibeAttribution;
    }
    if ("sendAffinity" in body) {
      if (typeof body.sendAffinity !== "boolean") {
        sendJson(response, 400, { error: "sendAffinity must be a boolean" });
        return;
      }
      patch.sendAffinity = body.sendAffinity;
    }
    if ("offloadSeenImages" in body) {
      if (typeof body.offloadSeenImages !== "boolean") {
        sendJson(response, 400, { error: "offloadSeenImages must be a boolean" });
        return;
      }
      patch.offloadSeenImages = body.offloadSeenImages;
    }
    if ("vibeUserAgent" in body) {
      if (typeof body.vibeUserAgent !== "boolean") {
        sendJson(response, 400, { error: "vibeUserAgent must be a boolean" });
        return;
      }
      patch.vibeUserAgent = body.vibeUserAgent;
    }
    if ("userAgent" in body) {
      if (typeof body.userAgent !== "string" || body.userAgent.trim().length === 0) {
        sendJson(response, 400, { error: "userAgent must be a non-empty string" });
        return;
      }
      patch.userAgent = body.userAgent.trim();
    }
    if ("pillVisibility" in body) {
      if (!PILL_VISIBILITY.includes(body.pillVisibility)) {
        sendJson(response, 400, { error: 'pillVisibility must be "always", "selected" or "off"' });
        return;
      }
      patch.pillVisibility = body.pillVisibility;
    }
    if ("authMode" in body) {
      if (body.authMode !== "apiKey" && body.authMode !== "oidc") {
        sendJson(response, 400, { error: 'authMode must be "apiKey" or "oidc"' });
        return;
      }
      patch.authMode = body.authMode;
    }
    for (const field of ["oidcIssuer", "oidcClientId", "oidcAudience", "oidcScope", "oidcOrganizationId", "oidcWorkspaceId"]) {
      if (!(field in body)) continue;
      if (typeof body[field] !== "string") {
        sendJson(response, 400, { error: `${field} must be a string` });
        return;
      }
      patch[field] = body[field];
    }
    if ("oidcPort" in body) {
      const port = body.oidcPort;
      if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
        sendJson(response, 400, { error: "oidcPort must be a whole number between 0 and 65535" });
        return;
      }
      patch.oidcPort = port;
    }
    for (const field of ["imageKeepBatches", "imageMaxEdge", "imageMaxBytesKb"]) {
      if (!(field in body)) continue;
      const value = body[field];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        sendJson(response, 400, { error: `${field} must be a non-negative number` });
        return;
      }
      patch[field] = value;
    }
    if (Object.keys(patch).length === 0) {
      sendJson(response, 400, { error: "empty update" });
      return;
    }
    await savePatch(patch);
    // Answer before any catalogue read. Rebuilding the whole document here made
    // a checkbox toggle wait on models.dev; the page re-reads /config when it
    // actually needs the document.
    sendJson(response, 200, { ok: true });
  };

  const handleDiscover = async (request, response) => {
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    const body = await readJsonBody(request);
    const draft = {};
    if (typeof body.apiKey === "string" && body.apiKey.length > 0) draft.apiKey = body.apiKey;
    if (typeof body.baseURL === "string" && body.baseURL.length > 0) draft.baseURL = body.baseURL;

    // The catalogue comes from models.dev, which needs no key at all; a
    // credential only decides whether the rows are worth persisting.
    let hasCredential = typeof draft.apiKey === "string";
    if (!hasCredential) {
      try {
        await adapter.apiKey();
        hasCredential = true;
      } catch (error) {
        const code = error !== null && typeof error === "object" ? error.code : undefined;
        if (code !== "MISSING_CREDENTIAL") throw error;
      }
    }

    // Snapshot what the row already advertises, so "new" means new to this
    // route rather than "reported by Mistral again". The stored list is the
    // source of truth once a fetch has run.
    const storedIds = storedModels(adapter.settings())?.map((row) => row.id);
    const known = new Set(
      storedIds ?? (Array.isArray(adapter.settings().discoveredModels) ? adapter.settings().discoveredModels : []),
    );
    const disabledSet = new Set(adapter.settings().disabledModels ?? []);
    const models = await discoverModels(adapter, draft);
    const added = models
      .filter((row) => row.discovered === true && !known.has(row.id))
      .map((row) => row.id);

    // Persist the whole list, not a delta: the next page load, restart or
    // reload reads this one store, so a fetched model stays without another
    // fetch. The shipped catalogue is only the bootstrap for a row that has
    // never fetched.
    let persisted = false;
    let persistError;
    if (hasCredential && models.length > 0) {
      const payload = models.map((row) => ({
        id: row.id,
        name: typeof row.name === "string" && row.name.length > 0 ? row.name : row.id,
        contextWindow: row.contextWindow,
        maxTokens: row.maxTokens,
        inputModalities: Array.isArray(row.inputModalities) ? row.inputModalities : ["text"],
        reasoning: row.reasoning === true,
        ...(Array.isArray(row.levels) && row.levels.length > 0 ? { levels: row.levels } : {}),
        // The provider's own vision answer, kept beside the snapshot it corrects
        // so a restart does not fall back to the build-time flag.
        ...(typeof row.visionFromApi === "boolean" ? { visionFromApi: row.visionFromApi } : {}),
        discovered: row.discovered === true,
      }));
      try {
        await savePatch({ modelsJson: JSON.stringify(payload) });
        for (const row of payload) rememberStoredRow(row);
        persisted = true;
      } catch (error) {
        // A read-only profile still gets the rows for this session; the page is
        // told the list did not stick instead of quietly re-fetching forever.
        persistError = error instanceof Error ? error.message : String(error);
      }
    }

    sendJson(response, 200, {
      ok: true,
      source: DISCOVERY_SOURCE,
      hasCredential,
      added,
      models: models.map((row) => ({ ...row, disabled: disabledSet.has(row.id) })),
      persisted,
      ...(persistError === undefined ? {} : { persistError }),
    });
  };

  // One choke point for all seven routes: Connection's Host/Origin allow-list
  // and browser-session check come first, so no route can answer a request the
  // rest of the Host would refuse.
  const admitted = (request, response) => {
    const verdict = admissionVerdict(connectionServiceOf(ctx), request);
    if (verdict === undefined) return true;
    sendJson(response, verdict, {
      error: verdict === 401 ? "sign-in required" : "this request is not admitted",
    });
    return false;
  };

  const route = (handler) => async (request, response) => {
    try {
      if (!admitted(request, response)) return;
      await handler(request, response);
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
  };

  if (typeof ctx.inject === "function") {
    try {
      // The page replaces the schema-driven form, so the row opts out of it:
      // two editors for one config would fight over the same document.
      ctx.inject(["settings"], (child) => {
        try {
          child.effect(
            () => child.settings.configure({ auto: false }, ctx.fiber),
            "dsh-mistral-vibe: own settings page",
          );
        } catch {
          // Older settings services have no `configure`; the form simply stays.
        }
      });
    } catch {
      // No injection support: the route and the adapter still work.
    }

    try {
      ctx.inject(["webServer"], (hostCtx) => {
        const webServer = hostCtx.webServer;
        if (webServer === undefined || typeof webServer.register !== "function") return;
        hostCtx.effect(() => {
          const disposers = [
            webServer.register({ kind: "exact", path: "/mistral-vibe/config", handler: route(handleConfig) }),
            webServer.register({ kind: "exact", path: "/mistral-vibe/discover", handler: route(handleDiscover) }),
            webServer.register({ kind: "exact", path: "/mistral-vibe/quota", handler: route(handleQuota) }),
            webServer.register({ kind: "exact", path: "/mistral-vibe/user-agents", handler: route(handleUserAgents) }),
            webServer.register({ kind: "exact", path: "/mistral-vibe/auth", handler: route(handleAuthStatus) }),
            webServer.register({ kind: "exact", path: "/mistral-vibe/auth/login", handler: route(handleAuthLogin) }),
            webServer.register({ kind: "exact", path: "/mistral-vibe/auth/signout", handler: route(handleAuthSignout) }),
          ];
          return () => {
            for (const dispose of disposers) {
              try {
                dispose?.();
              } catch {
                // One dead route must not strand the other.
              }
            }
          };
        }, "dsh-mistral-vibe: http routes");
      });
    } catch {
      // Command-line profiles have no webServer; the page simply never mounts.
    }
  }
}
