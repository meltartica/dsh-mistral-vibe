/**
 * Offline self-test for the Mistral Vibe adapter.
 *
 * Runs the real adapter against a local SSE server that mimics Mistral's
 * `/v1/chat/completions` stream, so the wire encoding, block emission, tool-call
 * accumulation, usage mapping and failure classification can all be checked
 * without an API key.
 */
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
  mistralFailure,
  ATTRIBUTION_UA,
  Config,
  IMAGE_REQUEST_BUDGET,
  MODEL_CATALOGUE,
  RETIRED_MODEL_IDS,
  MistralVibeAdapter,
  OIDC_SESSION_REF,
  affinityHeader,
  allowanceOf,
  authorizationUrl,
  budgetOf,
  budgetSnapshot,
  captureLimits,
  credentialBucket,
  credentialInEnv,
  decodeJwtPayload,
  discoverModels,
  discoverySource,
  enrichFromModelsDev,
  idTokenFresh,
  imageRequestTargetFor,
  isChatModelId,
  fetchWithRetry,
  isMistralBaseURL,
  isTransientTransport,
  modelsDevFacts,
  limitSnapshot,
  oidcConfigOf,
  oidcRedirect,
  oidcTenantHeaders,
  pkcePair,
  projectOffloadedMessages,
  requiredImageOffload,
  sanitizeMessages,
  admissionVerdict,
  authorizeProblem,
  connectionServiceOf,
  isLoopbackPeer,
  credentialFromCommand,
  quotaCacheKey,
  rememberAllowance,
  repairToolSequence,
  seenImageOffloadCount,
  transportCode,
  trimToByteBudget,
  stripWireFields,
  settingsServiceOf,
  signInExpired,
  signInReusable,
  vibeAttributionMetadata,
  vibeUserAgentFor,
  checkVibeVersions,
  userAgentOptions,
  resolveUserAgent,
  vibeVersionsFromTags,
  knownVibeVersions,
  listenForCallback,
  writeCredential,
} from "../lib/index.js";

/** base64url, the way the PKCE pair is encoded. */
const b64url = (buffer) =>
  Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function sse(events) {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

const THINKING_EVENT = {
  id: "cmpl-1",
  choices: [
    {
      index: 0,
      delta: {
        role: "assistant",
        content: [{ type: "thinking", thinking: [{ type: "text", text: "Let me think. " }] }],
      },
      finish_reason: null,
    },
  ],
};

const THINKING_EVENT_2 = {
  choices: [
    {
      index: 0,
      delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "Still thinking." }] }] },
      finish_reason: null,
    },
  ],
};

const TEXT_EVENT = {
  choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }],
};

const TEXT_EVENT_2 = {
  choices: [{ index: 0, delta: { content: "world" }, finish_reason: null }],
};

const TOOL_EVENT = {
  choices: [
    {
      index: 0,
      delta: {
        tool_calls: [
          { index: 0, id: "abcDEF123456789", function: { name: "read_file", arguments: '{"pa' } },
        ],
      },
      finish_reason: null,
    },
  ],
};

const TOOL_EVENT_2 = {
  choices: [
    {
      index: 0,
      delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] },
      finish_reason: null,
    },
  ],
};

const FINAL_EVENT = {
  id: "cmpl-1",
  choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
  usage: {
    prompt_tokens: 120,
    completion_tokens: 30,
    total_tokens: 150,
    prompt_tokens_details: { cached_tokens: 20 },
  },
};

const captured = { requests: [] };

// models.dev is the only place a thinking ladder can come from: /v1/models
// never publishes an effort list. The suite points the reader at a local copy.
const MODELS_DEV_STUB = {
  mistral: {
    models: {
      // models.dev's record for this model lagged the provider: it still said
      // text-only while Mistral served it with vision. The stub keeps that stale
      // shape on purpose, so the suite can prove a ladder refresh never lets it
      // overwrite a modality the provider reported.
      "deepseek-v4-1-flash-1017": {
        name: "DeepSeek V4.1 Flash 1017",
        limit: { context: 1048576, output: 128000 },
        modalities: { input: ["text"] },
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
      },
      "mistral-large-5": {
        status: "deprecated",
        reasoning: true,
        limit: { context: 524288, output: 65536 },
        reasoning_options: [{ type: "effort", values: ["none", "high"] }],
      },
      "mistral-large-4": {
        reasoning: true,
        limit: { context: 1048576 },
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
      },
      "mistral-large-9": {
        name: "Mistral Large 9",
        reasoning: true,
        modalities: { input: ["text", "image", "pdf"] },
        limit: { context: 999424, output: 131072 },
        reasoning_options: [{ type: "effort", values: ["none", "high", "max"] }],
      },
      "voxtral-mini-tts-99": {
        type: "speech",
        name: "Voxtral Mini TTS",
        modalities: { input: ["text"], output: ["audio"] },
        limit: { context: 0, output: 0 },
      },
      "mistral-audio-only-99": {
        name: "Audio Only",
        attachment: true,
        modalities: { input: ["text", "audio", "pdf"] },
        limit: { context: 32768, output: 32000 },
      },
    },
  },
};

const server = createServer((request, response) => {
  let body = "";
  request.on("data", (piece) => {
    body += piece;
  });
  request.on("end", () => {
    // A GET (model discovery) sends no body at all.
    const parsed = body.length === 0 ? undefined : JSON.parse(body);
    captured.requests.push({ url: request.url, headers: request.headers, body: parsed });
    if (new URL(request.url, "http://localhost").pathname === "/modelsdev.json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(MODELS_DEV_STUB));
      return;
    }
    if (new URL(request.url, "http://localhost").pathname.startsWith("/v1/unauthorized")) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: "Unauthorized" }));
      return;
    }
    if (new URL(request.url, "http://localhost").pathname.startsWith("/v1/lane")) {
      // What a lane in front of Mistral answers when it refuses the call itself:
      // the body is not Mistral's error shape and names its own code.
      response.writeHead(422, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          bili_final: true,
          error: {
            type: "server_error",
            code: "dsh_compaction_refused",
            message: "dsh native compaction call refused by billion-context: bili owns compression on this lane.",
          },
        }),
      );
      return;
    }
    if (new URL(request.url, "http://localhost").pathname.startsWith("/v1/blocked")) {
      // The shape Mistral answers with when an allowance is spent, verbatim.
      response.writeHead(402, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          object: "error",
          message: "Vibe budget exhausted.",
          type: "billing_vibe_budget_exhausted",
          param: null,
          code: "2304",
        }),
      );
      return;
    }
    if (new URL(request.url, "http://localhost").pathname.startsWith("/v1/plain")) {
      // A reply that never opens a second block: the only text block is still
      // open when the stream ends, which is exactly the shape that leaked
      // `{kind, chunk}` wrappers into AssistantStreamAccumulator.
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        sse([
          { choices: [{ index: 0, delta: { content: "Hi! 👋 I'm here." }, finish_reason: null }] },
          {
            id: "cmpl-2",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
          },
        ]),
      );
      response.end();
      return;
    }
    if (new URL(request.url, "http://localhost").pathname.startsWith("/v1/failover")) {
      // The Vibe key is spent; the Studio key is not. Same endpoint, same body.
      if (request.headers.authorization !== "Bearer sk-studio") {
        response.writeHead(402, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            object: "error",
            message: "Vibe budget exhausted.",
            type: "billing_vibe_budget_exhausted",
            param: null,
            code: "2304",
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(sse([THINKING_EVENT, TEXT_EVENT, FINAL_EVENT]));
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      sse([
        THINKING_EVENT,
        THINKING_EVENT_2,
        TEXT_EVENT,
        TEXT_EVENT_2,
        TOOL_EVENT,
        TOOL_EVENT_2,
        FINAL_EVENT,
      ]),
    );
    response.end();
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const baseURL = `http://127.0.0.1:${port}/v1`;

// Discovery reads the ladder from models.dev; point that read at the stub so the
// suite stays offline and the expected levels are deterministic.
process.env.MISTRAL_MODELS_DEV_URL = `http://127.0.0.1:${port}/modelsdev.json`;

const results = [];

async function test(name, run) {
  try {
    await run();
    results.push(`PASS ${name}`);
  } catch (error) {
    results.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

const adapter = new MistralVibeAdapter(() => ({ apiKey: "test-key", baseURL }));

const conversation = {
  provider: "mistral-vibe",
  model: "mistral-large-4",
  system: "You are a careful assistant.",
  reasoningEffort: "high",
  temperature: 0.2,
  maxTokens: 4096,
  messages: [
    { role: "system", content: [{ type: "text", text: "Extra system note." }] },
    { role: "user", content: [{ type: "text", text: "Read a.txt" }] },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "previous thinking" },
        { type: "text", text: "Sure." },
        { type: "tool-call", id: "call_abcdefghijklmnop", name: "read_file", arguments: '{"path":"b.txt"}' },
      ],
    },
    { role: "tool", toolCallId: "call_abcdefghijklmnop", content: [{ type: "text", text: "contents" }] },
  ],
  tools: [
    { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
  ],
};

await test("resolveModel exposes Vibe thinking ladder", async () => {
  const info = await adapter.resolveModel("mistral-vibe", "mistral-large-4");
  assert.equal(info.name, "Mistral Large 4");
  assert.equal(info.context.contextWindow, 1048576);
  assert.deepEqual(
    info.reasoning.efforts.map((effort) => effort.id),
    ["low", "medium", "high"],
  );
  assert.equal(info.reasoning.defaultEffort, "low");
  const small = await adapter.resolveModel("mistral-vibe", "mistral-small-latest");
  assert.deepEqual(small.reasoning.efforts.map((effort) => effort.id), ["off", "high"]);
  assert.equal(small.reasoning.defaultEffort, "off");
  const plain = await adapter.resolveModel("mistral-vibe", "ministral-3b-2512");
  assert.equal(plain.reasoning, undefined);
});

await test("listModels returns the curated catalogue", async () => {
  const models = await adapter.listModels("mistral-vibe");
  assert.ok(models.length >= 12);
  assert.ok(models.every((model) => model.provider === "mistral-vibe"));
  assert.equal(models[0].id, "mistral-5-flash");
  assert.deepEqual(models[0].inputModalities, ["text"]);
  assert.ok(models.some((model) => model.id === "mistral-large-4" && model.name === "Mistral Large 4"));
  // Retired aliases stay out of the picker, including explicit canonical aliases.
  const ids = models.map((model) => model.id);
  assert.equal(new Set(ids).size, ids.length, "no id is listed twice");
  assert.equal(ids.some((id) => id in RETIRED_MODEL_IDS), false, "retired aliases stay out of the picker");
  assert.equal(ids.includes("mistral-large-latest"), false, "a canonical alias must not be a second row");
});

await test("stream maps thinking, text, tool calls, usage and finish", async () => {
  const prepared = await adapter.prepareCall("mistral-vibe", "mistral-large-4");
  const chunks = [];
  for await (const chunk of prepared.stream(conversation)) chunks.push(chunk);

  const starts = chunks.filter((chunk) => chunk.type === "block-start");
  assert.deepEqual(
    starts.map((chunk) => `${chunk.blockType}:${chunk.index}`),
    ["reasoning:0", "text:1", "tool-call:2"],
  );

  const reasoning = chunks
    .filter((chunk) => chunk.type === "reasoning-delta")
    .map((chunk) => chunk.text)
    .join("");
  assert.equal(reasoning, "Let me think. Still thinking.");

  const text = chunks
    .filter((chunk) => chunk.type === "text-delta")
    .map((chunk) => chunk.text)
    .join("");
  assert.equal(text, "Hello world");

  const ends = chunks.filter((chunk) => chunk.type === "block-end");
  assert.deepEqual(ends[0].block, { type: "reasoning", text: "Let me think. Still thinking." });
  assert.deepEqual(ends[1].block, { type: "text", text: "Hello world" });
  assert.equal(ends[2].block.type, "tool-call");
  assert.equal(ends[2].block.name, "read_file");
  assert.equal(ends[2].block.arguments, '{"path":"a.txt"}');
  assert.match(ends[2].block.id, /^[A-Za-z0-9]{9}$/);

  const usage = chunks.find((chunk) => chunk.type === "usage");
  assert.deepEqual(usage.usage, {
    inputTokens: 100,
    outputTokens: 30,
    totalTokens: 150,
    cacheReadTokens: 20,
  });

  const finish = chunks.at(-1);
  assert.equal(finish.type, "finish");
  assert.equal(finish.reason.kind, "tool-calls");
});

await test("wire request carries reasoning_effort, tools and attribution", async () => {
  const request = captured.requests.at(-1);
  assert.equal(request.url, "/v1/chat/completions");
  assert.match(request.headers["user-agent"], /deepseek-harness/);
  assert.equal(request.headers.authorization, "Bearer test-key");
  assert.equal(request.body.model, "mistral-large-4");
  assert.equal(request.body.reasoning_effort, "high");
  assert.equal(request.body.max_tokens, 4096);
  assert.equal(request.body.temperature, 0.2);
  assert.equal(request.body.tools[0].function.name, "read_file");
  assert.equal(request.body.messages[0].role, "system");
  assert.equal(
    request.body.messages[0].content,
    "You are a careful assistant.\n\nExtra system note.",
  );
  assert.equal(request.body.parallel_tool_calls, true, "Vibe sends this with every tool set");
  assert.equal(
    request.body.metadata,
    undefined,
    "a non-Mistral base URL never sees the billing field",
  );
  const assistant = request.body.messages.find((message) => message.role === "assistant");
  assert.deepEqual(
    assistant.content,
    [
      { type: "thinking", thinking: [{ type: "text", text: "previous thinking" }] },
      { type: "text", text: "Sure." },
    ],
    "reasoning replays as thinking chunks inside content, like Vibe",
  );
  assert.equal(assistant.tool_calls[0].function.name, "read_file");
  const toolMessage = request.body.messages.find((message) => message.role === "tool");
  assert.equal(toolMessage.tool_call_id, assistant.tool_calls[0].id);
  assert.equal(toolMessage.content, "contents");
});

await test("off level is sent as reasoning_effort none", async () => {
  const prepared = await adapter.prepareCall("mistral-vibe", "mistral-small-latest");
  for await (const _chunk of prepared.stream({ ...conversation, model: "mistral-small-latest", reasoningEffort: "off" })) {
    // drain
  }
  assert.equal(captured.requests.at(-1).body.reasoning_effort, "none");
});

await test("non-reasoning model never receives reasoning_effort", async () => {
  const prepared = await adapter.prepareCall("mistral-vibe", "ministral-3b-2512");
  for await (const _chunk of prepared.stream({ ...conversation, model: "ministral-3b-2512", reasoningEffort: undefined })) {
    // drain
  }
  assert.equal(captured.requests.at(-1).body.reasoning_effort, undefined);
});

await test("a replayed assistant message never carries reasoning_content", async () => {
  // Mistral's chat schema forbids extra fields on an assistant message
  // (422 extra_forbidden, loc body.messages.N.assistant.reasoning_content).
  // Thinking blocks are dropped on replay: the visible text and the tool calls
  // are the only things a turn may resend.
  const captured = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    captured.push(JSON.parse(init.body));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: {"id":"x","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
        );
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const adapter = new MistralVibeAdapter(() => ({ apiKey: "test-key", baseURL: "http://127.0.0.1:1/v1" }));
    const options = {
      provider: "mistral-vibe",
      model: "deepseek-v4-1-flash-1017",
      system: "s",
      messages: [
        { role: "user", content: [{ type: "text", text: "one" }] },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "internal" },
            { type: "text", text: "answer" },
          ],
          source: { kind: "model", providerThinkingLevel: "high" },
        },
        { role: "user", content: [{ type: "text", text: "two" }] },
      ],
      reasoningEffort: "high",
      maxTokens: 32,
    };
    for await (const chunk of adapter.stream(options)) void chunk;

    const body = captured[0];
    assert.equal(JSON.stringify(body).includes("reasoning_content"), false, "no reasoning_content on the wire");
    const assistant = body.messages.filter((message) => message.role === "assistant");
    assert.equal(assistant.length, 1);
    assert.deepEqual(Object.keys(assistant[0]).sort(), ["content", "role"], "only role and content");
    assert.deepEqual(
      assistant[0].content,
      [
        { type: "thinking", thinking: [{ type: "text", text: "internal" }] },
        { type: "text", text: "answer" },
      ],
      "the thinking chunk is the only place reasoning may travel",
    );
  } finally {
    globalThis.fetch = original;
  }
});

