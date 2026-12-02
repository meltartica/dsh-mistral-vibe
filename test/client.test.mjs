/**
 * Client-half harness: evaluates lib/client.js the way the shell does — through
 * `window.__ModuleLoader__.load` — with a React stub and a fetch recorder.
 *
 * What it proves is the wiring the shell depends on: the registration lands in
 * `settings.section`, the page reaches the Host half over its own loopback
 * routes, and nothing tries to drive the schema form or a slot the shell does
 * not declare. Rendering itself is exercised by the running app.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = readFileSync(join(root, "lib", "client.js"), "utf8");

/* ------------------------------------------------------------------ React */

// Hooks are inert here, so a component that reads state can only be exercised
// with a seed: the index of each useState call is fixed by the component's own
// declaration order (0 = config payload, 9 = quota). Seeding is what lets the
// render reach the quota card at all — a TDZ bug in it stays invisible while
// every hook returns null.
const hookSeeds = { values: {} };
function seedHooks(values) {
  hookSeeds.values = { ...values };
  hookSeeds.cursor = 0;
}

const reactStub = {
  createElement: (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
  }),
  useState: (initial) => {
    const index = hookSeeds.cursor ?? 0;
    hookSeeds.cursor = index + 1;
    if (index in hookSeeds.values) return [hookSeeds.values[index], () => {}];
    return [typeof initial === "function" ? initial() : initial, () => {}];
  },
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  memo: (fn) => fn,
  Component: class {
    constructor(props) {
      this.props = props;
      this.state = { error: null };
    }
  },
  Fragment: "fragment",
};

/* ------------------------------------------------------------------ fetch */

const calls = [];
const responses = new Map();
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body });
  const payload = responses.get(String(url)) ?? { ok: true };
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  };
};

/* ------------------------------------------------------------ module table */

let registration;
globalThis.window = {
  // The pill measures itself on hover, so the fake window carries a viewport.
  innerWidth: 1280,
  innerHeight: 800,
  __ModuleLoader__: {
    load: (value) => {
      registration = value;
    },
  },
};

const module_ = await import(pathToFileURL(join(root, "lib", "client.js")).href);
const exported = module_.default ?? registration?.factory?.((specifier) => {
  if (specifier === "react") return reactStub;
  throw new Error(`unexpected require("${specifier}")`);
});

assert.equal(registration?.id, "dsh-mistral-vibe", "the bundle registers under the package id");
assert.equal(typeof exported, "object", "the factory returns the module exports");

/* ------------------------------------------------------------ registration */

const registrations = [];
const slotsService = {
  inject(name, callback) {
    assert.ok(
      name === "settings.section" ||
        name === "settings.section.icon" ||
        name === "conversation.input.right",
      `unexpected slot request: ${name}`,
    );
    callback();
  },
  register(meta, component) {
    registrations.push({ meta, component });
    return () => {};
  },
};

assert.equal(exported.name, "dsh-mistral-vibe");
assert.deepEqual(exported.inject, ["slots"], "waiting only on slots can never wedge the boot");
assert.equal(typeof exported.apply, "function");
assert.equal(exported.apply({ slots: slotsService }), undefined, "apply returns undefined; disposal is the loader's");

assert.equal(registrations.length, 3, "the page, its nav glyph and the allowance pill are all registered");
const cell = registrations.find((entry) => entry.meta.name === "settings.section");
const glyph = registrations.find((entry) => entry.meta.name === "settings.section.icon");
const pill = registrations.find((entry) => entry.meta.name === "conversation.input.right");
assert.ok(cell !== undefined, "the settings section is registered");
assert.ok(glyph !== undefined, "the nav glyph is registered under the same id");
assert.ok(pill !== undefined, "the allowance pill claims the composer slot");
assert.equal(pill.meta.id, "mistral-vibe-quota", "the pill uses an id of its own");
assert.equal(typeof pill.component, "function", "the pill registration renders a component");;
assert.equal(cell.meta.id, "mistral-vibe", "a fresh cell id, so no shipped section is replaced");
assert.equal(typeof cell.meta.order, "number", "order is numeric");
assert.equal(typeof cell.meta.label, "function", "the label is a thunk so it follows the locale");
assert.equal(cell.meta.label(), "Mistral Vibe");
assert.equal(typeof cell.component, "function", "the cell renders a component");
assert.equal(glyph.meta.id, "mistral-vibe", "the glyph id must equal the section id or it never renders");
const mark = glyph.component({ size: 20, active: true });
assert.equal(mark.type, "svg", "the glyph is inline SVG so it can follow currentColor");
assert.equal(mark.props.width, 20, "the glyph follows the size the shell passes");
assert.equal(glyph.component({ size: 16, active: false }).props.style.opacity, 0.72, "an inactive section dims its glyph");

// The mark is @lobehub/icons' monochrome Mistral glyph, path for path.
// Pinning the path data here is the only check that survives someone
// "tidying" the artwork later.
const LOBE_MISTRAL_MONO =
  "M3.428 3.4h3.429v3.428h3.429v3.429h-.002 3.431V6.828h3.427V3.4h3.43v13.714H24v3.429H13.714v-3.428h-3.428v-3.429h-3.43v3.428h3.43v3.429H0v-3.429h3.428V3.4zm10.286 13.715h3.428v-3.429h-3.427v3.429z";