await test("a model without an effort ladder receives no thinking chunks", async () => {
  // Vibe gates the replay on the route taking reasoning input. Codestral has no
  // ladder here, so a thinking block in the history is dropped rather than sent
  // to a model that never declared the chunk type.
  const captured = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    captured.push(JSON.parse(init.body));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: {"id":"x","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
        );
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const adapter = new MistralVibeAdapter(() => ({ apiKey: "test-key", baseURL: "http://127.0.0.1:1/v1" }));
    const options = {
      provider: "mistral-vibe",
      model: "codestral-2508",
      system: "s",
      messages: [
        { role: "user", content: [{ type: "text", text: "one" }] },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "internal" },
            { type: "text", text: "answer" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "two" }] },
      ],
      maxTokens: 32,
    };
    for await (const chunk of adapter.stream(options)) void chunk;
    const assistant = captured[0].messages.filter((message) => message.role === "assistant");
    assert.equal(assistant[0].content, "answer", "no ladder, no thinking chunks");
    assert.equal(JSON.stringify(captured[0]).includes("thinking"), false);
  } finally {
    globalThis.fetch = original;
  }
});

await test("two tool calls in one message never share an id", async () => {
  // Harness tool-call ids share a long prefix (`chatcmpltool…`). Truncating the
  // first nine alphanumerics gave every call in a message the id `chatcmplt`, so
  // the session log refused to load: "assistant/message repeats advertised tool
  // call chatcmplt". Ids must be unique per call and still 9 alphanumerics.
  const captured = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    captured.push({ url: String(url), body: init.body });
    const chunks = [
      '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"chatcmpltool_a","function":{"name":"pwsh","arguments":"{}"}}]}}]}',
      '{"choices":[{"delta":{"tool_calls":[{"index":1,"id":"chatcmpltool_b","function":{"name":"pwsh","arguments":"{}"}}]}}]}',
      '{"choices":[{"delta":{"tool_calls":[{"index":2,"id":"chatcmpltool_c","function":{"name":"pwsh","arguments":"{}"}}]}}]}',
      '{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(`data: ${chunk}\n\n`));
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const adapter = new MistralVibeAdapter(() => ({ apiKey: "k", baseURL: "http://127.0.0.1:1/v1" }));
    const options = {
      provider: "mistral-vibe",
      model: "mistral-large-4",
      system: "s",
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      maxTokens: 16,
    };
    const ids = [];
    for await (const chunk of adapter.stream(options)) {
      // The id rides on the delta; block-start carries only the block type.
      if (chunk.type === "tool-call-delta" && chunk.name !== undefined) ids.push(chunk.id);
    }
    assert.equal(ids.length, 3, "every call reaches the harness");
    assert.equal(new Set(ids).size, 3, "no two calls share an id");
    for (const id of ids) {
      assert.match(id, /^[A-Za-z0-9]{9}$/, `${id} keeps Mistral's id shape`);
      assert.notEqual(id, "chatcmplt", "the shared prefix is not the id");
    }
  } finally {
    globalThis.fetch = original;
  }
});

await test("an in-process request rewriter is asked to relay verbatim", async () => {
  // bili (billion-context) injects reasoning_content into an assistant turn that
  // carries tool calls whenever the model id matches /deepseek/i, and Mistral
  // rejects that field with 422 extra_forbidden. The header below marks the
  // request as a verbatim relay; Mistral itself ignores unknown headers.
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: {"id":"x","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
        );
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const options = {
      provider: "mistral-vibe",
      model: "deepseek-v4-1-flash-1017",
      system: "s",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      maxTokens: 16,
    };
    const on = new MistralVibeAdapter(() => ({ apiKey: "k", baseURL: "http://127.0.0.1:1/v1" }));
    for await (const chunk of on.stream(options)) void chunk;
    assert.equal(seen.at(-1).headers["x-bili-passthrough"], "1", "the relay header is sent");

    const off = new MistralVibeAdapter(() => ({
      apiKey: "k",
      baseURL: "http://127.0.0.1:1/v1",
      bypassRewrite: false,
    }));
    for await (const chunk of off.stream(options)) void chunk;
    assert.equal(
      seen.at(-1).headers["x-bili-passthrough"],
      undefined,
      "the switch removes the header for gateways that reject unknown ones",
    );
  } finally {
    globalThis.fetch = original;
  }
});

await test("account reads prefer the Studio key and fall back to the Vibe Code key", async () => {
  // Mistral issues Studio/API keys and Vibe Code keys separately, and a single-key
  // setup must keep working: the account reader prefers the Studio key, then the
  // route key, and refuses anything that is not printable ASCII.
  const split = new MistralVibeAdapter(() => ({ apiKey: "vibe-key-123", studioApiKey: "studio-key-456" }));
  assert.equal(await split.studioKey(), "studio-key-456", "the Studio key wins when both exist");

  const onlyVibe = new MistralVibeAdapter(() => ({ apiKey: "vibe-key-123" }));
  assert.equal(await onlyVibe.studioKey(), "vibe-key-123", "a single-key setup still reads the account");

  const neither = new MistralVibeAdapter(() => ({}));
  await assert.rejects(
    () => neither.studioKey(),
    (error) => error.code === "MISSING_CREDENTIAL",
    "no key at all must be refused",
  );

  const illegal = new MistralVibeAdapter(() => ({ apiKey: "vibe-key-123", studioApiKey: "line break" }));
  await assert.rejects(
    () => illegal.studioKey(),
    (error) => error.code === "INVALID_REQUEST",
    "a Studio key with whitespace must be refused",
  );
});

await test("an unconfigured route still advertises its catalogue but fails with MISSING_CREDENTIAL", async () => {
  // Root cause of the invisible provider: buildModelCatalog drops every group
  // whose models array is empty, so a route that hides its catalogue before a
  // credential exists disappears from the picker instead of asking for a key.
  const bare = new MistralVibeAdapter(() => ({ apiKeyEnv: "DSH_TEST_ABSENT_KEY", baseURL }));
  const models = await bare.listModels("mistral-vibe");
  assert.equal(models.length, MODEL_CATALOGUE.length);
  assert.deepEqual(
    models.map((model) => model.id),
    MODEL_CATALOGUE.map((entry) => entry.id),
  );
  const prepared = await bare.prepareCall("mistral-vibe", "mistral-large-4");
  let failure;
  try {
    for await (const _chunk of prepared.stream(conversation)) {
      // drain
    }
  } catch (error) {
    failure = error;
  }
  assert.ok(failure !== undefined, "expected a thrown failure");
  assert.equal(failure.code, "MISSING_CREDENTIAL");
  assert.equal(failure.failure.code, "MISSING_CREDENTIAL");
});

await test("401 classifies as AUTH with the trusted failure snapshot", async () => {
  const denied = new MistralVibeAdapter(() => ({ apiKey: "nope", baseURL: `http://127.0.0.1:${port}/v1/unauthorized` }));
  const prepared = await denied.prepareCall("mistral-vibe", "mistral-large-4");
  let failure;
  try {
    for await (const _chunk of prepared.stream(conversation)) {
      // drain
    }
  } catch (error) {
    failure = error;
  }
  assert.ok(failure !== undefined, "expected a thrown failure");
  assert.equal(failure.code, "AUTH");
  assert.equal(failure.failure.code, "AUTH");
  assert.equal(failure.failure.status, 401);
});

await test("a rejected discovery read reports AUTH instead of crashing", async () => {
  // The discovery path calls classifyStatus(status) with no body at all. That
  // used to throw "Cannot read properties of undefined (reading 'length')" and
  // hide the real cause: a key Mistral refuses.
  const stub = {
    settings: () => ({ baseURL: `http://127.0.0.1:${port}/v1/unauthorized`, disabledModels: [], discoveredModels: [] }),
    apiKey: async () => "nope",
    ctx: {},
  };
  let failure;
  try {
    await discoverModels(stub, {});
  } catch (error) {
    failure = error;
  }
  assert.ok(failure !== undefined, "expected a thrown failure");
  assert.notEqual(failure.name, "TypeError", "the error path must not crash on a missing body");
  assert.equal(failure.code, "AUTH");
  assert.equal(failure.failure.status, 401);
});

await test("every settings field is declared volatile so the Settings page lists the route", async () => {
  // dsh-settings describe() drops an entry outright when volatileForm(schema)
  // returns undefined (no field carries meta.volatile). Without a settings
  // namespace the Models page renders neither a card nor an add-provider row,
  // so the route is unusable even after the model picker lists it.
  const fields = Config.dict ?? {};
  for (const key of [
    "displayName",
    "apiKeyEnv",
    "apiKey",
    "baseURL",
    "disabledModels",
    "discoveredModels",
    "studioApiKey",
    "maxRequestBytes",
    "modelsJson",
  ]) {
    assert.ok(fields[key] !== undefined, `missing settings field ${key}`);
    assert.equal(fields[key].meta?.volatile, true, `${key} must be declared volatile`);
  }
});

await test("settings() unwraps volatile config references", async () => {
  const write = Symbol.for("cosmokit.volatile.write");
  const wrap = (value) => ({ get: () => value, [write]: () => {} });
  const adapter = new MistralVibeAdapter(() => ({
    displayName: wrap("Mistral Vibe Test"),
    baseURL: wrap("https://example.test/v1"),
    apiKeyEnv: wrap("MY_MISTRAL_KEY"),
    apiKey: wrap("sk-test-123"),
    disabledModels: wrap(["mistral-nemo"]),
  }));
  const settings = adapter.settings();
  assert.equal(settings.displayName, "Mistral Vibe Test");
  assert.equal(settings.baseURL, "https://example.test/v1");
  assert.equal(settings.apiKeyEnv, "MY_MISTRAL_KEY");
  assert.equal(settings.apiKey, "sk-test-123");
  assert.deepEqual(settings.disabledModels, ["mistral-nemo"]);
});

await test("dsh-settings volatileForm() accepts this schema instead of dropping the entry", async () => {
  // Mirror of dsh-settings' own predicate: describe() returns [] when
  // volatileForm(schema) is undefined, which is what hid the provider from the
  // Settings page. Keep this in lockstep with lib/index.js.
  const volatileForm = (schema) => {
    if (schema.meta?.volatile) return { leaf: true };
    if (schema.type !== "object") return undefined;
    const dict = Object.fromEntries(
      Object.entries(schema.dict ?? {}).flatMap(([key, child]) => {
        const field = volatileForm(child);
        return field === undefined ? [] : [[key, field]];
      }),
    );
    return Object.keys(dict).length === 0 ? undefined : dict;
  };
  const form = volatileForm(Config);
  assert.ok(form !== undefined, "volatileForm must not return undefined");
  assert.deepEqual(Object.keys(form).sort(), [
    "apiKey",
    "apiKeyEnv",
    "authMode",
    "baseURL",
    "bypassRewrite",
    "credentialCommand",
    "disabledModels",
    "discoveredInfo",
    "discoveredModels",
    "displayName",
    "imageKeepBatches",
    "imageMaxBytesKb",
    "imageMaxEdge",
    "maxRequestBytes",
    "modelsJson",
    "offloadSeenImages",
    "oidcAudience",
    "oidcClientId",
    "oidcIssuer",
    "oidcOrganizationId",
    "oidcPort",
    "oidcScope",
    "oidcWorkspaceId",
    "pillVisibility",
    "sendAffinity",
    "studioApiKey",
    "userAgent",
    "vibeAttribution",
    "vibeUserAgent",
  ]);
});

await test("the settings service is read without the inject-gated property", async () => {
  // Cordis throws `cannot get property "settings" without inject` from any fiber
  // that did not declare it. This bundle keeps inject = ["llm"], so the data
  // plane must reach the service through ctx.get(), never ctx.settings.
  const service = { update: async () => {} };

  const viaGet = {
    get: (name) => (name === "settings" ? service : undefined),
    get settings() {
      throw new Error('cannot get property "settings" without inject');
    },
  };
  assert.equal(settingsServiceOf(viaGet), service, "ctx.get must resolve the service");

  const propertyOnly = { settings: service };
  assert.equal(settingsServiceOf(propertyOnly), service, "a property-only host still resolves");

  const gateClosed = {
    get: () => undefined,
    get settings() {
      throw new Error('cannot get property "settings" without inject');
    },
  };
  assert.equal(settingsServiceOf(gateClosed), undefined, "a refused property getter is swallowed");
  assert.equal(settingsServiceOf(undefined), undefined);
});

await test("model discovery answers from the curated catalogue without a key", async () => {
  // Ids the stubbed models.dev lobe actually carries.
  const hidden = "mistral-large-4";
  const visible = "deepseek-v4-1-flash-1017";
  const adapter = {
    settings: () => ({
      displayName: "Mistral Vibe",
      apiKeyEnv: "MISTRAL_API_KEY",
      baseURL: "https://api.mistral.ai/v1",
      disabledModels: [hidden],
    }),
    apiKey: async () => {
      const error = new Error("no credential");
      error.code = "MISSING_CREDENTIAL";
      throw error;
    },
  };

  // The catalogue is models.dev's, so it needs no credential at all and asks the
  // endpoint nothing. The rows still carry the hidden/visible flags the page
  // renders, and every name comes from models.dev rather than a bare id.
  const endpointCalls = captured.requests.filter((entry) => String(entry.url).startsWith("/v1/models")).length;
  const rows = await discoverModels(adapter, {});
  assert.equal(discoverySource(), "models.dev", "the catalogue came from models.dev");
  assert.equal(
    captured.requests.filter((entry) => String(entry.url).startsWith("/v1/models")).length,
    endpointCalls,
    "no /v1/models request was made",
  );
  assert.ok(rows.length > 0, "a keyless page still lists models");
  assert.equal(rows.every((row) => row.discovered === true), true, "every row is the catalogue's own");
  for (const row of rows) {
    assert.equal(typeof row.name, "string", `${row.id} has a display name`);
    assert.ok(row.name.length > 0, `${row.id} is not nameless`);
    assert.ok(Array.isArray(row.inputModalities) && row.inputModalities.length > 0, `${row.id} states its modalities`);
  }
  assert.equal(rows.find((row) => row.id === hidden).disabled, true);
  assert.equal(rows.find((row) => row.id === visible).disabled, false);
  assert.equal(
    rows.some((row) => row.id === "mistral-large-5"),
    false,
    "a deprecated id is dropped, because the turn would fail",
  );
});

await test("the generated catalogue matches models.dev for the ids it ships", async () => {
  // Guards the other half of the "outdated list" bug: a model Mistral serves has
  // to be in the catalogue with its real limits, vision flag and effort ladder.
  const byId = new Map(MODEL_CATALOGUE.map((entry) => [entry.id, entry]));
  for (const id of [
    "mistral-5-flash",
    "mistral-5-nano",
    "zai-glm-5-4",
    "deepseek-v4-1-flash-1017",
    "mistral-large-4",
    "zai-glm-5-3",
  ]) {
    assert.ok(byId.has(id), `catalogue is missing ${id}`);
  }
  for (const id of ["mistral-5-flash", "mistral-5-nano"]) {
    const entry = byId.get(id);
    assert.equal(entry.contextWindow, 1048576);
    assert.equal(entry.maxTokens, 256000);
    assert.equal(entry.image, true);
    assert.equal(entry.beta, true);
    assert.deepEqual(entry.levels, ["low", "high", "max"]);
    assert.deepEqual(entry.wire, { low: "low", high: "high", max: "max" });
  }
  assert.equal(byId.get("zai-glm-5-4").contextWindow, 1048576);
  assert.deepEqual(byId.get("mistral-large-4").levels, ["low", "medium", "high"]);
  assert.equal(byId.get("mistral-large-4").image, true);
  assert.deepEqual(byId.get("deepseek-v4-1-flash-1017").levels, ["off", "low", "high", "max"]);
  assert.equal(byId.get("deepseek-v4-1-flash-1017").wire.off, "none");
  assert.equal(byId.get("deepseek-v4-1-flash-1017").contextWindow, 1048576);
  // Deprecated ids must not linger: they are the reason the list looked stale.
  assert.equal(byId.has("devstral-2512"), false, "a deprecated id must be dropped");
  assert.equal(byId.has("mistral-medium-2604"), false, "a newly deprecated id must be dropped");
  assert.equal(byId.has("codestral-2508"), false, "a newly deprecated id must be dropped");
  assert.equal(byId.has("mistral-embed"), false, "an embedding endpoint is not a chat model");
  // An alias id is not its own row: it redirects to the dated model it names.
  assert.equal(byId.has("mistral-medium-latest"), false, "an alias must not get its own row");
  assert.equal(byId.has("mistral-large-latest"), false, "a canonical alias must not get its own row");
  assert.equal(RETIRED_MODEL_IDS["mistral-large-latest"], "mistral-large-4");
});

await test("a stored alias id borrows the dated model's metadata and echoes its own id", async () => {
  // models.dev lists mistral-small-latest beside mistral-small-2603 and the
  // catalogue ships one row (the dated one). A session that already selected the
  // alias must keep working: it resolves to the dated entry's limits, but the id
  // stays the one that was asked for, because the registry rejects an adapter
  // that echoes a different id (INVALID_MODEL_INFO).
  const prepared = await adapter.prepareCall("mistral-vibe", "mistral-small-latest");
  assert.equal(prepared.model.id, "mistral-small-latest", "the requested id is echoed");
  assert.equal(prepared.model.name, "Mistral Small 4");
  assert.equal(prepared.model.context.contextWindow, 262144);
  assert.deepEqual(prepared.model.reasoning.efforts.map((effort) => effort.id), ["off", "high"]);
  const resolved = await adapter.resolveModel("mistral-vibe", "ministral-3b-latest");
  assert.equal(resolved.id, "ministral-3b-latest");
  assert.equal(resolved.name, "Ministral 3 3B", "metadata comes from the dated entry");
  assert.equal(resolved.reasoning, undefined, "ministral-3b is not a reasoning model");
  const large = await adapter.resolveModel("mistral-vibe", "mistral-large-latest");
  assert.equal(large.id, "mistral-large-latest", "a canonical alias keeps the requested id");
  assert.equal(large.name, "Mistral Large 4", "a canonical alias uses the canonical model metadata");
});

await test("a model Mistral added after this bundle is discovered, stays listed and resolves", async () => {
  // The bug: the page reloads /mistral-vibe/config right after a fetch, and that
  // repaint used to answer only from MODEL_CATALOGUE, so every discovered row
  // vanished. A released model has to survive the repaint and be usable.
  const server = createServer((request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          data: [
            {
              id: "mistral-large-5",
              name: "Mistral Large 5",
              max_context_length: 524288,
              capabilities: { vision: true, reasoning: true },
            },
            { id: "mistral-large-4", name: "Mistral Large 4", max_context_length: 1048576 },
          ],
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const config = { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "sk-test", disabledModels: [] };
  const adapter = new MistralVibeAdapter(() => config);

  try {
    const rows = await discoverModels(adapter, {});
    assert.equal(rows[0].id, "mistral-large-5", "a newly released model sorts ahead of the catalogue");
    assert.equal(rows[0].discovered, true);
    assert.equal(rows[0].contextWindow, 524288);
    assert.equal(rows[0].reasoning, true);
    // The ladder is models.dev's, not invented: `none` becomes `off`.
    assert.deepEqual(rows[0].levels, ["off", "high"], "models.dev supplies the effort ladder");

    // Spread copies own fields only; the adapter methods live on the prototype.
    const withOverrides = (overrides) =>
      Object.assign(Object.create(Object.getPrototypeOf(adapter)), adapter, overrides);

    // The repaint path: no credential, so only the catalogue plus what the route
    // remembered can answer.
    const noKey = async () => {
      const error = new Error("no credential");
      error.code = "MISSING_CREDENTIAL";
      throw error;
    };
    // Persisted metadata: a row saved by an earlier fetch, unknown to this
    // process, must still render with its name, limits and modality.
    const fromRow = {
      ...adapter.settings(),
      apiKey: undefined,
      discoveredModels: ["mistral-large-9"],
      discoveredInfo: JSON.stringify({
        "mistral-large-9": {
          name: "Mistral Large 9",
          contextWindow: 999424,
          maxTokens: 8192,
          vision: true,
          reasoning: true,
        },
      }),
    };
    const restored = await discoverModels(withOverrides({ apiKey: noKey, settings: () => fromRow }), {});
    const saved = restored.find((row) => row.id === "mistral-large-9");
    assert.equal(saved.name, "Mistral Large 9", "the saved display name survives a restart");
    assert.equal(saved.contextWindow, 999424, "the saved window survives a restart");
    assert.deepEqual(
    saved.inputModalities,
    ["text", "image", "pdf"],
    "the saved modality list survives a restart, every entry of it",
  );
    assert.equal(saved.reasoning, true);

    const repainted = await discoverModels(withOverrides({ apiKey: noKey }), {});
    assert.equal(repainted[0].id, "mistral-large-5", "the discovered row survives the repaint");
    assert.equal(repainted[0].discovered, true);

    const persisted = withOverrides({
      settings: () => ({ ...adapter.settings(), discoveredModels: ["mistral-large-5"] }),
    });
    const resolved = await persisted.resolveModel("mistral-vibe", "mistral-large-5");
    assert.equal(resolved.id, "mistral-large-5");
    assert.equal(resolved.context.contextWindow, 524288);
    // models.dev knows this id, so the row carries a real ladder and the chat
    // picker offers exactly those levels.
    assert.deepEqual(
      resolved.reasoning.efforts.map((effort) => effort.id),
      ["off", "high"],
      "the persisted ladder survives a restart",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await test("images are advertised only when the route can read attachment bytes", async () => {
  const bare = await adapter.resolveModel("mistral-vibe", "mistral-large-4");
  assert.equal(bare.name, "Mistral Large 4");
  assert.deepEqual(
    bare.inputModalities,
    ["text"],
    "without an attachments service the route stays text only",
  );

  const withService = Object.assign(Object.create(Object.getPrototypeOf(adapter)), adapter, {
    ctx: {
      get: (name) => (name === "attachments" ? { readImageRequest: async () => ({}) } : undefined),
    },
  });
  const capable = await withService.resolveModel("mistral-vibe", "mistral-large-4");
  assert.deepEqual(capable.inputModalities, ["text", "image"]);

  // A model that cannot take attachments never gains the modality.
  // zai-glm-5-3 is one of the few live ids models.dev reports without attachment support.
  const textOnly = await withService.resolveModel("mistral-vibe", "zai-glm-5-3");
  assert.deepEqual(textOnly.inputModalities, ["text"]);
});

await test("an image block becomes an image_url part", async () => {
  const reading = Object.assign(Object.create(Object.getPrototypeOf(adapter)), adapter, {
    ctx: {
      get: (name) =>
        name === "attachments"
          ? {
              readImageRequest: async (ref) => ({
                data: Uint8Array.from([1, 2, 3]),
                mediaType: "image/png",
              }),
            }
          : undefined,
    },
  });
  const prepared = await reading.prepareCall("mistral-vibe", "mistral-large-4");
  for await (const _chunk of prepared.stream({
    ...conversation,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", attachment: { attachmentId: "a1", mediaType: "image/png", bytes: 3, width: 8, height: 8 } },
        ],
      },
    ],
  })) {
    // drain
  }
  const sent = captured.requests.at(-1).body.messages;
  // A system message is unshifted first, so the user turn is the last one.
  assert.deepEqual(sent.at(-1).content, [
    { type: "text", text: "look" },
    { type: "image_url", image_url: "data:image/png;base64,AQID" },
  ]);

  // An unreadable image degrades to a placeholder instead of failing the turn.
  const broken = Object.assign(Object.create(Object.getPrototypeOf(adapter)), adapter, {
    ctx: {
      get: (name) =>
        name === "attachments"
          ? { readImageRequest: async () => { throw new Error("scope denied"); } }
          : undefined,
    },
  });
  const preparedBroken = await broken.prepareCall("mistral-vibe", "mistral-large-4");
  for await (const _chunk of preparedBroken.stream({
    ...conversation,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", attachment: { attachmentId: "a1", mediaType: "image/png", bytes: 3, width: 8, height: 8 } },
        ],
      },
    ],
  })) {
    // drain
  }
  const degraded = captured.requests.at(-1).body.messages.at(-1).content;
  assert.equal(typeof degraded, "string", "a text-only message stays a plain string");
  assert.match(degraded, /image could not be read: scope denied/);
});

await test("a reply whose last block never closes still yields bare stream chunks", async () => {
  const plain = new MistralVibeAdapter(() => ({ apiKey: "test-key", baseURL: `${baseURL}/plain` }));
  const prepared = await plain.prepareCall("mistral-vibe", "mistral-large-4");
  const chunks = [];
  for await (const chunk of prepared.stream({ ...conversation, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })) {
    chunks.push(chunk);
  }

  const allowed = new Set([
    "block-start",
    "text-delta",
    "reasoning-delta",
    "tool-call-delta",
    "block-end",
    "usage",
    "finish",
  ]);
  for (const chunk of chunks) {
    assert.ok(
      chunk !== null && typeof chunk === "object" && allowed.has(chunk.type),
      `every yielded chunk is a stream chunk, got ${JSON.stringify(chunk)}`,
    );
  }

  const textEnd = chunks.filter((chunk) => chunk.type === "block-end" && chunk.block.type === "text");
  assert.equal(textEnd.length, 1, "the trailing text block is closed exactly once");
  assert.equal(textEnd[0].block.text, "Hi! 👋 I'm here.");
  assert.equal(chunks.at(-1).type, "finish");
  assert.equal(chunks.at(-1).reason.kind, "stop");
  const usageChunk = chunks.find((chunk) => chunk.type === "usage");
  assert.deepEqual(usageChunk.usage, { inputTokens: 5, outputTokens: 4, totalTokens: 9 });
});

await test("rate-limit headers are captured and an exhausted budget refuses early", async () => {
  const headers = new Map([
    ["ratelimit-limit", "100"],
    ["ratelimit-remaining", "0"],
    ["ratelimit-reset", "30"],
    ["x-ratelimit-limit-tokens", "500000"],
    ["x-ratelimit-remaining-tokens", "1234"],
    ["x-ratelimit-reset-tokens", "12"],
    ["retry-after", "7"],
  ]);
  // Counters belong to a credential, so every reading is filed under one.
  const bucket = credentialBucket("test-key");
  const reading = captureLimits(headers, "chat", bucket);
  assert.equal(reading.rpm.limit, 100);
  assert.equal(reading.rpm.remaining, 0);
  assert.equal(reading.tpm.remaining, 1234);
  assert.equal(reading.retryAfterSeconds, 7);
  assert.equal(reading.source, "chat");
  assert.equal(typeof reading.at, "string", "the reading carries a timestamp");

  const snapshot = limitSnapshot(bucket);
  assert.equal(snapshot.rpm.remaining, 0);
  assert.equal(snapshot.tpm.limit, 500000);

  // The budget says "wait", so a call must fail before any request is sent.
  const adapter = new MistralVibeAdapter(() => ({ apiKey: "test-key", baseURL }));
  await assert.rejects(
    async () => {
      for await (const chunk of adapter.stream({ ...conversation, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })) {
        void chunk;
      }
    },
    (error) => {
      assert.equal(error.code, "RATE_LIMIT");
      assert.ok(
        typeof error.failure.retryAfterSeconds === "number" && error.failure.retryAfterSeconds >= 7,
        "the refusal carries the wait Mistral asked for",
      );
      return true;
    },
  );

  // A second key is a second set of counters: exhausting one must not strand the
  // other. This is the bug a single shared reading had -- an exhausted Studio
  // budget refused Vibe turns until the window reset.
  assert.equal(credentialBucket("other-key").includes("other-key"), false, "the bucket never holds the key");
  assert.equal(limitSnapshot(credentialBucket("other-key")).rpm.remaining, undefined, "a fresh key has no reading");
  const twin = new MistralVibeAdapter(() => ({ apiKey: "other-key", baseURL }));
  const twinPrepared = await twin.prepareCall("mistral-vibe", "mistral-large-4");
  let twinFinishes = 0;
  for await (const chunk of twinPrepared.stream({ ...conversation, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })) {
    if (chunk.type === "finish") twinFinishes += 1;
  }
  assert.equal(twinFinishes, 1, "an exhausted reading for one key does not refuse another");

  // A refilled budget must not block anything.
  captureLimits(new Map([["ratelimit-limit", "100"], ["ratelimit-remaining", "99"], ["ratelimit-reset", "30"]]), "models", bucket);
  const plain = new MistralVibeAdapter(() => ({ apiKey: "test-key", baseURL: `${baseURL}/plain` }));
  const prepared = await plain.prepareCall("mistral-vibe", "mistral-large-4");
  let seen = 0;
  for await (const chunk of prepared.stream({ ...conversation, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })) {
    if (chunk.type === "finish") seen += 1;
  }
  assert.equal(seen, 1, "a healthy budget still streams");
});