const clientSource = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
assert.ok(clientSource.includes(`d: "${LOBE_MISTRAL_MONO}"`), "the mark draws the lobehub path verbatim");
assert.match(clientSource, /viewBox: "0 0 24 24"/, "the mark uses the lobehub artboard");
assert.match(clientSource, /fill: "currentColor"/, "the mark paints with currentColor");
assert.match(clientSource, /h\(MistralVibeMark, \{ size: 18 \}\)/, "the page header shows the mark");
assert.doesNotMatch(clientSource, /linearGradient/, "the improvised gradient tile is gone");
assert.match(clientSource, /flex-shrink:0/, "a panel never shrinks below its content inside the scrolling column");
assert.match(clientSource, /minHeight: 0,\n\t+overflowY: "auto"/, "the column scrolls instead of clipping");
assert.equal(mark.props.viewBox, "0 0 24 24", "the rendered glyph is in the artboard the artwork was drawn on");

/* -------------------------------------------------------------- rendering */

// A stub render: hooks are inert, so this is the pre-fetch state, which must be
// a real node rather than a crash. The boundary wraps the page, so render the
// page element it carries.
const boundary = cell.component();
assert.ok(boundary !== null && typeof boundary === "object", "the cell renders a boundary element");
const inner = boundary.children[0];
assert.equal(typeof inner.type, "function", "the boundary carries the page component");
const tree = inner.type(inner.props);
const flatten = (node, out = []) => {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out);
    return out;
  }
  if (typeof node !== "object") {
    out.push(String(node));
    return out;
  }
  // A function element is rendered by React, not by this walk: call it so the
  // text inside `ModelCell` / `SecretField` is part of the transcript too.
  if (typeof node.type === "function" && node.type.prototype?.isReactComponent !== true) {
    flatten(node.type(node.props), out);
  }
  flatten(node.children, out);
  return out;
};
assert.match(flatten(tree).join(" "), /Loading the Mistral Vibe route/, "the first paint is a loading state");

// A populated render. Every hook is seeded, so the body actually executes —
// the shape that crashed the page with "Cannot access 'vibeAllowance' before
// initialization" while the loading-only stub kept reporting PASS.
seedHooks({
  0: {
    displayName: "Mistral Vibe",
    route: "mistral-vibe",
    baseURL: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    build: "1.0.0+abc12345",
    hasKey: true,
    hasStudioKey: false,
    monthlyCapUSD: 150,
    apiAllowanceUSD: 15,
    disabledModels: ["ministral-8b-2512"],
    models: [
      {
        id: "mistral-large-4",
        name: "Mistral Large 4",
        contextWindow: 1048576,
        maxTokens: 262144,
        inputModalities: ["text", "image"],
        reasoning: true,
        levels: ["low", "medium", "high"],
      },
      {
        id: "glm-5-2",
        name: "glm-5-2",
        contextWindow: 262144,
        inputModalities: ["text"],
        reasoning: true,
        discovered: true,
      },
      { id: "codestral-2508", name: "Codestral 25.08", contextWindow: 256000, inputModalities: ["text"] },
    ],
  },
});
const populated = flatten(exported.MistralVibeSection()).join(" ");
seedHooks({});
assert.match(populated, /Account/, "the account row renders");
assert.match(populated, /Vibe Code/, "the chat key is labelled with the Vibe Code name");
assert.match(populated, /Studio/, "the account key is labelled with the Studio name");
assert.ok((populated.match(/\bSave\b/g) ?? []).length >= 2, "each key row carries its own save");
assert.match(populated, /Active/, "a stored key says it is active");
assert.match(populated, /Not set/, "a key that is not stored says so");
assert.doesNotMatch(populated, /••••••••/, "a stored key is not drawn as dots in an empty field");
// No destructive control on a secret: an empty field and Save is the only unset,
// so a mis-click cannot wipe a working credential.
assert.doesNotMatch(populated, /\bClear\b/, "no clear control on either key");
assert.match(populated, /(^|\s)Models(\s|$)/, "the model card renders under the bare heading");
assert.match(populated, /Mistral Large 4/, "the model list renders from the Host payload");
assert.doesNotMatch(populated, /Usage & limits/, "the removed usage card stays gone");

// The page states no prose the controls already imply: no scoping paragraph,
// no key-issuance paragraph, no route/model tally, no stored/fallback badges.
assert.doesNotMatch(populated, /scoped to the mistral-vibe route/, "the model-card explainer is gone");
assert.doesNotMatch(populated, /Mistral issues a Vibe Code key/, "the key-card explainer is gone");
assert.doesNotMatch(populated, /Mistral API catalogue/, "the catalogue subtitle is replaced by a button");
assert.doesNotMatch(populated, /·\s*\d+\s+models/, "the route tally line is gone");
assert.doesNotMatch(populated, /\b(hidden|not stored)\b/, "status badges are gone");
assert.doesNotMatch(populated, /\b(Reveal|Hide)\b/, "no separate reveal button: the eye lives inside the field");
assert.match(populated, /Refresh/, "the fetch control sits on the Models row");
// There is no token control: the routes answer any caller, so the page has
// nothing to configure for an exposed deployment.
assert.doesNotMatch(populated, /Remote access/, "the exposed-deployment card is gone");
assert.doesNotMatch(populated, /Access token/, "the token field is gone");
// The page names the host build it is talking to, so "applied" can be checked
// against "loaded": a module cached in the host process answers without a build.
assert.match(populated, /1\.0\.0\+abc12345/, "the loaded host build is on the page");