await test("a duration reset is understood and a stale reading stops refusing", async () => {
  // Mistral sends no ratelimit-* header today, but a proxy in front of it can, and
  // the shapes that matter are the ones that would pin a refusal in place.
  const durationBucket = credentialBucket("duration-key");
  const reading = captureLimits(
    new Map([
      ["ratelimit-limit", "60"],
      ["ratelimit-remaining", "0"],
      ["ratelimit-reset", "6m0s"],
    ]),
    "chat",
    durationBucket,
  );
  assert.equal(reading.rpm.remaining, 0);
  assert.ok(
    reading.rpm.resetAt > Date.now() + 5 * 60 * 1000 && reading.rpm.resetAt <= Date.now() + 6 * 60 * 1000,
    "6m0s is read as six minutes, not as NaN",
  );

  // A zeroed budget with no readable reset would refuse every call forever: a
  // refused call never sends the request that would refresh the reading.
  const blind = credentialBucket("blind-key");
  captureLimits(new Map([["ratelimit-remaining", "0"]]), "chat", blind);
  assert.equal(limitSnapshot(blind).rpm.remaining, 0);

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 11 * 60 * 1000;
    assert.equal(limitSnapshot(blind).rpm.remaining, undefined, "a reading older than ten minutes is not evidence");
  } finally {
    Date.now = realNow;
  }
});

await test("a spent allowance names the bucket that ran out", async () => {
  const adapter = new MistralVibeAdapter(() => ({ apiKey: "blocked-key", baseURL: `${baseURL}/blocked` }));
  const prepared = await adapter.prepareCall("mistral-vibe", "mistral-large-4");
  await assert.rejects(
    async () => {
      for await (const chunk of prepared.stream({
        ...conversation,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      })) {
        void chunk;
      }
    },
    (error) => {
      assert.equal(error.code, "QUOTA_EXCEEDED");
      assert.match(error.message, /Vibe budget exhausted\./, "Mistral's own sentence survives");
      assert.match(error.message, /Vibe Code allowance/, "the message names the allowance");
      assert.match(error.message, /billing\/budget/, "and where to read the reset");
      // The refusal is also the only place the bucket is named, so it is recorded
      // and the pill stops guessing from the credential.
      assert.equal(allowanceOf({ credentialCommand: "" }), "vibe", "the refusal teaches the pill");
      return true;
    },
  );
  rememberAllowance(undefined);
});

await test("a refusal from a lane in front of Mistral is not blamed on Mistral", async () => {
  const adapter = new MistralVibeAdapter(() => ({ apiKey: "lane-key", baseURL: `${baseURL}/lane` }));
  const prepared = await adapter.prepareCall("mistral-vibe", "mistral-large-4");
  await assert.rejects(
    async () => {
      for await (const chunk of prepared.stream({
        ...conversation,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      })) {
        void chunk;
      }
    },
    (error) => {
      assert.equal(error.code, "UPSTREAM_REFUSED", "the failure names the lane, not the provider");
      assert.match(error.message, /dsh_compaction_refused/, "the lane's own code survives");
      assert.match(error.message, /bili owns compression/, "and so does its sentence");
      assert.doesNotMatch(error.message, /Mistral rejected the request/, "Mistral is not blamed for it");
      return true;
    },
  );
});

await test("a credential command decides what this route authenticates as", async () => {
  // Mistral separates a Vibe session credential from an API key server-side; the
  // model id cannot be the signal, because mistral-vibe-cli-latest is an alias of
  // mistral-medium-latest and both bill as mistral-medium-3-5. So the only lever
  // is which bearer goes out, and a command is how one reaches the wire.
  const minted = credentialFromCommand("print-a-token", () => "  minted-session-token  \nignored\n");
  assert.equal(minted, "minted-session-token", "the first non-empty line, trimmed");

  // Cached for a minute: a keyring read or a login call on every request is worse.
  let calls = 0;
  const counted = (command) => {
    calls += 1;
    return `token-${calls}`;
  };
  const first = credentialFromCommand("cache-probe", counted);
  const second = credentialFromCommand("cache-probe", counted);
  assert.equal(first, "token-1");
  assert.equal(second, "token-1", "the cached value is reused");
  assert.equal(calls, 1, "the command ran once");

  // A failing command falls back to the stored key rather than failing the turn.
  assert.equal(credentialFromCommand("boom", () => { throw new Error("no such binary"); }), undefined);
  // Junk that cannot be a header value is ignored, not sent.
  assert.equal(credentialFromCommand("junk", () => "two words"), undefined);
  assert.equal(credentialFromCommand("", () => "never"), undefined);
});

await test("a body too large for the gateway is trimmed from the oldest turn", async () => {
  // Measured against Mistral: a 3.1 MB body answered 200 in 17.8 s, a 5.3 MB
  // body answered 503 {"code":"3800"} after 38 s. /v1/models publishes no byte
  // limit, so the route keeps its own and drops history to honour it.
  const filler = "lorem ipsum dolor sit amet ".repeat(20);
  const messages = [{ role: "system", content: "be brief" }];
  for (let index = 0; index < 400; index += 1) {
    messages.push({ role: "user", content: `turn ${index} ${filler}` });
    messages.push({
      role: "assistant",
      content: "working",
      tool_calls: [{ id: `call_${index}`, type: "function", function: { name: "read", arguments: '{"path":"a"}' } }],
    });
    messages.push({ role: "tool", tool_call_id: `call_${index}`, name: "read", content: filler });
  }
  const last = { role: "user", content: "the newest instruction" };
  messages.push(last);

  const budget = 200000;
  assert.ok(Buffer.byteLength(JSON.stringify(messages)) > budget, "the fixture has to exceed the budget");
  const { messages: kept, dropped } = trimToByteBudget(messages, budget);

  assert.ok(dropped > 0, "something had to be dropped");
  assert.ok(Buffer.byteLength(JSON.stringify(kept)) <= budget, "the result fits the budget");
  assert.deepEqual(kept[0], { role: "system", content: "be brief" }, "the system prompt survives");
  assert.deepEqual(kept[kept.length - 1], last, "the newest instruction survives");

  // Every retained tool result still has its call: an orphan is invalid.
  const advertised = new Set();
  for (const message of kept) {
    if (message.role === "assistant") for (const call of message.tool_calls ?? []) advertised.add(call.id);
    if (message.role === "tool") assert.ok(advertised.has(message.tool_call_id), `orphaned result ${message.tool_call_id}`);
  }
  // A body already inside the budget is returned untouched.
  const small = [{ role: "user", content: "hi" }];
  assert.equal(trimToByteBudget(small, budget).dropped, 0);
  assert.equal(trimToByteBudget(small, budget).messages, small);
});

await test("the wire sanitiser drops every field Mistral does not declare", async () => {
  // Mistral validates message shapes strictly: an undeclared key is a 422 with
  // extra_forbidden. This is the last gate before JSON.stringify, so it must
  // hold even when a projection upstream widens a turn.
  const toolCalls = [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }];
  const out = sanitizeMessages([
    { role: "system", content: "s", cache_control: { type: "ephemeral" } },
    { role: "user", content: "u", name: "someone" },
    { role: "assistant", content: "answer", reasoning_content: "", extra: 1 },
    { role: "assistant", content: "", reasoning_content: "" },
    { role: "assistant", content: "", tool_calls: toolCalls, reasoning_content: "" },
    { role: "tool", tool_call_id: "c1", content: "ok", reasoning_content: "" },
    null,
  ]);
  assert.deepEqual(out, [
    { role: "system", content: "s" },
    { role: "user", content: "u" },
    { role: "assistant", content: "answer" },
    { role: "assistant", content: "", tool_calls: toolCalls },
    { role: "tool", tool_call_id: "c1", content: "ok" },
  ]);
  assert.equal(JSON.stringify(out).includes("reasoning_content"), false, "no reasoning_content survives");
});

await test("a body leaves without a field Mistral does not declare", async () => {
  // The message projection already rebuilds every entry, so this guards the
  // serialised body: a history composed elsewhere (a fork, an import, another
  // provider's cache) must not be able to cost the whole turn with a 422.
  const body = JSON.stringify({
    model: "mistral-large-4",
    messages: [
      // The shape that slipped through a comma-anchored pattern: the field is
      // the *first* key of the object, so no preceding comma exists to match.
      { reasoning_content: "", role: "assistant", content: "" },
      { role: "assistant", content: "a", reasoning_content: "" },
      { role: "assistant", content: "b", reasoning_content: "quoted \"x\" and \\ slashes" },
      { role: "assistant", content: "c", cache_control: { type: "ephemeral" } },
      { role: "assistant", content: "d", reasoning: ["low"], reasoning_content: null },
      { role: "tool", tool_call_id: "abc", content: "ok" },
    ],
  });
  const clean = stripWireFields(body);
  for (const field of ["reasoning_content", "cache_control", '"reasoning"']) {
    assert.equal(clean.includes(field), false, `${field} must not survive serialisation`);
  }
  const parsed = JSON.parse(clean);
  assert.deepEqual(
    parsed.messages.map((message) => Object.keys(message).sort()),
    [
      ["content", "role"],
      ["content", "role"],
      ["content", "role"],
      ["content", "role"],
      ["content", "role"],
      ["content", "role", "tool_call_id"],
    ],
    "only declared keys remain",
  );
  assert.equal(parsed.messages[2].content, "b", "a neighbouring value is untouched");
});

await test("a forked session's stray reasoning_content and string content reach the wire clean", async () => {
  // A long or forked conversation can hand the adapter assistant turns that
  // still carry a reasoning_content key and, from older sessions, a plain
  // string content. Neither may be resent as-is.
  const captured = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    captured.push(JSON.parse(init.body));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: {"id":"x","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
        );
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const adapter = new MistralVibeAdapter(() => ({ apiKey: "test-key", baseURL: "http://127.0.0.1:1/v1" }));
    const options = {
      provider: "mistral-vibe",
      model: "deepseek-v4-1-flash-1017",
      system: "s",
      messages: [
        { role: "user", content: [{ type: "text", text: "one" }] },
        { role: "assistant", content: "plain string answer", reasoning_content: "" },
        { role: "user", content: [{ type: "text", text: "two" }] },
        { role: "assistant", content: [{ type: "text", text: "block answer" }], reasoning_content: "" },
        { role: "user", content: [{ type: "text", text: "three" }] },
      ],
      maxTokens: 32,
    };
    for await (const chunk of adapter.stream(options)) void chunk;

    const body = captured[0];
    assert.equal(JSON.stringify(body).includes("reasoning_content"), false, "no reasoning_content on the wire");
    const assistant = body.messages.filter((message) => message.role === "assistant");
    assert.equal(assistant.length, 2, "a string-content turn is replayed, not dropped");
    for (const turn of assistant) {
      assert.deepEqual(Object.keys(turn).sort(), ["content", "role"], "assistant turns carry only role and content");
    }
    assert.equal(assistant[0].content, "plain string answer");
    assert.equal(assistant[1].content, "block answer");
  } finally {
    globalThis.fetch = original;
  }
});

await test("discovery lists one row per model, not one per alias", async () => {
  // `/v1/models` returns 64 rows for a handful of models: every alias is its own
  // row (codestral-2508 / codestral-latest / mistral-code-latest /
  // mistral-code-fim-latest are one model), each carrying the whole `aliases`
  // array, and `type` is "base" for all of them. The picker listed the API rows
  // verbatim, so one model showed up four times.
  const row = (id, aliases, capabilities = {}) => ({
    id,
    name: id,
    aliases,
    max_context_length: 256000,
    capabilities: { completion_chat: true, vision: false, reasoning: false, ...capabilities },
  });
  const payload = {
    data: [
      row("codestral-2508", ["codestral-latest", "mistral-code-latest", "mistral-code-fim-latest"]),
      row("codestral-latest", ["codestral-2508", "mistral-code-latest", "mistral-code-fim-latest"]),
      row("mistral-code-latest", ["codestral-2508", "codestral-latest", "mistral-code-fim-latest"]),
      row("mistral-code-fim-latest", ["codestral-2508", "codestral-latest", "mistral-code-latest"]),
      // A model the bundle has never heard of: one entry, under the id the API
      // answered first.
      row("glm-5-2", ["zai-glm-5-2"], { reasoning: true, vision: true }),
      row("zai-glm-5-2", ["glm-5-2"], { reasoning: true, vision: true }),
      // Rows that cannot answer a chat turn.
      row("codestral-embed", ["codestral-embed-2505"], { completion_chat: false }),
      row("mistral-ocr-2512", ["mistral-ocr-3"], { completion_chat: false, ocr: true }),
      row("voxtral-mini-tts-3", [], { completion_chat: false, audio_speech: true }),
      // Already in the shipped catalogue: served by that row, so the alias is
      // not listed a second time.
      row("mistral-large-4-0", ["mistral-large-4"]),
    ],
  };
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const adapter = {
      // A gateway, not a Mistral host: a Mistral host reads models.dev now, and
      // this test is about how the endpoint's own answer is de-aliased.
      settings: () => ({ baseURL: "https://gateway.example.test/v1", disabledModels: [] }),
      apiKey: async () => "test-key",
    };
    const rows = await discoverModels(adapter, {});
    const discovered = rows.filter((entry) => entry.discovered === true);
    // The merged list is cumulative: rows another test already remembered are
    // part of the answer, so only this payload's model is asserted here.
    assert.ok(
      discovered.some((entry) => entry.id === "glm-5-2"),
      "the unseen chat model is added",
    );
    const glm = discovered.find((entry) => entry.id === "glm-5-2");
    assert.equal(glm.reasoning, true, "the API's reasoning flag survives");
    assert.deepEqual(glm.inputModalities, ["text", "image"], "so does its vision flag");
    assert.equal(
      discovered.filter((entry) => entry.id === "glm-5-2").length,
      1,
      "a model is listed once even after several fetches",
    );
    assert.equal(
      rows.filter((entry) => /embed|ocr|tts|transcribe|moderation/.test(entry.id)).length,
      0,
      "non-chat rows never reach the picker",
    );
    const ids = rows.map((entry) => entry.id);
    assert.equal(new Set(ids).size, ids.length, "no id is listed twice");
    const names = rows.map((entry) => entry.name);
    assert.equal(new Set(names).size, names.length, "no model is listed twice under one name");
  } finally {
    globalThis.fetch = original;
  }
});



await test("the discover reply reports counts, not sentences", async () => {
  // The page answers inside the Refresh button, so the wire carries what it needs
  // to count ("added", "source", "persisted") and no prose of its own.
  const hostSource = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(hostSource, /notice: hasCredential/, "no sentence is built for the page");
  assert.doesNotMatch(hostSource, /reported no models beyond this list/, "and none is left behind");
  assert.match(hostSource, /\n      added,\n/, "the ids that arrived are on the wire");
});

await test("stored discovered ids are pruned of non-chat families on read", async () => {
  // The first fetch stored 64 raw API ids, embedding and OCR rows included, and
  // the page rendered every one of them. A read now drops the families that
  // cannot chat before the picker ever sees them.
  assert.equal(isChatModelId("mistral-large-4"), true);
  assert.equal(isChatModelId("codestral-embed"), false);
  assert.equal(isChatModelId("mistral-ocr-3"), false);
  assert.equal(isChatModelId("voxtral-mini-tts-3"), false);
  assert.equal(isChatModelId("mistral-moderation-2603"), false);

  const adapter = {
    settings: () => ({
      // A gateway again: a Mistral host answers from models.dev instead of the
      // stored ids, which is a different read.
      baseURL: "https://gateway.example.test/v1",
      disabledModels: [],
      discoveredModels: ["glm-5-2", "codestral-embed", "mistral-ocr-3", "voxtral-mini-raw"],
    }),
    apiKey: async () => {
      const error = new Error("no credential");
      error.code = "MISSING_CREDENTIAL";
      throw error;
    },
  };
  const rows = await discoverModels(adapter, {});
  const ids = rows.map((row) => row.id);
  assert.ok(ids.includes("glm-5-2"), "a stored chat model still resolves without a key");
  assert.equal(ids.some((id) => /embed|ocr|tts|transcribe|moderation/.test(id)), false, "the junk is gone");
});

await test("models.dev records are read field by field, not by id guesses", async () => {
  // `type` is the only honest "this is not a chat model" signal, `modalities.input`
  // is the only honest vision signal (`attachment` is also true for pdf/audio),
  // and the ladder is whatever `reasoning_options` lists.
  const facts = modelsDevFacts({
    type: "embedding",
    modalities: { input: ["text"] },
    limit: { context: 8000, output: 3072 },
  });
  assert.equal(facts.chat, false, "an embedding record is not chattable");

  const audio = modelsDevFacts({
    name: "Audio Only",
    attachment: true,
    modalities: { input: ["text", "audio", "pdf"] },
    limit: { context: 32768, output: 32000 },
  });
  assert.equal(audio.chat, true);
  assert.equal(audio.vision, false, "attachment alone does not mean image input");
  assert.deepEqual(audio.modalities, ["text", "audio", "pdf"], "the whole list is carried, not a flag");

  const vision = modelsDevFacts({
    name: "Vision",
    modalities: { input: ["text", "image"] },
    limit: { context: 262144 },
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["none", "high", "max"] }],
  });
  assert.equal(vision.vision, true);
  assert.deepEqual(vision.levels, ["off", "high", "max"], "none maps to off");

  const silent = modelsDevFacts({ reasoning: true });
  assert.equal(silent.levels, undefined, "no published ladder means no ladder");

  // And discovery honours it end to end.
  const local = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (request.url !== "/v1/models") {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          data: [
            { id: "mistral-large-9", name: "mistral-large-9", max_context_length: 999424, capabilities: { completion_chat: true, vision: true, reasoning: true } },
            { id: "voxtral-mini-tts-99", name: "Voxtral Mini TTS", capabilities: { completion_chat: true } },
            { id: "mistral-audio-only-99", name: "Audio Only", max_context_length: 32768, capabilities: { completion_chat: true, vision: true } },
          ],
        }),
      );
    });
  });
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve));
  const { port: localPort } = local.address();
  const adapter = new MistralVibeAdapter(() => ({
    baseURL: `http://127.0.0.1:${localPort}/v1`,
    apiKey: "sk-test",
    disabledModels: [],
  }));

  try {
    const rows = await discoverModels(adapter, {});
    const ids = rows.map((row) => row.id);
    assert.equal(ids.includes("voxtral-mini-tts-99"), false, "a speech record never reaches the picker");
    const large = rows.find((row) => row.id === "mistral-large-9");
    assert.deepEqual(large.levels, ["off", "high", "max"], "the ladder comes from models.dev");
    assert.equal(large.contextWindow, 999424);
    assert.deepEqual(
      large.inputModalities,
      ["text", "image", "pdf"],
      "every modality models.dev lists for it reaches the picker",
    );
    const audio = rows.find((row) => row.id === "mistral-audio-only-99");
    // The API row claimed vision; models.dev is the curated record for the
    // provider and says this one takes text, audio and pdf. The list wins, and
    // the row now advertises all three instead of a vision boolean.
    assert.deepEqual(audio.inputModalities, ["text", "audio", "pdf"], "the modality list replaces the vision flag");
  } finally {
    await new Promise((resolve) => local.close(resolve));
  }
});

await test("one fetch is enough: the stored list serves the page and the picker", async () => {
  // The complaint this locks down: the page showed the hardcoded catalogue and
  // needed another fetch to see the models Mistral had already reported. One
  // stored list must answer for both the page and the chat picker, with no
  // network call, and a hidden id must stay hidden in both.
  const stored = [
    {
      id: "mistral-large-5",
      name: "Mistral Large 5",
      contextWindow: 524288,
      maxTokens: 65536,
      inputModalities: ["text"],
      reasoning: true,
      levels: ["off", "high"],
      discovered: true,
    },
    {
      id: "mistral-large-4",
      name: "Mistral Large 4",
      contextWindow: 1048576,
      maxTokens: 262144,
      inputModalities: ["text", "image"],
      reasoning: true,
      levels: ["low", "medium", "high"],
      discovered: false,
    },
  ];
  const settings = () => ({
    baseURL: "https://api.mistral.ai/v1",
    disabledModels: ["mistral-large-4"],
    modelsJson: JSON.stringify(stored),
  });
  const offline = new MistralVibeAdapter(settings);
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("the suite must not reach the network here");
  };
  try {
    const picker = await offline.listModels("mistral-vibe");
    assert.deepEqual(
      picker.map((entry) => entry.id),
      ["mistral-large-5"],
      "the picker reads the store, minus the hidden id",
    );
    const page = await discoverModels({ settings, apiKey: async () => {
      const missing = new Error("no credential");
      missing.code = "MISSING_CREDENTIAL";
      throw missing;
    } }, {});
    // The page read is the catalogue, which is models.dev's; what must not happen
    // is a request to Mistral for the list.
    assert.equal(page.length > 0, true, "the page lists models without a key");
    assert.equal(
      page.find((row) => row.id === "mistral-large-4")?.disabled,
      true,
      "a hidden row keeps its state on the page, so it can be restored",
    );
    assert.equal(calls, 0, "no request was made to /v1/models to serve the page");
    const resolved = await offline.resolveModel("mistral-vibe", "mistral-large-5");
    assert.equal(resolved.context.contextWindow, 524288, "the stored limits resolve a chat turn");
    assert.deepEqual(resolved.name, "Mistral Large 5");
  } finally {
    globalThis.fetch = original;
  }
});

/**
 * An adapter that can turn an attachment back into bytes, which is the only
 * condition under which this route advertises the image modality at all.
 */
function withAttachments(adapter) {
  Object.defineProperty(adapter, "ctx", {
    value: {
      get: (name) =>
        name === "attachments" ? { readImageRequest: async () => ({}) } : undefined,
    },
    enumerable: false,
  });
  return adapter;
}