// Every row names the model and states what it can do: the ladder, the
// modality, the context window. A discovered row whose effort list the API does
// not publish says so instead of looking like a non-reasoning model.
assert.match(populated, /Mistral Large 4/, "the catalogue row still carries its display name");
assert.match(populated, /low medium high/, "the thinking ladder is on the row");
assert.match(populated, /Image/, "the modality is on the row");
assert.match(populated, /1M ctx/, "a million-token window reads as 1M, not 1024K");
assert.match(populated, /thinking \(levels unknown\)/, "a discovered reasoning model admits its unknown ladder");
assert.match(populated, /Text/, "a text-only model says so");
assert.match(populated, /Codestral 25\.08/, "a row without reasoning still shows its name");

// A row is a name and what the model can do. The "new" badge marked anything the
// endpoint had not been asked for before, which says nothing about the model and
// is not coming back: it read as a status the page could not explain.
assert.doesNotMatch(clientSource, /["']new["']/, "a model row carries no new badge");
assert.doesNotMatch(clientSource, /model\.discovered === true/, "and nothing draws one from the row flag");

// The eye control is a real button with an accessible name and a pressed state,
// and the input keeps room for the glyph so the two never overlap.
const elements = (node, out = []) => {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const child of node) elements(child, out);
    return out;
  }
  if (typeof node !== "object") return out;
  out.push(node);
  // A function-typed element is rendered by React, not by this walk: call it so
  // the leaf controls inside `Field` / `SecretField` are reachable.
  if (typeof node.type === "function" && node.type.prototype?.isReactComponent !== true) {
    elements(node.type(node.props), out);
  }
  elements(node.children, out);
  return out;
};
seedHooks({
  0: {
    displayName: "Mistral Vibe",
    route: "mistral-vibe",
    baseURL: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    hasKey: true,
    hasStudioKey: true,
    disabledModels: [],
    models: [{ id: "mistral-large-4", name: "Mistral Large 4", contextWindow: 1024, inputModalities: ["text"] }],
  },
});
const nodes = elements(exported.MistralVibeSection());
seedHooks({});
const eye = nodes.filter((node) => node.type === "button" && /key$/.test(node.props?.["aria-label"] ?? ""));
assert.equal(eye.length, 2, "each secret field owns exactly one eye toggle");
assert.equal(typeof eye[0].props.onClick, "function", "the eye toggles its field");
assert.equal(eye[0].props["aria-pressed"], false, "a masked field reports the un-pressed state");
const passwordFields = nodes.filter((node) => node.type === "input" && node.props?.type === "password");
assert.equal(passwordFields.length, 2, "every secret starts masked");
assert.equal(passwordFields[0].props.style.paddingRight, 34, "the input reserves room for the eye glyph");

// The capability line states what the model can do; it is not a control. Every
// level the model takes is drawn the same way, no level is ever marked selected,
// and the two glyphs sit beside the modality and the window.
seedHooks({
	0: {
		displayName: "Mistral Vibe",
		route: "mistral-vibe",
		baseURL: "https://api.mistral.ai/v1",
		hasKey: true,
		hasStudioKey: true,
		disabledModels: [],
		models: [
			{
				id: "ladder",
				name: "Ladder",
				contextWindow: 1048576,
				inputModalities: ["text", "image"],
				reasoning: true,
				levels: ["off", "low", "high", "max"],
			},
			{ id: "plain", name: "Plain", contextWindow: 262144, inputModalities: ["text", "pdf"] },
		],
	},
});
const badgeTree = exported.MistralVibeSection();
const badgeNodes = elements(badgeTree);
const badgeText = flatten(badgeTree).join(" ");
seedHooks({});
const levelSpans = badgeNodes.filter(
	(node) =>
		node.type === "span" &&
		Array.isArray(node.children) &&
		node.children.length === 1 &&
		["off", "low", "high", "max"].includes(node.children[0]),
);
assert.equal(levelSpans.length, 4, "every level the model takes is on the row");
for (const span of levelSpans) {
	assert.equal(
		span.props.style.background,
		undefined,
		`the ${span.children[0]} level carries no fill: a level is a capability, not a choice`,
	);
	assert.equal(span.props.style.color, undefined, `the ${span.children[0]} level carries no selected ink`);
}
assert.equal(
	levelSpans.filter((span) => span.props.style.borderLeft !== undefined).length,
	3,
	"the levels are divided by hairlines instead of four separate pills",
);
assert.match(badgeText, /Image/, "a model that reads images says so");
assert.match(badgeText, /PDF/, "a model that takes a document names that too");
assert.match(badgeText, /\bText\b/, "a text-only model says that instead");
assert.doesNotMatch(badgeText, /text \+ image/, "the old prose form is gone");