/** A `/v1/models` server that answers with the given rows and nothing else. */
async function modelServer(data) {
  const server = createServer((request, response) => {
    if (new URL(request.url, "http://localhost").pathname === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseURL: `http://127.0.0.1:${server.address().port}/v1` };
}

await test("DeepSeek V4.1 Flash ships with the vision Mistral serves", async () => {
  // The catalogue is generated from models.dev, and models.dev recorded this
  // model as text-only while Mistral served it with vision, so the shipped flag
  // was wrong and every image attachment was rejected at the session controller.
  const entry = MODEL_CATALOGUE.find((row) => row.id === "deepseek-v4-1-flash-1017");
  assert.equal(entry.image, true, "the catalogue advertises image input");
  const adapter = withAttachments(new MistralVibeAdapter(() => ({ apiKey: "sk-test" })));
  const info = await adapter.resolveModel("mistral-vibe", "deepseek-v4-1-flash-1017");
  assert.deepEqual(info.inputModalities, ["text", "image"]);
});

await test("a live read outranks the snapshot for a catalogue model", async () => {
  // The catalogue is a build-time snapshot; `/v1/models` is the provider
  // answering for itself. A discovery read has to win in both directions, or a
  // capability change waits for the next release.
  const { server, baseURL } = await modelServer([
    {
      id: "deepseek-v4-1-flash-1017",
      name: "DeepSeek V4.1 Flash 1017",
      max_context_length: 1048576,
      capabilities: { completion_chat: true, vision: true, reasoning: true },
    },
    {
      id: "zai-glm-5-3-flash",
      name: "GLM-5.3-Flash",
      max_context_length: 1048576,
      capabilities: { completion_chat: true, vision: false, reasoning: true },
    },
  ]);
  try {
    const adapter = withAttachments(
      new MistralVibeAdapter(() => ({ apiKey: "sk-test", baseURL })),
    );
    const rows = await discoverModels(adapter, {});
    const flash = rows.find((row) => row.id === "deepseek-v4-1-flash-1017");
    assert.deepEqual(flash.inputModalities, ["text", "image"], "vision is added from the API");
    assert.equal(flash.visionFromApi, true, "the provider's answer is recorded on the row");
    const glm = rows.find((row) => row.id === "zai-glm-5-3-flash");
    assert.deepEqual(glm.inputModalities, ["text"], "vision is dropped when the API denies it");
    assert.equal(glm.visionFromApi, false);

    const flashInfo = await adapter.resolveModel("mistral-vibe", "deepseek-v4-1-flash-1017");
    assert.deepEqual(flashInfo.inputModalities, ["text", "image"], "resolveModel agrees with the read");
    const glmInfo = await adapter.resolveModel("mistral-vibe", "zai-glm-5-3-flash");
    assert.deepEqual(glmInfo.inputModalities, ["text"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await test("a fetch corrects a list saved while models.dev was stale", async () => {
  // The reported path: a fetch run before the correction persisted `["text"]`
  // into modelsJson, and that snapshot used to outlive every later fix.
  const stored = [
    {
      id: "deepseek-v4-1-flash-1017",
      name: "DeepSeek V4.1 Flash 1017",
      contextWindow: 1048576,
      maxTokens: 128000,
      inputModalities: ["text"],
      reasoning: true,
      levels: ["off", "low", "high", "max"],
      discovered: false,
    },
  ];
  const { server, baseURL } = await modelServer([
    {
      id: "deepseek-v4-1-flash-1017",
      name: "DeepSeek V4.1 Flash 1017",
      max_context_length: 1048576,
      capabilities: { completion_chat: true, vision: true, reasoning: true },
    },
  ]);
  try {
    const adapter = withAttachments(
      new MistralVibeAdapter(() => ({
        apiKey: "sk-test",
        baseURL,
        modelsJson: JSON.stringify(stored),
      })),
    );
    const rows = await discoverModels(adapter, {});
    const row = rows.find((entry) => entry.id === "deepseek-v4-1-flash-1017");
    assert.deepEqual(row.inputModalities, ["text", "image"], "the fetch refreshes the stored row");
    assert.equal(row.visionFromApi, true);

    // The store itself is only rewritten when the page saves the fetch, but the
    // picker already answers from the provider's read.
    const picker = await adapter.listModels("mistral-vibe");
    assert.deepEqual(
      picker.find((entry) => entry.id === "deepseek-v4-1-flash-1017").inputModalities,
      ["text", "image"],
      "a stale stored modality cannot keep the picker on text",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await test("a ladder refresh never rewrites a row's modality", async () => {
  // The second pass over the merged list exists to fill a missing ladder. It
  // used to apply models.dev's modalities to every row, so one model models.dev
  // did not know yet was enough to downgrade a working vision row.
  const rows = [{ id: "deepseek-v4-1-flash-1017", inputModalities: ["text", "image"] }];
  await enrichFromModelsDev(rows, undefined, { modalities: false });
  assert.deepEqual(rows[0].inputModalities, ["text", "image"], "the row keeps its modality");
  assert.deepEqual(rows[0].levels, ["off", "low", "high", "max"], "the ladder is still filled");

  // The authoritative first pass is unchanged: a row the API claimed vision for
  // while models.dev's modality list denies it is corrected.
  const denied = [{ id: "mistral-large-4", inputModalities: ["text", "image"] }];
  await enrichFromModelsDev(denied, undefined);
  assert.deepEqual(denied[0].inputModalities, ["text"]);
});

await test("a discovered vision model resolves with image input", async () => {
  // listModels read the stored modality, resolveModel read the catalogue entry,
  // and a discovered entry carries `vision` rather than the catalogue's `image`,
  // so a vision model added after this bundle resolved as text-only.
  const adapter = withAttachments(
    new MistralVibeAdapter(() => ({
      apiKey: "sk-test",
      modelsJson: JSON.stringify([
        {
          id: "mistral-large-9",
          name: "Mistral Large 9",
          contextWindow: 999424,
          maxTokens: 131072,
          inputModalities: ["text", "image"],
          reasoning: true,
          levels: ["off", "high", "max"],
          discovered: true,
        },
      ]),
      discoveredModels: ["mistral-large-9"],
    })),
  );
  const info = await adapter.resolveModel("mistral-vibe", "mistral-large-9");
  assert.deepEqual(info.inputModalities, ["text", "image"]);
  assert.equal(info.context.contextWindow, 999424, "the stored window survives a restart");
  assert.deepEqual(
    info.reasoning.efforts.map((effort) => effort.id),
    ["off", "high", "max"],
    "so does the stored ladder",
  );
});

await test("the provider's vision answer survives a restart", async () => {
  // A discovery read records what it saw on the row it saves; a later process
  // resolves from that row instead of falling back to the build-time snapshot.
  const adapter = withAttachments(
    new MistralVibeAdapter(() => ({
      apiKey: "sk-test",
      modelsJson: JSON.stringify([
        {
          id: "ministral-3b-2512",
          name: "Ministral 3 3B",
          contextWindow: 131072,
          maxTokens: 131072,
          inputModalities: ["text"],
          reasoning: false,
          visionFromApi: false,
          discovered: false,
        },
        {
          id: "mistral-large-4",
          name: "Mistral Large 4",
          contextWindow: 1048576,
          maxTokens: 262144,
          inputModalities: ["text", "image"],
          reasoning: true,
          visionFromApi: true,
          discovered: false,
        },
      ]),
    })),
  );
  const denied = await adapter.resolveModel("mistral-vibe", "ministral-3b-2512");
  assert.deepEqual(denied.inputModalities, ["text"], "the provider's `false` outranks the catalogue");
  const granted = await adapter.resolveModel("mistral-vibe", "mistral-large-4");
  assert.deepEqual(granted.inputModalities, ["text", "image"], "the provider's `true` does too");
  const picker = await adapter.listModels("mistral-vibe");
  assert.deepEqual(picker.find((entry) => entry.id === "ministral-3b-2512").inputModalities, ["text"]);
  assert.deepEqual(picker.find((entry) => entry.id === "mistral-large-4").inputModalities, ["text", "image"]);
});

await test("the monthly allowance response maps both buckets", async () => {
  // GET /v1/billing/budget answers percentages, not amounts: the spent figure is
  // derived, and each bucket is independent so a malformed one is dropped alone.
  const snapshot = budgetSnapshot({
    api_budget: {
      usage_percentage: 0,
      initial_budget: 15,
      currency: "USD",
      reset_at: "2026-12-01T00:00:00Z",
      payg_enabled: false,
    },
    vibe_budget: {
      usage_percentage: 7.6,
      initial_budget: 150,
      currency: "USD",
      reset_at: "2026-12-01T00:00:00Z",
      payg_enabled: true,
    },
  });
  assert.equal(snapshot.api.used, 0);
  assert.equal(snapshot.api.remaining, 15);
  assert.equal(snapshot.vibe.used, 11.4, "the spent amount is derived from the percentage");
  assert.equal(snapshot.vibe.remaining, 138.6);
  assert.equal(snapshot.vibe.percentage, 7.6);
  assert.equal(snapshot.vibe.currency, "USD");
  assert.equal(snapshot.vibe.resetAt, "2026-12-01T00:00:00Z");
  assert.equal(snapshot.vibe.payg, true);

  // Clamping: a percentage outside 0-100 never produces a negative or oversized
  // allowance, and a bucket without a usable size is dropped rather than shown.
  assert.equal(budgetOf({ usage_percentage: 120, initial_budget: 10 }).percentage, 100);
  assert.equal(budgetOf({ usage_percentage: 120, initial_budget: 10 }).remaining, 0);
  assert.equal(budgetOf({ usage_percentage: -5, initial_budget: 10 }).percentage, 0);
  assert.equal(budgetOf({ usage_percentage: 5, initial_budget: 10 }).currency, "USD", "a missing currency defaults");
  assert.equal(budgetOf({ usage_percentage: "x", initial_budget: 10 }), undefined);
  assert.equal(budgetOf({ usage_percentage: 5, initial_budget: 0 }), undefined);
  assert.equal(budgetOf(null), undefined);
  assert.equal(budgetSnapshot({}), undefined);
  const half = budgetSnapshot({ api_budget: { usage_percentage: 1, initial_budget: 15 } });
  assert.equal(half.vibe, undefined, "the missing bucket stays missing");
  assert.equal(half.api.percentage, 1);
});

await test("one cached reading belongs to one endpoint and one credential", async () => {
  // The pill polls a route that caches for five minutes. A cache keyed by nothing
  // would serve the previous account's allowance after a base or key swap, which
  // is the one wrong number a spending meter must never show.
  assert.equal(
    quotaCacheKey("https://api.mistral.ai/v1/", "sk-aaaa1111"),
    quotaCacheKey("https://api.mistral.ai/v1", "sk-aaaa1111"),
    "a trailing slash is the same endpoint",
  );
  assert.notEqual(
    quotaCacheKey("https://api.mistral.ai/v1", "sk-aaaa1111"),
    quotaCacheKey("https://api.mistral.ai/v1", "sk-bbbb2222"),
  );
  assert.notEqual(
    quotaCacheKey("https://api.mistral.ai/v1", "sk-aaaa1111"),
    quotaCacheKey("https://mistral.internal/v1", "sk-aaaa1111"),
    "a different host is a different account",
  );
  assert.ok(
    !quotaCacheKey("https://api.mistral.ai/v1", "sk-secret-value-9999").includes("sk-secret-value-9999"),
    "the key itself never becomes part of the cache key",
  );
  assert.equal(quotaCacheKey(undefined, undefined), "\u00000:", "a missing endpoint and key still key something");
});

await test("the allowance a call debits follows metadata.call_source", async () => {
  // Measured against a live account on 2026-12-01, one variable per probe: a
  // completion with no metadata moved api_budget and left vibe_budget alone; the
  // same completion carrying call_source: "vibe_code" moved vibe_budget instead.
  // So the setting, not the credential, decides the bucket.
  assert.equal(allowanceOf(undefined), "vibe", "the field is on by default");
  assert.equal(allowanceOf({ apiKey: "sk-vibe" }), "vibe");
  assert.equal(allowanceOf({ vibeAttribution: true }), "vibe");
  assert.equal(allowanceOf({ vibeAttribution: false }), "api", "turning it off asks for the API allowance");

  // A refusal names the bucket that actually ran out, which outranks the setting
  // while it is fresh: a proxy that strips the body member would spend the API
  // allowance even with attribution on.
  rememberAllowance("api");
  assert.equal(allowanceOf(undefined), "api", "an observed refusal outranks the setting");

  // …but only while the configuration that produced it is still in force.
  rememberAllowance("vibe");
  assert.equal(allowanceOf(undefined), "vibe", "the observation wins while it is fresh");
  assert.equal(
    allowanceOf({ vibeAttribution: false }),
    "api",
    "flipping the setting discards an observation made under the old one",
  );

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 7 * 60 * 60 * 1000;
    assert.equal(allowanceOf(undefined), "vibe", "after six hours the setting decides again");
  } finally {
    Date.now = realNow;
  }
  rememberAllowance(undefined);
  assert.equal(allowanceOf(undefined), "vibe", "a cleared observation restores the setting");
});

await test("the body names the Vibe caller so the Vibe allowance is the one charged", async () => {
  assert.deepEqual(vibeAttributionMetadata({ baseURL: "https://api.mistral.ai/v1" }), {
    call_source: "vibe_code",
  });
  assert.deepEqual(vibeAttributionMetadata({}), { call_source: "vibe_code" }, "the default base URL is Mistral's");
  assert.equal(
    vibeAttributionMetadata({ baseURL: "https://api.mistral.ai/v1", vibeAttribution: false }),
    undefined,
    "the setting turns it off",
  );
  assert.equal(
    vibeAttributionMetadata({ baseURL: "https://gateway.example/v1" }),
    undefined,
    "never sent to a third-party base URL",
  );
  assert.equal(isMistralBaseURL("https://api.mistral.ai/v1"), true);
  assert.equal(isMistralBaseURL("https://mistral.ai/v1"), true);
  assert.equal(isMistralBaseURL("https://api.mistral.ai.evil.test/v1"), false, "a lookalike host is not Mistral");
  assert.equal(isMistralBaseURL("not a url"), false);

  // And it reaches the wire on a Mistral base URL, with the field absent when off.
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(
      'data: {"id":"x","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  try {
    const on = new MistralVibeAdapter(() => ({ apiKey: "sk-vibe", baseURL: "https://api.mistral.ai/v1" }));
    const first = await on.prepareCall("mistral-vibe", "mistral-large-4");
    for await (const _chunk of first.stream({ ...conversation, model: "mistral-large-4" })) {
      // drain
    }
    assert.equal(seen.at(-1).url, "https://api.mistral.ai/v1/chat/completions");
    assert.equal(seen.at(-1).body.metadata.call_source, "vibe_code");

    const off = new MistralVibeAdapter(() => ({
      apiKey: "sk-vibe",
      baseURL: "https://api.mistral.ai/v1",
      vibeAttribution: false,
    }));
    const second = await off.prepareCall("mistral-vibe", "mistral-large-4");
    for await (const _chunk of second.stream({ ...conversation, model: "mistral-large-4" })) {
      // drain
    }
    assert.equal(seen.at(-1).body.metadata, undefined, "turning it off sends no metadata at all");
  } finally {
    globalThis.fetch = original;
  }
});

await test("a key never lands in the profile when the credential store refuses it", async () => {
  // The settings row is a plain-text file. Falling back to it after a failed
  // credential write is how a typed key ends up in cordis.patch.yml, so a store
  // that exists must either take the value or fail the request.
  const calls = [];
  const store = {
    set: async (ref, value) => calls.push([ref, value]),
    unset: async (ref) => calls.push([ref, ""]),
  };
  assert.equal(await writeCredential(store, "MISTRAL_API_KEY", "sk-abcdef"), true, "a written key reports success");
  assert.deepEqual(calls, [["MISTRAL_API_KEY", "sk-abcdef"]]);
  assert.equal(await writeCredential(store, "MISTRAL_API_KEY", ""), true, "clearing uses unset");
  assert.deepEqual(calls[1], ["MISTRAL_API_KEY", ""]);
  assert.equal(await writeCredential(undefined, "MISTRAL_API_KEY", "sk-abcdef"), false, "no store means the row keeps it");
  assert.equal(
    await writeCredential({ describe: async () => undefined }, "MISTRAL_API_KEY", "sk-abcdef"),
    false,
    "a store that cannot write is the same as no store",
  );
  await assert.rejects(
    () => writeCredential({ set: async () => { throw new Error("store offline"); } }, "MISTRAL_API_KEY", "sk-abcdef"),
    (error) => {
      assert.equal(error.code, "CREDENTIAL_STORE");
      assert.match(error.message, /nothing was saved/);
      return true;
    },
    "a refusing store must fail loudly, not silently downgrade to plain text",
  );

  // Presence checks have to answer the same question the adapter asks, which
  // includes the environment.
  assert.equal(credentialInEnv("PATH"), true, "a set variable is present");
  assert.equal(credentialInEnv("DSH_TEST_ABSENT_KEY"), false, "an unset variable is not");
  assert.equal(credentialInEnv(""), false, "an empty reference is not");
});

await test("the Studio route is gated on its own key and spends it", async () => {
  // Two provider ids, one adapter: the Studio route must never fall back to the
  // Vibe key, or a request would spend the other allowance.
  const noStudio = new MistralVibeAdapter(() => ({ apiKey: "sk-vibe" }));
  assert.deepEqual(await noStudio.listModels("mistral-vibe-studio"), [], "no Studio key, no second route");
  assert.ok((await noStudio.listModels("mistral-vibe")).length > 0, "the Vibe route is unaffected");
  await assert.rejects(
    () => noStudio.keyFor("mistral-vibe-studio"),
    /Studio API key/,
    "the Studio route never borrows the Vibe key",
  );

  const both = new MistralVibeAdapter(() => ({ apiKey: "sk-vibe", studioApiKey: "sk-studio", baseURL }));
  assert.ok((await both.listModels("mistral-vibe-studio")).length > 0, "a Studio key advertises the route");
  assert.equal(await both.keyFor("mistral-vibe"), "sk-vibe", "the Vibe route keeps the Vibe key");
  assert.equal(await both.keyFor("mistral-vibe-studio"), "sk-studio", "the Studio route uses the Studio key");
  assert.equal(both.providerInfo("mistral-vibe").name, "Mistral Vibe");
  assert.equal(both.providerInfo("mistral-vibe-studio").name, "Mistral Vibe (Studio)");
  const resolved = await both.resolveModel("mistral-vibe-studio", "mistral-large-4");
  assert.equal(resolved.name, "Mistral Large 4", "the Studio route resolves the same catalogue");

  // The registry refuses model metadata whose provider is not the one it asked
  // for, so both halves of every reply have to carry the provider they answer on.
  assert.equal(resolved.provider, "mistral-vibe-studio", "resolveModel echoes the provider");
  assert.equal(resolved.id, "mistral-large-4", "…and the exact model id");
  const studioPrepared = await both.prepareCall("mistral-vibe-studio", "mistral-large-4");
  assert.equal(studioPrepared.model.provider, "mistral-vibe-studio", "prepareCall echoes the provider too");
  for await (const _chunk of studioPrepared.stream(conversation)) {
    // drain
  }
  const wire = captured.requests[captured.requests.length - 1];
  assert.equal(wire.headers.authorization, "Bearer sk-studio", "the Studio route authenticates with its own key");
});

await test("a spent Vibe allowance finishes the turn on the Studio key", async () => {
  // The credential is the only client-side lever on which allowance a call
  // debits, so a spent Vibe budget retries once on the Studio key. Nothing has
  // been streamed at that point, which is what makes the retry safe.
  const both = new MistralVibeAdapter(() => ({
    apiKey: "sk-vibe",
    studioApiKey: "sk-studio",
    baseURL: `${baseURL}/failover`,
  }));
  const prepared = await both.prepareCall("mistral-vibe", "mistral-large-4");
  const blocks = [];
  for await (const chunk of prepared.stream(conversation)) blocks.push(chunk);
  assert.ok(
    blocks.some((chunk) => chunk.type === "text-delta"),
    "the turn produced text after the retry",
  );
  const wire = captured.requests[captured.requests.length - 1];
  assert.equal(wire.headers.authorization, "Bearer sk-studio", "the retry carries the Studio key");
  assert.equal(allowanceOf({ credentialCommand: "" }), "api", "and the pill follows the bucket that served");

  // Without a Studio key there is nothing to retry on, so the refusal stands.
  const only = new MistralVibeAdapter(() => ({ apiKey: "sk-vibe", baseURL: `${baseURL}/failover` }));
  const blocked = await only.prepareCall("mistral-vibe", "mistral-large-4");
  await assert.rejects(
    async () => {
      for await (const chunk of blocked.stream(conversation)) void chunk;
    },
    (error) => {
      assert.equal(error.code, "QUOTA_EXCEEDED");
      assert.match(error.message, /Vibe budget exhausted/);
      return true;
    },
  );
});

await test("image targets use the desktop contract and never upscale", async () => {
  // A multi-megabyte image payload is what makes an image-bearing step miss
  // Mistral's prefix cache, so the budget is a setting rather than a constant.
  assert.deepEqual(imageRequestTargetFor(undefined), {
    width: 1024,
    height: 1024,
    maxImageBytes: 768 * 1024,
    imageTargetBytes: 768 * 1024,
  });
  assert.deepEqual(imageRequestTargetFor({ imageMaxEdge: 8000, imageMaxBytesKb: 99999 }), {
    width: 4096,
    height: 4096,
    maxImageBytes: 8192 * 1024,
    imageTargetBytes: 8192 * 1024,
  });
  // Below the floor a value falls back to the default, never to a 100px image.
  const floored = imageRequestTargetFor({ imageMaxEdge: 100, imageMaxBytesKb: 10 });
  assert.equal(floored.width, 1024);
  assert.equal(floored.maxImageBytes, 768 * 1024);
  assert.equal(floored.imageTargetBytes, 768 * 1024);
  assert.equal(imageRequestTargetFor({ imageMaxEdge: 768, imageMaxBytesKb: 512 }).width, 768);

  const remote = () => ({ apiKey: "k", baseURL: "https://api.mistral.ai/v1" });
  const small = new MistralVibeAdapter(remote);
  assert.deepEqual(small.imageRequestTarget("mistral-vibe", "m", { width: 300, height: 200, bytes: 4000 }), {
    width: 300,
    height: 200,
    maxImageBytes: 4000,
    imageTargetBytes: 4000,
  }, "a source already inside the budget is left alone");

  const big = new MistralVibeAdapter(() => ({ ...remote(), imageMaxEdge: 512 }));
  assert.deepEqual(big.imageRequestTarget("mistral-vibe", "m", { width: 3000, height: 2000, bytes: 9000000 }), {
    width: 512,
    height: 512,
    maxImageBytes: 768 * 1024,
    imageTargetBytes: 768 * 1024,
  });
  // A source with no geometry still gets a budget instead of NaN.
  assert.deepEqual(small.imageRequestTarget("mistral-vibe", "m", {}), {
    width: 1024,
    height: 1024,
    maxImageBytes: 768 * 1024,
    imageTargetBytes: 768 * 1024,
  });
});

await test("x-affinity pins one Session to one instance, on Mistral's hosts only", async () => {
  const mistral = { baseURL: "https://api.mistral.ai/v1" };
  assert.deepEqual(affinityHeader(mistral, "sess-1"), { "x-affinity": "sess-1" });
  assert.deepEqual(affinityHeader(mistral, ""), {});
  assert.deepEqual(affinityHeader(mistral, undefined), {});
  assert.deepEqual(affinityHeader({ ...mistral, sendAffinity: false }, "sess-1"), {});
  // A gateway or self-hosted base URL gets no undocumented header.
  assert.deepEqual(affinityHeader({ baseURL: "https://gateway.example.com/v1" }, "sess-1"), {});
  assert.deepEqual(affinityHeader(undefined, "sess-1"), { "x-affinity": "sess-1" }, "the default base is Mistral's own");

  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: {"id":"x","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
        );
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const on = new MistralVibeAdapter(() => ({ apiKey: "k", baseURL: "https://api.mistral.ai/v1" }));
    const call = await on.prepareCall("mistral-vibe", "mistral-large-4");
    for await (const _chunk of call.stream({ ...conversation, sessionId: "sess-9" })) void _chunk;
    assert.equal(seen.at(-1).headers["x-affinity"], "sess-9", "the wire carries the session id");

    const off = new MistralVibeAdapter(() => ({
      apiKey: "k",
      baseURL: "https://api.mistral.ai/v1",
      sendAffinity: false,
    }));
    const plain = await off.prepareCall("mistral-vibe", "mistral-large-4");
    for await (const _chunk of plain.stream({ ...conversation, sessionId: "sess-9" })) void _chunk;
    assert.equal(seen.at(-1).headers["x-affinity"], undefined, "and the setting removes it");
  } finally {
    globalThis.fetch = original;
  }
});

await test("an over-budget transcript is reported to the image offload executor", async () => {
  // Mistral answers 400 code 3051 above 20 images. The harness owns the
  // rewrite (one durable image/offload decision per batch), so the route only
  // says how many occurrences have to go.
  const images = (count) =>
    Array.from({ length: count }, (_, index) => ({
      role: "user",
      id: `e${index}`,
      content: [{ type: "image", attachment: { attachmentId: `a${index}`, bytes: 1000 } }],
    }));
  const bytes = (block) => block.attachment.bytes;
  assert.equal(requiredImageOffload(images(20), IMAGE_REQUEST_BUDGET, bytes), 0);
  assert.equal(requiredImageOffload(images(21), IMAGE_REQUEST_BUDGET, bytes), 4, "one over clears a whole quantum");
  assert.equal(requiredImageOffload(images(41), IMAGE_REQUEST_BUDGET, bytes), 24);

  // An occurrence already offloaded no longer counts, so the retry is clean.
  const decided = images(21).map((message, index) =>
    index < 4 ? { ...message, content: [{ ...message.content[0], offloaded: true }] } : message,
  );
  assert.equal(requiredImageOffload(decided, IMAGE_REQUEST_BUDGET, bytes), 0);

  // The placeholder says it is not a failed read, or the model re-reads the file.
  const projected = projectOffloadedMessages([
    { role: "user", content: [{ type: "image", offloaded: true, attachment: { attachmentId: "att-1", name: "shot.png" } }] },
  ]);
  assert.equal(projected[0].content[0].type, "text");
  assert.match(projected[0].content[0].text, /"shot\.png" \(att-1\)/);
  assert.match(projected[0].content[0].text, /not a failed read/);
  const untouched = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  assert.equal(projectOffloadedMessages(untouched), untouched, "nothing offloaded keeps the same array");

  // The refusal happens before anything is sent, and names the count.
  const full = new MistralVibeAdapter(() => ({ apiKey: "test-key", baseURL }));
  const prepared = await full.prepareCall("mistral-vibe", "mistral-large-4");
  await assert.rejects(
    async () => {
      for await (const _chunk of prepared.stream({ ...conversation, messages: images(21) })) void _chunk;
    },
    (error) => {
      assert.equal(error.code, "IMAGE_OFFLOAD_REQUIRED");
      assert.equal(error.failure.offloadImages, 4);
      assert.match(error.message, /20-image limit/);
      return true;
    },
  );
});

await test("already-seen images are retired while the newest batches stay", async () => {
  const seen = [
    { role: "user", id: "e1", content: [{ type: "image", attachment: { attachmentId: "a1" } }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "got it" }],
      source: { kind: "model", provider: "mistral-vibe", model: "mistral-large-4" },
    },
    { role: "user", id: "e2", content: [{ type: "text", text: "thanks" }] },
  ];
  assert.equal(seenImageOffloadCount(seen, "mistral-vibe", "mistral-large-4", 0), 1);
  assert.equal(
    seenImageOffloadCount(seen, "mistral-vibe", "mistral-large-4", 1),
    0,
    "the newest image batch stays visible, or a model reports it forgot the render",
  );
  assert.equal(seenImageOffloadCount(seen.slice(0, 1), "mistral-vibe", "mistral-large-4", 0), 0, "no answer yet, nothing seen");
  assert.equal(
    seenImageOffloadCount(seen, "mistral-vibe-studio", "mistral-large-4", 0),
    0,
    "another route's answer does not make the image seen",
  );
  // An image without a durable node id cannot be offloaded at all.
  const transient = seen.map((message) => ({ ...message, id: undefined }));
  assert.equal(seenImageOffloadCount(transient, "mistral-vibe", "mistral-large-4", 0), 0);

  const settings = new MistralVibeAdapter(() => ({ apiKey: "k" })).settings();
  assert.equal(settings.pillVisibility, "always", "the meter is shown unless the page says otherwise");
  assert.equal(settings.offloadSeenImages, false, "retiring history is opt-in");
  assert.equal(settings.imageKeepBatches, 3);
  assert.equal(settings.sendAffinity, true, "the affinity header is on unless turned off");
});

await test("the pill setting knows three words and nothing else", async () => {
  // One stored word decides where the meter shows. A hand-edited document that
  // says something else must not hide it: the default is the visible case.
  const read = (value) =>
    new MistralVibeAdapter(() => (value === undefined ? { apiKey: "k" } : { apiKey: "k", pillVisibility: value }))
      .settings().pillVisibility;
  assert.equal(read("always"), "always");
  assert.equal(read("selected"), "selected");
  assert.equal(read("off"), "off");
  assert.equal(read(undefined), "always", "unset means the meter is shown");
  assert.equal(read("sometimes"), "always", "an unknown word falls back instead of hiding the meter");
  assert.equal(read(""), "always");
});

await test("a tool result whose call is gone never reaches the wire", async () => {
  // Mistral answers 422 naming a `tool` message that follows no assistant
  // `tool_calls` announcement. A trimmed or compacted Session is exactly how one
  // appears, so the sequence is repaired before serialisation.
  const calls = [
    { id: "c1", name: "read_file", arguments: "{}" },
    { id: "c2", name: "read_file", arguments: "{}" },
  ];
  const messages = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [], tool_calls: calls },
    { role: "tool", tool_call_id: "c1", content: "one" },
    { role: "user", content: [{ type: "text", text: "next" }] },
    { role: "tool", tool_call_id: "c2", content: "two" },
  ];
  const repaired = repairToolSequence(messages);
  assert.deepEqual(repaired.map((message) => message.role), ["user", "assistant", "tool", "user"]);
  assert.deepEqual(
    repaired[1].tool_calls.map((call) => call.id),
    ["c1"],
    "the call whose result went is stripped, so the assistant message stays valid",
  );

  // An assistant message left with neither text nor calls is dropped entirely.
  const empty = repairToolSequence([
    { role: "user", content: "go" },
    { role: "assistant", content: "", tool_calls: [{ id: "c9", name: "x", arguments: "{}" }] },
  ]);
  assert.deepEqual(empty.map((message) => message.role), ["user"]);

  // A transcript with nothing to repair keeps its identity.
  const clean = [{ role: "user", content: "hi" }];
  assert.equal(repairToolSequence(clean), clean);
  assert.deepEqual(repairToolSequence([]), []);

  // The stream sends the repaired shape.
  const prepared = await adapter.prepareCall("mistral-vibe", "mistral-large-4");
  for await (const _chunk of prepared.stream({ ...conversation, messages })) void _chunk;
  const wire = captured.requests.at(-1).body.messages;
  assert.equal(
    wire.some((message) => message.role === "tool" && message.tool_call_id === "c2"),
    false,
    "the orphan result is not in the body",
  );
  assert.equal(wire.some((message) => message.role === "tool"), false, "no synthetic result survives conversion");
});

await test("a Mistral account sign-in is the CLI's own sign-in", () => {
  // The registration, the redirect, the PKCE pair, the authorize URL and the
  // tenant headers are the ones `mistral-vibe` v3.2.0 uses (`vibe/setup/auth/`),
  // so a token minted here is the same kind of token the CLI mints.
  const defaults = oidcConfigOf(undefined);
  assert.equal(defaults.issuer, "https://auth.mistral.ai");
  assert.equal(defaults.clientId, "829da7e7-628f-4795-829a-8cca609c76d4");
  assert.equal(defaults.audience, "https://api.mistral.ai");
  assert.equal(defaults.scope, "openid offline_access email profile");
  assert.equal(oidcRedirect(defaults), "http://127.0.0.1:8766/callback");
  assert.equal(
    oidcConfigOf({ oidcIssuer: "https://auth.example/", oidcPort: 9000, oidcClientId: "c" }).issuer,
    "https://auth.example",
    "a trailing slash is removed so discovery does not double it",
  );
  assert.equal(oidcConfigOf({ oidcPort: 0 }).port, 8766, "a nonsense port falls back");
  assert.equal(oidcConfigOf({ oidcPort: 70000 }).port, 8766);

  // PKCE: 64 random bytes, base64url, SHA-256 challenge.
  const fixed = Buffer.alloc(64, 7);
  const pair = pkcePair(() => fixed);
  assert.equal(pair.verifier, b64url(fixed));
  assert.equal(pair.challenge, b64url(createHash("sha256").update(pair.verifier).digest()));
  assert.match(pair.verifier, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(pkcePair().verifier, pair.verifier, "a real pair is random");

  const url = new URL(
    authorizationUrl(defaults, { authorization_endpoint: "https://auth.mistral.ai/authorize" }, {
      state: "st",
      nonce: "no",
      challenge: "ch",
    }),
  );
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), "ch");
  assert.equal(url.searchParams.get("audience"), "https://api.mistral.ai");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:8766/callback");
  assert.equal(url.searchParams.get("state"), "st");
  assert.equal(url.searchParams.get("nonce"), "no");

  // The organization the API needs, and only when it is known.
  assert.deepEqual(oidcTenantHeaders({}), {});
  assert.deepEqual(oidcTenantHeaders({ organizationId: "org" }), { "x-external-organization-id": "org" });
  assert.deepEqual(oidcTenantHeaders({ organizationId: "org", workspaceId: "ws" }), {
    "x-external-organization-id": "org",
    "x-external-workspace-id": "ws",
  });

  // An ID token is fresh while it has more than the refresh skew left.
  const now = Date.now();
  assert.equal(idTokenFresh({ idTokenExpiresAt: now + 5 * 60 * 1000 }, now), true);
  assert.equal(idTokenFresh({ idTokenExpiresAt: now + 30 * 1000 }, now), false, "inside the skew");
  assert.equal(idTokenFresh({ idTokenExpiresAt: 0 }, now), false);
  assert.equal(idTokenFresh({}, now), false);

  // The claims are read, not trusted: exp, sub and email come from the payload.
  const claim = Buffer.from(JSON.stringify({ sub: "u1", email: "a@b.c", exp: 123 })).toString("base64url");
  assert.deepEqual(decodeJwtPayload(`h.${claim}.s`), { sub: "u1", email: "a@b.c", exp: 123 });
  assert.equal(decodeJwtPayload("nonsense"), undefined);
  assert.equal(decodeJwtPayload(undefined), undefined);
});

await test("the account's ID token is the bearer, with the organization beside it", async () => {
  // The CLI swaps its marker key for the ID token and adds the organization
  // header at the HTTP boundary (`_oidc_runtime.oidc_headers`); the audience is
  // the API itself, so the API verifies the token and bills the account.
  const claims = { sub: "user-7", email: "who@example", exp: Math.floor(Date.now() / 1000) + 3600 };
  const idToken = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
  const session = {
    idToken,
    accessToken: "at",
    refreshToken: "rt",
    idTokenExpiresAt: claims.exp * 1000,
    subject: claims.sub,
    email: claims.email,
    organizationId: "org-1",
    workspaceId: "ws-1",
    issuer: "https://auth.mistral.ai",
  };
  const store = new Map([[OIDC_SESSION_REF, JSON.stringify(session)]]);
  const credentials = { resolve: async (ref) => store.get(ref) };
  const withCtx = (adapter) => {
    Object.defineProperty(adapter, "ctx", {
      value: { get: (name) => (name === "credentials" ? credentials : undefined) },
      enumerable: false,
    });
    return adapter;
  };

  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers ?? {} });
    return new Response('data: {"id":"x","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  try {
    // apiKey mode ignores the session entirely.
    const keyed = withCtx(new MistralVibeAdapter(() => ({ apiKey: "sk-vibe", baseURL: "https://api.mistral.ai/v1" })));
    assert.deepEqual(await keyed.authFor("mistral-vibe"), {
      token: "sk-vibe",
      headers: {},
      bucket: credentialBucket("sk-vibe"),
      oidc: false,
    });

    const signedIn = withCtx(
      new MistralVibeAdapter(() => ({ authMode: "oidc", baseURL: "https://api.mistral.ai/v1" })),
    );
    const auth = await signedIn.authFor("mistral-vibe");
    assert.equal(auth.token, idToken, "the ID token is the bearer, not the access token");
    assert.deepEqual(auth.headers, { "x-external-organization-id": "org-1", "x-external-workspace-id": "ws-1" });
    assert.equal(auth.oidc, true);
    assert.equal(auth.bucket, "oidc:user-7", "the readings follow the identity, not the rotating token");

    // The Studio route keeps its own credential: a sign-in covers the Vibe route
    // only, and a Studio call must never ride the account's ID token.
    await assert.rejects(() => signedIn.authFor("mistral-vibe-studio"), /Studio API key/);

    const prepared = await signedIn.prepareCall("mistral-vibe", "mistral-large-4");
    for await (const _chunk of prepared.stream({ ...conversation, model: "mistral-large-4" })) void _chunk;
    const wire = seen.at(-1);
    assert.equal(wire.headers.authorization, `Bearer ${idToken}`);
    assert.equal(wire.headers["x-external-organization-id"], "org-1");
    assert.equal(
      wire.headers["user-agent"],
      "mistral-client-python/Mistral-Vibe/3.2.0",
      "the official client's User-Agent, not the harness one",
    );

    // No session: the turn names the one thing that fixes it.
    store.clear();
    await assert.rejects(
      () => signedIn.authFor("mistral-vibe"),
      /no session is stored/,
      "oidc mode without a session is a missing credential",
    );
  } finally {
    globalThis.fetch = original;
  }

  // The User-Agent follows the base URL, and the setting can send the harness one.
  assert.equal(vibeUserAgentFor({}, "https://api.mistral.ai/v1"), "mistral-client-python/Mistral-Vibe/3.2.0");
  assert.equal(vibeUserAgentFor({}, "https://gateway.example/v1"), ATTRIBUTION_UA);
  assert.equal(vibeUserAgentFor({ vibeUserAgent: false }, "https://api.mistral.ai/v1"), ATTRIBUTION_UA);
  // A named choice wins, a pinned one keeps its version, and anything that is
  // not a product token falls back to this harness.
  assert.equal(vibeUserAgentFor({ userAgent: "vibe-plain" }, "https://api.mistral.ai/v1"), "Mistral-Vibe/3.2.0");
  assert.equal(vibeUserAgentFor({ userAgent: "vibe@3.1.5" }, "https://api.mistral.ai/v1"), "mistral-client-python/Mistral-Vibe/3.1.5");
  assert.equal(vibeUserAgentFor({ userAgent: "vibe-cli@3.0.0" }, "https://api.mistral.ai/v1"), "MistralAI-VibeCLI/3.0.0");
  assert.equal(vibeUserAgentFor({ userAgent: "default" }, "https://api.mistral.ai/v1"), ATTRIBUTION_UA);
  assert.equal(vibeUserAgentFor({ userAgent: "nonsense" }, "https://api.mistral.ai/v1"), ATTRIBUTION_UA);
  assert.equal(vibeUserAgentFor({ userAgent: "vibe" }, "https://api.mistral.ai/v1"), "mistral-client-python/Mistral-Vibe/3.2.0");
});

await test("a release tag list becomes the user agents the page offers", async () => {
  const versions = vibeVersionsFromTags([
    { name: "v3.10.0" },
    { name: "v3.2.0" },
    { name: "v3.1.5" },
    { name: "nightly" },
    { name: "3.1.5" },
    { name: "v2.9.9" },
  ]);
  // Numeric order, not string order: 3.10.0 comes before 3.2.0.
  assert.deepEqual(versions, ["3.10.0", "3.2.0", "3.1.5", "2.9.9"]);
  assert.deepEqual(vibeVersionsFromTags(undefined), [], "a missing list is not a crash");

  assert.equal(resolveUserAgent(""), ATTRIBUTION_UA);
  assert.equal(resolveUserAgent("vibe"), "mistral-client-python/Mistral-Vibe/3.2.0");
  assert.equal(resolveUserAgent("vibe@9.9.9"), "mistral-client-python/Mistral-Vibe/9.9.9");
  assert.equal(resolveUserAgent("acme-gateway/1.0"), "acme-gateway/1.0");

  const offers = userAgentOptions();
  assert.equal(offers[0].value, "default", "the harness is always the first choice");
  assert.ok(
    offers.some((option) => option.value === "vibe"),
    "the newest Vibe release is a choice",
  );
  assert.ok(
    offers.every((option) => typeof option.label === "string" && option.label.length > 0),
    "every choice is labelled",
  );

  // A check against the released tags replaces the fallback, and a failure
  // keeps whatever the last good answer was.
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => [{ name: "v4.0.0" }, { name: "v3.2.0" }],
    });
    await checkVibeVersions();
    assert.deepEqual(knownVibeVersions(), ["4.0.0", "3.2.0"]);
    assert.equal(resolveUserAgent("vibe"), "mistral-client-python/Mistral-Vibe/4.0.0");

    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await assert.rejects(() => checkVibeVersions(), /release list answered 503/);
    assert.deepEqual(knownVibeVersions(), ["4.0.0", "3.2.0"], "a failed check keeps the last good list");
  } finally {
    globalThis.fetch = original;
    await checkVibeVersions().catch(() => undefined);
  }
});


await test("an abandoned sign-in gives the callback port back", async () => {
  // A started attempt holds 127.0.0.1:8766, the port the official CLI also
  // wants. Nothing closes it if the user simply walks away, so the rule has to
  // expire the attempt rather than wait for the next one.
  const now = 1_700_000_000_000;
  assert.equal(signInExpired(now - 60_000, now), false);
  assert.equal(signInExpired(now - 9 * 60_000, now), false);
  assert.equal(signInExpired(now - 11 * 60_000, now), true);
  assert.equal(signInExpired(now, now), false);
  // No attempt at all counts as expired, so the status route never reports a
  // sign-in that cannot arrive.
  assert.equal(signInExpired(0, now), true);
  assert.equal(signInExpired(undefined, now), true);
});

await test("the callback port survives a listener that is only just closing", async () => {
  // The reported failure: pressing sign-in twice, or right after an abandoned
  // attempt, answered `EADDRINUSE` against our own socket. The bind now waits
  // the close out and retries, because the port cannot move -- the IdP has
  // http://127.0.0.1:8766/callback registered as the redirect.
  const port = 18766;
  const first = createServer((_request, response) => response.end("ok"));
  await listenForCallback(first, port);
  const closed = new Promise((resolve) => first.close(resolve));
  const second = createServer((_request, response) => response.end("ok"));
  await listenForCallback(second, port);
  await closed;
  await new Promise((resolve) => second.close(resolve));

  // A port held by somebody else is still an error, and it says so plainly.
  const squatter = createServer((_request, response) => response.end("ok"));
  await listenForCallback(squatter, port);
  const doomed = createServer((_request, response) => response.end("ok"));
  await assert.rejects(
    () => listenForCallback(doomed, port),
    (error) => error.code === "OAUTH" && /could not listen on 127\.0\.0\.1:18766/.test(error.message) && /vibe/.test(error.message),
  );
  await new Promise((resolve) => squatter.close(resolve));
});