// A pill is a pill because of its hairline. The theme has no
// `border-secondary`, and an undefined custom property voids the whole
// declaration at computed time, which is how the badges read as loose text.
assert.doesNotMatch(clientSource, /--dsw-alias-border-secondary/, "no token the theme does not define");
assert.doesNotMatch(clientSource, /--dsw-alias-state-accent-primary/, "the accent alias is brand-primary");
assert.match(
	clientSource,
	/border: "1px solid var\(--dsw-alias-border-l2, rgba\(127, 127, 127, 0\.32\)\)"/,
	"every pill keeps a literal fallback hairline",
);
assert.match(clientSource, /contextLabel\(model\.contextWindow\)/, "the window is formatted, not divided");
assert.match(
	clientSource,
	/background: "var\(--dsw-alias-bg-layer-2, rgba\(127, 127, 127, 0\.08\)\)"/,
	"a pill carries a surface, so it reads as a chip on any theme",
);
const glyphs = badgeNodes.filter((node) => node.type === "svg" && node.props?.width === 12);
// Two window glyphs (one per seeded row) plus one mark per modality: text,
// image and pdf on the first row, text on the second.
assert.equal(glyphs.length, 6, "every badge that names a thing also draws its mark");
for (const name of ["TextIcon", "ImageIcon", "FileIcon", "AudioIcon", "VideoIcon"]) {
	assert.match(source, new RegExp(`function ${name}\\(`), `${name} exists for its modality`);
}
assert.match(source, /const MODALITY_MARKS = \{/, "each modality names its mark");
assert.match(source, /Mark === undefined \? null : h\(Mark, \{ key: "mark" \}\)/, "a cell draws the mark beside the word");

// The primary button wears the shell's button pair. The brand alias resolves to
// a near-white fill in the dark theme, so a hardcoded white label made the
// Sign in button a blank white block; both halves of the pair come from the
// shell's own stylesheet now.
assert.ok(
	clientSource.includes(
		".mv-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}",
	),
	"the primary fill and its label come from the button tokens",
);
assert.doesNotMatch(source, /brand-primary, #4d6bfe/, "no foreign brand blue is left");

// Type sizes come from the shell's own recipe: a 14px field with a 22px line,
// and 12px row labels, so a field is never smaller than the label beside it.
assert.ok(
	clientSource.includes("font-size:14px;line-height:22px"),
	"the field is the settings page's 14px field",
);
assert.match(source, /fontSize: 12,\n\t+fontWeight: 500,\n\t+lineHeight: "18px"/, "a row label is the settings page's label");


// Both credentials must be on the page: Mistral issues a Vibe Code key and a
// Studio key separately, and only the Studio key can read the account.
for (const needle of [
  "Vibe Code",
  "Studio",
]) {
  assert.ok(source.includes(needle), `the page must mention "${needle}"`);
}
assert.ok(!/apiKeyEnv\b[^\n]*input/.test(source), "the page must not expose the env-var name as an input");

// A shell with no slots service must not throw.
assert.equal(exported.apply({}), undefined, "a service-less context is a no-op, not a crash");
assert.equal(exported.apply({ get: () => undefined }), undefined, "ctx.get fallback is also a no-op");

/* ------------------------------------------------------------- data plane */

assert.match(source, /\/mistral-vibe\/config/, "the page reads and writes through the Host route");

// A model checkbox paints its own click. The write is one row; the list came
// from a network read, so routing the toggle through a reload made unchecking
// a model feel stuck for seconds.
assert.match(source, /setState\(\(previous\) =>/, "a toggle updates the document it already has");
assert.doesNotMatch(source, /void save\(\{ disabledModels: next \}/, "a toggle does not wait on the catalogue");
assert.match(source, /\/mistral-vibe\/discover/, "model discovery is a Host route, not a browser call to Mistral");
assert.match(source, /cache: "no-store"/, "the page never reads a stale config");

// The two rejected shapes must not come back.
assert.doesNotMatch(source, /plugins\.row\.config/, "the row-config slot is not the settings page");
assert.doesNotMatch(source, /form\.mutate/, "the page owns no schema form");
assert.doesNotMatch(source, /configForms/, "the page does not depend on configForms");
assert.doesNotMatch(source, /require\("@deepseek-ai/, "no harness UI package is required at runtime");

assert.doesNotMatch(source, /mistral-vibe\/limits/, "no limits route is read: the card was removed");
assert.doesNotMatch(source, /Usage & limits/, "the usage card is gone");
assert.doesNotMatch(source, /billing\/subscription|readSubscription/, "no billing read remains");
assert.doesNotMatch(source, /quotaCard|planFields/, "its renderers are gone too");

/* ------------------------------------------------------------- quota pill */

// The slot's owner share is `{}`, but the shell still hands every entry the
// Session standard kit, so these renders pass nothing and the pill must still
// stand on its own: only the visibility rule looks further.
const BUDGETS = {
  api: { used: 0, limit: 15, remaining: 15, percentage: 0, currency: "USD", resetAt: "2026-12-01T00:00:00Z", payg: false },
  vibe: { used: 11.69, limit: 150, remaining: 138.31, percentage: 7.79, currency: "USD", resetAt: "2026-12-01T00:00:00Z", payg: false },
};

seedHooks({ 0: { budgets: BUDGETS, spends: "api" }, 1: null });
const apiPill = flatten(elements(exported.QuotaPill({}))).join(" ");
assert.match(apiPill, /API/, "the pill names the bucket it shows");
assert.match(apiPill, /\$0\.00 \/ \$15\.00/, "a pasted key debits the API allowance, so that is the number");

// A credential command is how usage still lands on the Vibe allowance.
seedHooks({ 0: { budgets: BUDGETS, spends: "vibe" }, 1: null });
assert.match(
  flatten(elements(exported.QuotaPill({}))).join(" "),
  /Vibe \$11\.69 \/ \$150\.00/,
  "a minted credential puts the Vibe allowance first",
);

// The panel is a DOM element on document.body, not a React child of the composer:
// the docked composer clips and transforms its children, and this half is handed
// React without react-dom, so there is no portal to reach for.
const textOf = (node) => [node.textContent, ...(node.children ?? []).map(textOf)].join(" ");
const fakeDocument = () => ({
  createElement(tag) {
    return {
      tag,
      style: {},
      children: [],
      textContent: "",
      attrs: {},
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      setAttribute(name, value) {
        this.attrs[name] = value;
      },
    };
  },
});
const placedAt = { left: 600, top: 500, right: 700, bottom: 522 };
const viewport = { innerWidth: 1280, innerHeight: 800 };
const built = exported.buildAllowancePanel(
  fakeDocument(),
  BUDGETS,
  exported.primaryBucket(BUDGETS, "api"),
  placedAt,
  viewport,
  244,
);
assert.equal(built.panel.attrs.role, "tooltip", "the panel is announced as a tooltip");
const panelText = textOf(built.panel);
assert.match(panelText, /Vibe Code/, "the panel names both buckets");
assert.match(panelText, /\$11\.69 \/ \$150\.00/, "…including the one the pill left out");
assert.match(panelText, /API \/ Studio/, "the bucket the pill shows is labelled the same way");
assert.match(panelText, /Resets 2026-12-01/, "the reset date is readable somewhere");
assert.match(panelText, /USD/, "and the currency it is denominated in");
// Position is decided at build time from the pill's rect alone, so the panel is right
// on its first paint instead of flashing at (0, 0).
assert.equal(built.panel.style.right, "580px", "the panel's right edge follows the pill");
assert.equal(built.panel.style.bottom, "308px", "it opens above the pill by default");
assert.equal(built.panel.style.maxHeight, "492px", "and is capped to the room it has");
assert.equal(built.panel.style.top, "", "the opposite edge is cleared, so both never apply");
assert.equal(exported.buildAllowancePanel(undefined, BUDGETS, BUDGETS.api, placedAt, viewport), undefined, "no document, no panel");
assert.equal(exported.buildAllowancePanel(fakeDocument(), null, undefined, placedAt, viewport), undefined, "no reading, no panel");

// One bucket alone still renders; nothing at all renders nothing.
seedHooks({ 0: { budgets: { vibe: BUDGETS.vibe }, spends: "api" }, 1: null });
assert.match(
  flatten(elements(exported.QuotaPill({}))).join(" "),
  /Vibe \$11\.69/,
  "the surviving bucket stands in for the one that is missing",
);
// Placement is pure CSS arithmetic on the pill's rect, so it can be checked without a
// browser. Every case here is one the old `left: min(anchor.left, innerWidth - width - 8)`
// got wrong.
const pillBox = { left: 600, top: 500, right: 700, bottom: 522 };
assert.deepEqual(
  exported.tooltipPlacement(pillBox, { innerWidth: 1280, innerHeight: 800 }),
  { right: 580, bottom: 308, maxHeight: 492 },
  "the panel's right edge follows the pill and it sits above, height-independent",
);

// A sidebar narrows the column: the right edge still follows the pill, and the panel
// never leaves the viewport on the right.
assert.equal(
  exported.tooltipPlacement(pillBox, { innerWidth: 500, innerHeight: 800 }).right,
  8,
  "a narrow column keeps the panel inside the right margin instead of detaching it",
);

// No room above: it anchors below the pill instead of hanging over the top edge.
assert.deepEqual(
  exported.tooltipPlacement({ ...pillBox, top: 40, bottom: 62 }, { innerWidth: 1280, innerHeight: 800 }),
  { right: 580, top: 70, maxHeight: 730 },
  "a pill near the top edge puts the panel below itself",
);

// The bottom of the composer: there is no room below, so it goes back above.
assert.deepEqual(
  exported.tooltipPlacement({ ...pillBox, top: 740, bottom: 762 }, { innerWidth: 1280, innerHeight: 800 }),
  { right: 580, bottom: 68, maxHeight: 732 },
  "a pill at the bottom of the window still opens upwards",
);

// No measurement means no hidden first frame: the panel is placed on the first paint.
assert.doesNotMatch(source, /visibility: "hidden"/, "the panel is not parked hidden while it measures");
assert.match(source, /doc\.body\.appendChild\(panel\)/, "the panel is mounted on the body, outside the composer");
assert.match(source, /panel\.remove\(\)/, "and taken off again when the pointer leaves");
assert.match(source, /addEventListener\("resize"/, "a resize re-anchors the panel");
// A render that shows nothing must take the same number of hooks as one that shows a
// reading: a hook after an early return makes React throw error #310 and the pill
// disappears from the composer entirely.
seedHooks({ 0: null });
elements(exported.QuotaPill({}));
const emptyHooks = hookSeeds.cursor;
seedHooks({ 0: { budgets: BUDGETS, spends: "api" }, 1: { left: 100, top: 500, right: 220, bottom: 522 } });
elements(exported.QuotaPill({}));
assert.equal(
  hookSeeds.cursor,
  emptyHooks,
  "the hook order is identical whether or not there is a reading to show",
);

// A read the route could not complete is information: name the reason instead of
// hiding the pill and letting the composer look like there was nothing to show.
seedHooks({ 0: { budgets: null, spends: "api", source: "unavailable", error: "MISSING_CREDENTIAL" }, 1: null });
const unavailable = elements(exported.QuotaPill({}));
assert.match(flatten(unavailable).join(" "), /allowance —/, "an unreadable allowance still shows");
assert.match(
  unavailable[0].props.title,
  /No Studio key/,
  "the reason the reading is missing is on the pill",
);
assert.match(unavailable[0].props.style.borderStyle, /dashed/, "and it reads as muted, not as a number");
seedHooks({ 0: { budgets: null, spends: "api", source: "unavailable", error: "AUTH" }, 1: null });
assert.match(
  elements(exported.QuotaPill({}))[0].props.title,
  /see_org_inference_usage/,
  "a 403 names the permission the key lacks",
);
// The rule itself: "always" and "off" ignore the selection, "selected" compares
// the Session's route with this plugin's two ids, and a selection nobody can read
// counts as ours rather than hiding the meter.
const ROUTES = ["mistral-vibe", "mistral-vibe-studio"];
assert.equal(exported.pillWanted("always", ROUTES, { provider: "other", model: "m" }), true, "always shows");
assert.equal(exported.pillWanted("off", ROUTES, { provider: "mistral-vibe", model: "m" }), false, "off hides");
assert.equal(
	exported.pillWanted("selected", ROUTES, { provider: "mistral-vibe", model: "m" }),
	true,
	"a model of this route keeps the pill",
);
assert.equal(
	exported.pillWanted("selected", ROUTES, { provider: "mistral-vibe-studio", model: "m" }),
	true,
	"the Studio route is this plugin's route too",
);
assert.equal(
	exported.pillWanted("selected", ROUTES, { provider: "other", model: "m" }),
	false,
	"another route's model hides the pill",
);
assert.equal(exported.pillWanted("selected", ROUTES, undefined), true, "an unreadable selection shows it");
assert.equal(exported.pillWanted("selected", undefined, { provider: "other", model: "m" }), true, "an unread host shows it");

// And the gate is what the render actually applies.
const pillData = { budgets: BUDGETS, spends: "api", visibility: "selected", providers: ROUTES };
seedHooks({ 0: pillData, 1: null, 3: "selected" });
assert.equal(
	exported.QuotaPill({ useProjection: () => ({ next: { provider: "other", model: "m" }, lastUsed: null }) }),
	null,
	"a Session on another route draws no pill",
);
seedHooks({ 0: pillData, 1: null, 3: "selected" });
assert.match(
	flatten(elements(exported.QuotaPill({ useProjection: () => ({ next: { provider: "mistral-vibe", model: "m" }, lastUsed: null }) }))).join(" "),
	/\$0\.00 \/ \$15\.00/,
	"the same Session on this route draws it",
);
seedHooks({ 0: { ...pillData, visibility: "off" }, 1: null, 3: "off" });
assert.equal(
	exported.QuotaPill({ useProjection: () => ({ next: { provider: "mistral-vibe", model: "m" }, lastUsed: null }) }),
	null,
	"the setting alone can hide the pill",
);
// A rule that arrives after the pill mounted reaches it: the page writes the
// store and every mounted pill re-reads.
exported.notePillVisibility("off");
seedHooks({ 0: { ...pillData, visibility: "off" }, 1: null });
assert.equal(
	exported.QuotaPill({ useProjection: () => ({ next: { provider: "mistral-vibe", model: "m" }, lastUsed: null }) }),
	null,
	"a saved rule reaches a pill that was already mounted",
);
exported.notePillVisibility(undefined);

seedHooks({});
assert.equal(exported.QuotaPill({}), null, "nothing has loaded yet, so nothing is drawn");
assert.equal(exported.primaryBucket(undefined, "api"), undefined, "an absent snapshot picks nothing");
assert.equal(exported.primaryBucket({ api: BUDGETS.api }, "vibe").label, "API", "the label follows the bucket shown");

// Where the pill belongs is the only thing it reads from the session, and it
// reads it through the kit rather than inventing a second source.
assert.match(source, /props\.useProjection/, "the pill asks the kit for the projection hook");
assert.match(source, /useProjection\("modelSelection"\)/, "the selection is the one projection it wants");
assert.match(source, /if \(!pillWanted\(visibility, providers, selection\)\) return null;/, "the rule gates the render");
assert.match(source, /cache: "no-store"/, "the pill's poll never reads a stale allowance");
assert.match(source, /class PillBoundary extends React\.Component/, "a throw in the pill is contained");
assert.match(source, /position: "fixed"/, "the tooltip escapes the composer's overflow box");

// The sign-in card: a key or an account, and the account path only asks for a
// browser round trip. The token never touches this page.
assert.match(source, /const AUTH_URL = "\/mistral-vibe\/auth"/, "the page reads the sign-in status route");
assert.match(source, /AUTH_LOGIN_URL/, "the page starts a sign-in through the host");
assert.match(source, /AUTH_SIGNOUT_URL/, "the page can forget a sign-in");
assert.match(populated, /Mistral account/, "the account mechanism is offered");
assert.doesNotMatch(populated, /Opens Mistral's own sign-in page/, "the card carries no explainer");
assert.doesNotMatch(populated, /The keys below are used/, "key mode names no credential twice");
assert.doesNotMatch(populated, /Sign in with Mistral/, "the button is hidden while a key is in use");
assert.doesNotMatch(populated, /signed in|Signed in/i, "a key-mode page claims no session");

// With the account mechanism selected the card asks for the browser sign-in,
// and a stored session is described instead of offered again.
seedHooks({
  0: {
    displayName: "Mistral Vibe",
    baseURL: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    authMode: "oidc",
    hasKey: false,
    hasStudioKey: false,
    disabledModels: [],
    models: [],
  },
  9: { mode: "oidc", issuer: "https://auth.mistral.ai", signedIn: false, pending: false },
});
const account = flatten(exported.MistralVibeSection()).join(" ");
seedHooks({
  0: {
    displayName: "Mistral Vibe",
    baseURL: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    authMode: "oidc",
    hasKey: false,
    hasStudioKey: false,
    disabledModels: [],
    models: [],
  },
  9: {
    mode: "oidc",
    issuer: "https://auth.mistral.ai",
    signedIn: true,
    email: "who@example",
    expiresAt: Date.now() + 3600 * 1000,
  },
});
const signedIn = flatten(exported.MistralVibeSection()).join(" ");
// The advanced block: a User-Agent picker, the two image numbers that are worth
// a knob, and no edge width — that one is derived from the request itself.
seedHooks({ 0: {
    displayName: "Mistral Vibe",
    baseURL: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    authMode: "oidc",
    hasKey: true,
    hasStudioKey: false,
    disabledModels: [],
    models: [],
    userAgent: "vibe",
    userAgents: [
      { value: "default", label: "DeepSeek Harness" },
      { value: "vibe", label: "Vibe 3.2.0" },
      { value: "vibe-plain", label: "Vibe, bare 3.2.0" },
    ],
  }, 9: { mode: "oidc", issuer: "https://auth.mistral.ai", signedIn: false }, 10: true, 11: {} });
const advanced = flatten(exported.MistralVibeSection()).join(" ");
seedHooks({});
assert.match(advanced, /User agent/, "the user agent is a choice, not a checkbox");
assert.match(advanced, /Vibe 3\.2\.0/, "the picker lists the official client's strings");
assert.match(advanced, /DeepSeek Harness/, "and this harness's own string");
assert.doesNotMatch(advanced, /Edge px/, "the edge width is derived, so it has no knob");
assert.match(advanced, /Images/, "the image budget keeps a short label");
assert.match(advanced, /KB max/, "and every word it does keep says something");
assert.match(advanced, /keep last/, "the retention count says what it keeps");
assert.match(advanced, /batches/, "and what it counts");
assert.doesNotMatch(advanced, /KB per image/, "the old sentence is gone");
assert.doesNotMatch(advanced, /message batches/, "so is the old wording");
assert.match(advanced, /Base URL/, "the endpoint lives here, not in a panel of its own");
assert.equal(
	clientSource.split('"Base URL"').length - 1,
	1,
	"there is exactly one endpoint field on the page",
);
assert.ok(
	clientSource.indexOf('"Base URL"') < clientSource.indexOf('"User agent"'),
	"and it sits above the user agent",
);
assert.match(source, /state\.userAgents/, "the picker renders the list the host offers");

// The fields and buttons are the settings page's own, not a local invention:
// one injected stylesheet holds the declarations an inline style cannot express.
const shellCss = clientSource.slice(
	clientSource.indexOf("const SHELL_CSS = ["),
	clientSource.indexOf('].join("");', clientSource.indexOf("const SHELL_CSS = [")),
);
assert.ok(shellCss.length > 0, "the shell's field recipe is present");
for (const declaration of [
	"border:.5px solid var(--dsw-alias-border-l4)",
	"border-radius:var(--dsw-radius-md)",
	"height:32px",
	"background:var(--dsw-alias-bg-layer-1)",
	"font-size:14px",
	".mv-field:focus",
	".mv-field::placeholder",
	".mv-button{",
	"height:36px",
	"border:.5px solid var(--dsw-alias-settings-card-stroke)",
]) {
	assert.ok(shellCss.includes(declaration), `the field recipe carries ${declaration}`);
}
assert.match(clientSource, /function ensureShellStyles\(\)/, "the recipe is injected once");
assert.match(clientSource, /document\.getElementById\("dsh-mistral-vibe-shell"\)/, "and only once");
assert.match(source, /className: FIELD_CLASS/, "every text field is that field");
assert.match(source, /className: CARD_CLASS/, "every panel is that card");
assert.match(source, /className: BUTTON_CLASS/, "every quiet button is that button");
assert.match(source, /className: PRIMARY_CLASS/, "and the sign-in button is the primary one");
assert.doesNotMatch(source, /border: "1px solid var\(--dsw-alias-border-l1\)"/, "no field hand-rolls its border");

// A workspace picker only exists when the account has more than one: a single
// workspace needs no decision, and the organization follows the choice.
seedHooks({
  0: {
    displayName: "Mistral Vibe",
    baseURL: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    authMode: "oidc",
    hasKey: true,
    hasStudioKey: false,
    disabledModels: [],
    models: [],
    userAgent: "vibe",
    userAgents: [
      { value: "default", label: "DeepSeek Harness" },
      { value: "vibe", label: "Vibe 3.2.0" },
      { value: "vibe-plain", label: "Vibe, bare 3.2.0" },
    ],
  },
  9: {
    mode: "oidc",
    issuer: "https://auth.mistral.ai",
    signedIn: true,
    email: "who@example",
    workspaceId: "ws-a",
    workspaces: [
      { id: "ws-a", organizationId: "org-a", name: "Team A" },
      { id: "ws-b", organizationId: "org-b", name: "Team B" },
    ],
  },
  10: true,
  11: {},
});
const twoWorkspaces = flatten(exported.MistralVibeSection()).join(" ");
seedHooks({
  0: {
    displayName: "Mistral Vibe",
    baseURL: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    authMode: "oidc",
    hasKey: true,
    hasStudioKey: false,
    disabledModels: [],
    models: [],
    userAgent: "vibe",
    userAgents: [
      { value: "default", label: "DeepSeek Harness" },
      { value: "vibe", label: "Vibe 3.2.0" },
      { value: "vibe-plain", label: "Vibe, bare 3.2.0" },
    ],
  },
  9: {
    mode: "oidc",
    issuer: "https://auth.mistral.ai",
    signedIn: true,
    email: "who@example",
    workspaceId: "ws-a",
    workspaces: [{ id: "ws-a", organizationId: "org-a", name: "Team A" }],
  },
  10: true,
  11: {},
});
const oneWorkspace = flatten(exported.MistralVibeSection()).join(" ");
seedHooks({});
assert.match(twoWorkspaces, /Workspace/, "two workspaces are a choice");
assert.match(twoWorkspaces, /Team B/, "the picker names them");
assert.doesNotMatch(oneWorkspace, /Team A/, "one workspace is not a choice");
assert.match(source, /workspaceChoices\.length > 1/, "the row hides itself while there is nothing to pick");
assert.doesNotMatch(source, /"Organization"/, "the organization follows the workspace instead of being typed");

seedHooks({});
assert.match(account, /Sign in with Mistral/, "the account path offers the sign-in");
assert.doesNotMatch(account, /Not signed in/, "an empty session states nothing the button already says");
assert.doesNotMatch(account, /ID token|loopback/, "the account path explains nothing the button implies");
assert.doesNotMatch(account, /Sign out/, "nothing to sign out of yet");
assert.match(signedIn, /who@example/, "a stored session names its account");
assert.doesNotMatch(signedIn, /Signed in as/, "and states nothing around the name");

// Switching mechanism is one stored field, so the segment answers the click and
// the write follows: a full config read in front of it made the control feel
// like a form being submitted.
assert.match(
	source,
	/setState\(\(previous\) => \(previous === null \? previous : \{ \.\.\.previous, authMode: mode \}\)\)/,
	"the switch paints itself before the write",
);
assert.doesNotMatch(source, /Using your Mistral account/, "no sentence announces the switch");
assert.doesNotMatch(source, /Signed out\./, "no sentence announces the sign-out");
// A save has one outcome and one place to report it: the error line. The Refresh
// button answers in place instead of printing a sentence under the list.
assert.doesNotMatch(source, /setNotice/, "no status sentence survives");
assert.doesNotMatch(source, /error\.length > 0 \|\| notice\.length > 0/, "the status line is only for failures");
assert.match(
	source,
	/refreshLabel\.length > 0 \? refreshLabel : "Refresh"/,
	"the button carries the answer and then goes back to Refresh",
);
assert.match(source, /const REFRESH_LABEL_MS = 2400;/, "the answer is temporary");
assert.match(source, /"Up to date"/, "an unchanged list says so");
assert.match(source, /\`Added \${added} model\${added === 1 \? "" : "s"}\`/, "a changed list counts what came in");
assert.match(source, /flashLabel\("Offline"\)/, "an unreachable catalogue says so instead of counting models");
assert.match(source, /clearTimeout\(REFRESH_LABEL_TIMER\)/, "the label timer is cleared, not leaked");

assert.match(signedIn, /Sign out/, "a stored session can be forgotten");
assert.doesNotMatch(signedIn, /Sign in with Mistral/, "no re-sign-in while a session is stored");

// One tab, opened by the host: the page used to open a second one, and a second
// tab on the same state token is a failed sign-in.
assert.doesNotMatch(source, /window\.open/, "the page opens no tab of its own");
assert.match(source, /payload\?\.opened === false/, "the page learns whether a tab really opened");
assert.match(source, /if \(payload\?\.opened === false\) setSignInUrl\(url\)/, "the address is kept only when nothing opened");
assert.match(source, /setInterval\(\(\) => \{[\s\S]{0,40}void reloadAuth\(\);/, "the page asks until the sign-in lands");
assert.match(source, /\}, 2000\);/, "the poll has a period");
assert.match(source, /auth !== null && auth\.pending === true/, "the poll runs only while a sign-in is open");

// A failure is an alert that closes, not a line of text under the header.
assert.match(source, /\.mv-alert\{box-sizing:border-box/, "the alert has its own rules");
assert.match(source, /className: "mv-alert", role: "alert"/, "the message is announced as an alert");
assert.match(source, /"aria-label": "Dismiss"/, "the alert can be closed");
assert.match(source, /auth\?\.expired === true/, "an expired session says so");
assert.match(source, /The account session expired\. Sign in again\./, "and says what to do");

console.log("PASS client half registers the settings.section page Mistral Vibe");
console.log("PASS the nav glyph is registered under the same id (settings.section.icon)");
console.log("PASS the page talks to /mistral-vibe/config and /mistral-vibe/discover");
console.log("PASS no schema form, no plugins.row.config, no harness UI imports");
console.log("PASS a populated render shows both key cards and the model list");
console.log("PASS the sign-in card offers an account and describes the stored session");
console.log("PASS the advanced block picks a user agent and hides a workspace that is not a choice");
console.log("PASS the quota pill needs no props and shows the allowance this route debits");
console.log("PASS the pill shows where the page says, and follows a Session on another route");
console.log(`PASS apply() is inert without services (${calls.length} fetch calls at import)`);