await test("a second sign-in click reuses the attempt that is still open", async () => {
  // The callback port admits one listener and the state token belongs to that
  // attempt, so a second click must hand back the same URL instead of starting
  // a competing one. Anything else and the older tab's link dies.
  const config = oidcConfigOf({});
  const now = 1_700_000_000_000;
  const live = { url: "https://auth.mistral.ai/oauth2/auth?x=1", startedAt: now - 5_000, config };
  assert.equal(signInReusable(live, config, now), true);
  // A different port or client is a different registration: start fresh.
  assert.equal(signInReusable(live, { ...config, port: 9000 }, now), false);
  assert.equal(signInReusable(live, { ...config, clientId: "other" }, now), false);
  // An attempt that has waited out its ten minutes is not reusable.
  assert.equal(signInReusable({ ...live, startedAt: now - 11 * 60_000 }, config, now), false);
  // Nothing started yet.
  assert.equal(signInReusable({ ...live, url: undefined }, config, now), false);
  assert.equal(signInReusable(undefined, config, now), false);
});

await test("a refused authorize URL is read before a tab is opened", async () => {
  // A revoked registration answers 302 to /ui/error, a page the host never sees.
  // Fetching the URL first turns that silence into the service's own words.
  const url = "https://auth.mistral.ai/oauth2/auth?client_id=bad&state=s";
  const redirect = (location, status = 302) => ({
    status,
    headers: { get: (name) => (name.toLowerCase() === "location" ? location : null) },
  });
  const detail =
    "Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method). The requested OAuth 2.0 Client does not exist.";
  assert.equal(
    await authorizeProblem(url, async () =>
      redirect(`/ui/error?error=invalid_client&error_description=${encodeURIComponent(detail)}`),
    ),
    detail,
  );
  // A registration the service accepts answers the login page, not an error.
  assert.equal(await authorizeProblem(url, async () => redirect("/ui/login?login_challenge=abc")), "");
  // A code alone is better than nothing.
  assert.equal(await authorizeProblem(url, async () => redirect("/ui/error?error=invalid_scope")), "invalid_scope");
  // An unreachable service is not a verdict: the browser still gets its chance.
  assert.equal(
    await authorizeProblem(url, async () => {
      throw new TypeError("fetch failed");
    }),
    "",
  );
});

await test("a route asks DSH for admission before it answers", async () => {
  // Connection owns the Host/Origin allow-list and the browser session. A route
  // that answers without asking it is a route any page can read.
  const asked = [];
  const connection = {
    requestRejection(request) {
      asked.push(request.headers.host);
      return request.headers.host === "evil.example" ? 403 : undefined;
    },
  };
  assert.equal(admissionVerdict(connection, { headers: { host: "127.0.0.1:59093" } }), undefined);
  assert.equal(admissionVerdict(connection, { headers: { host: "evil.example" } }), 403);
  assert.deepEqual(asked, ["127.0.0.1:59093", "evil.example"], "every request is put to Connection");

  // A 401 is the browser-session answer and must survive as itself.
  assert.equal(admissionVerdict({ requestRejection: () => 401 }, { headers: {} }), 401);

  // No Connection service at all: a headless composition. Only this machine is
  // served; anything else is refused instead of exposed.
  assert.equal(admissionVerdict(undefined, { socket: { remoteAddress: "127.0.0.1" } }), undefined);
  assert.equal(admissionVerdict(undefined, { socket: { remoteAddress: "::ffff:127.0.0.1" } }), undefined);
  assert.equal(admissionVerdict(undefined, { socket: { remoteAddress: "::1" } }), undefined);
  assert.equal(admissionVerdict(undefined, { socket: { remoteAddress: "10.1.2.3" } }), 403);
  assert.equal(admissionVerdict(undefined, {}), 403, "an unknown peer is not loopback");

  for (const address of ["127.0.0.1", "127.5.5.5", "::1", "::ffff:127.0.0.1"]) {
    assert.equal(isLoopbackPeer(address), true, address);
  }
  for (const address of ["10.0.0.1", "0.0.0.0", "::", "", undefined]) {
    assert.equal(isLoopbackPeer(address), false, String(address));
  }

  // The service is read through ctx.get, which needs no inject declaration.
  const provided = { requestRejection: () => undefined };
  assert.equal(connectionServiceOf({ get: (name) => (name === "connection" ? provided : undefined) }), provided);
  assert.equal(connectionServiceOf({ get: () => undefined }), undefined);
  assert.equal(connectionServiceOf({ get() { throw new Error("no context"); } }), undefined);
  assert.equal(connectionServiceOf(undefined), undefined);

  // Every registered route goes through the one guard, and the guard answers
  // before the handler runs.
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const host = read("lib/index.js");
  assert.equal((host.match(/handler: route\(/g) ?? []).length, 7, "all seven routes are guarded");
  assert.match(host, /if \(!admitted\(request, response\)\) return;/, "the guard runs before the handler");
  assert.match(host, /admissionVerdict\(connectionServiceOf\(ctx\), request\)/, "the verdict is DSH's own");

  // A manifest floor, so a host without the admission API refuses the plugin
  // instead of loading a route it cannot guard.
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.engines.dsh, ">=0.2.2-0", "the plugin states which dsh it needs");
});

await test("a connection that never opened is retried, and a refusal is not", async () => {
  // "fetch failed" is Node's blanket word for every socket problem, with the
  // real code on `cause`. Re-sending is only honest for the accidents.
  const failed = (code) => Object.assign(new TypeError("fetch failed"), { cause: { code } });
  for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"]) {
    assert.equal(isTransientTransport(failed(code)), true, code);
  }
  assert.equal(isTransientTransport(failed("ENOTFOUND")), false);
  assert.equal(isTransientTransport(failed("CERT_HAS_EXPIRED")), false);
  // A classified failure is an answer from the API, never a retry.
  assert.equal(isTransientTransport(mistralFailure("Mistral Vibe: spent", "QUOTA_EXCEEDED")), false);
  assert.equal(isTransientTransport(new Error("something else")), false);
  // An abort is the caller's decision.
  const abort = new AbortController();
  abort.abort();
  assert.equal(isTransientTransport(failed("ECONNRESET"), abort.signal), false);
  assert.equal(transportCode(failed("ECONNRESET")), "ECONNRESET");
  assert.equal(transportCode(new Error("plain")), "");
});

await test("the same request is re-sent after a dropped connection", async () => {
  const original = globalThis.fetch;
  const sent = [];
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls += 1;
    sent.push(init.body);
    if (calls < 3) {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  try {
    const retrying = new MistralVibeAdapter(() => ({
      apiKey: "mstrl_key",
      baseURL: "https://api.mistral.ai/v1",
    }));
    const chunks = [];
    for await (const chunk of retrying.stream({
      model: "mistral-small-2603",
      messages: [{ role: "user", content: "hi" }],
    })) {
      if (chunk.type === "text-delta") chunks.push(chunk.text);
    }
    assert.equal(calls, 3);
    assert.equal(chunks.join(""), "ok");
    // The body is byte-identical on every attempt: the retry is a re-send, not a
    // fresh turn.
    assert.equal(new Set(sent).size, 1);
  } finally {
    globalThis.fetch = original;
  }

  // A socket that never answers is not an answer either, and the caller is told
  // how many attempts it took.
  let dead = 0;
  globalThis.fetch = async (_url, _init) => {
    dead += 1;
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } });
  };
  try {
    await assert.rejects(
      () => fetchWithRetry("https://api.mistral.ai/v1/chat/completions", { method: "POST" }, { backoffMs: [1] }),
      (error) => transportCode(error) === "ETIMEDOUT",
    );
    // Four attempts, then the last error is handed back untouched: the caller
    // decides how to phrase it.
    assert.equal(dead, 4);
  } finally {
    globalThis.fetch = original;
  }
});

server.close();
console.log(results.join("\n"));
