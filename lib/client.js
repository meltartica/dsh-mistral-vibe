/**
 * dsh-mistral-vibe client: the "Mistral Vibe" settings page.
 *
 * Shipped as a built lazy-CJS half: the loader registers this factory and calls
 * it at materialization, so every import resolves from the shell's module table.
 * The page owns no Harness schema form — it talks to the Host half over the
 * loopback routes that half registers (`/mistral-vibe/config`,
 * `/mistral-vibe/discover`), exactly like the MCP Servers settings page.
 */
window.__ModuleLoader__.load({
	id: "dsh-mistral-vibe",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const h = React.createElement;

		const CONFIG_URL = "/mistral-vibe/config";
		const DISCOVER_URL = "/mistral-vibe/discover";
/** How long the Refresh button keeps its own answer before it says Refresh again. */
const REFRESH_LABEL_MS = 2400;
let REFRESH_LABEL_TIMER;
		const AUTH_URL = "/mistral-vibe/auth";
		const AUTH_LOGIN_URL = "/mistral-vibe/auth/login";
		const AUTH_SIGNOUT_URL = "/mistral-vibe/auth/signout";
		// One sign-in at a time per page: the callback port is fixed, and a second
		// click would otherwise open a second tab whose link is already dead.
		let SIGN_IN_IN_FLIGHT = false;

		// The settings page in this shell draws a 32px field with a hairline border
		// and a 36px button, and so does this page: the declarations below are
		// copied from that page's own stylesheet instead of invented here. Only the
		// states an inline style cannot reach (focus, placeholder, hover, disabled)
		// need a real rule, so they live in one injected stylesheet.
		const FIELD_CLASS = "mv-field";
		const BUTTON_CLASS = "mv-button mv-small";
		const PRIMARY_CLASS = "mv-button mv-primary";
		const CARD_CLASS = "mv-card";
		const GROUP_CLASS = "mv-group";
		const SEGMENT_ON_CLASS = "mv-segment mv-segment-on";
		const SEGMENT_OFF_CLASS = "mv-segment";
		const SHELL_CSS = [
			".mv-field{box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);width:100%;height:32px;font:inherit;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:0 10px;font-size:14px;line-height:22px}",
			".mv-field:focus{border-color:var(--dsw-alias-state-business-primary);outline:none}",
			".mv-field::placeholder{color:var(--dsw-alias-label-dimmed)}",
			".mv-field:disabled{opacity:.6;cursor:default}",
			"select.mv-field{cursor:pointer;max-width:240px}",
			".mv-button{box-sizing:border-box;border-radius:var(--dsw-radius-md);height:36px;font:inherit;cursor:pointer;border:none;display:inline-flex;justify-content:center;align-items:center;gap:4px;padding:0 14px;font-size:14px;line-height:22px}",
			".mv-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}",
			".mv-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}",
			".mv-button:not(.mv-primary){border:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);background:0 0}",
			".mv-button:not(.mv-primary):hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid)}",
			".mv-button:disabled{opacity:.4;cursor:default}",
			".mv-small{height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm)}",
			".mv-card{box-sizing:border-box;border:.5px solid var(--dsw-alias-settings-card-stroke);background:var(--dsw-alias-settings-card-fill);border-radius:var(--dsw-radius-xl);display:flex;flex-direction:column;flex-shrink:0;min-width:0;overflow:hidden}",
			".mv-group{display:inline-flex;gap:2px;padding:2px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l4)}",
			".mv-segment{box-sizing:border-box;border:none;border-radius:var(--dsw-radius-sm);height:28px;padding:0 12px;font:inherit;font-size:12px;line-height:18px;background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer}",
			".mv-segment:hover:not(:disabled):not(.mv-segment-on){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
			".mv-segment-on{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}",
			".mv-segment:disabled{opacity:.4;cursor:default}",
			".mv-alert{box-sizing:border-box;display:flex;align-items:flex-start;gap:8px;margin:0 14px 10px;padding:8px 10px;border:.5px solid var(--dsw-alias-state-error-primary);border-radius:var(--dsw-radius-md);color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;flex-shrink:0}",
			".mv-alert-body{flex:1 1 auto;min-width:0;word-break:break-word}",
			".mv-alert a{color:inherit;word-break:break-all}",
			".mv-alert-close{box-sizing:border-box;flex:none;border:none;background:0 0;color:inherit;cursor:pointer;padding:0;width:16px;height:18px;font:inherit;line-height:18px;opacity:.7}",
			".mv-alert-close:hover{opacity:1}",
		].join("");
		function ensureShellStyles() {
			if (typeof document === "undefined" || document === null) return;
			if (typeof document.getElementById !== "function" || typeof document.createElement !== "function") return;
			if (document.getElementById("dsh-mistral-vibe-shell") !== null) return;
			const node = document.createElement("style");
			node.id = "dsh-mistral-vibe-shell";
			node.textContent = SHELL_CSS;
			const host = document.head ?? document.body;
			if (host === null || host === undefined) return;
			host.appendChild(node);
		}
		ensureShellStyles();
		const dimTextStyle = {
			fontSize: 12,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-tertiary)",
		};
		const hintStyle = {
			margin: 0,
			fontSize: 12,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-tertiary)",
		};
		/**
 * A context window in the unit people read: whole millions once there is one,
 * thousands below that. 1048576 is "1M ctx", not "1024K ctx".
 */
function contextLabel(contextWindow) {
	if (typeof contextWindow !== "number" || !(contextWindow > 0)) return undefined;
	const millions = contextWindow / 1048576;
	if (millions >= 1) {
		const rounded = Math.round(millions * 10) / 10;
		return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}M ctx`;
	}
	return `${Math.round(contextWindow / 1024)}K ctx`;
}

		const rowBaseStyle = {
			display: "flex",
			alignItems: "center",
			gap: 10,
			padding: "9px 12px",
			minWidth: 0,
		};
		const rowLabelStyle = {
			flex: "0 0 104px",
			fontSize: 12,
			fontWeight: 500,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-secondary)",
			whiteSpace: "nowrap",
		};
		const dividerStyle = {
			height: 1,
			background: "var(--dsw-alias-border-l1)",
			marginLeft: 12,
		};
		const checkboxStyle = {
			width: 15,
			height: 15,
			margin: 0,
			flex: "0 0 auto",
			accentColor: "var(--dsw-alias-button-primary-fill)",
			cursor: "pointer",
		};
		const disclosureStyle = {
			display: "flex",
			alignItems: "center",
			gap: 6,
			width: "100%",
			boxSizing: "border-box",
			padding: "9px 12px",
			font: "inherit",
			fontSize: 13,
			textAlign: "left",
			border: "none",
			background: "transparent",
			color: "var(--dsw-alias-label-secondary)",
			cursor: "pointer",
		};
		const chevronStyle = {
			display: "inline-block",
			fontSize: 14,
			lineHeight: "14px",
			transition: "transform 120ms ease",
			color: "var(--dsw-alias-label-tertiary)",
		};
		const metaStyle = {
  fontSize: 11,
  lineHeight: "16px",
  color: "var(--dsw-alias-label-tertiary)",
};

const monoStyle = {
			fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
			fontSize: 11,
			color: "var(--dsw-alias-label-tertiary)",
		};


		function EyeIcon(props) {
			const open = props.open === true;
			const common = {
				width: props.size ?? 16,
				height: props.size ?? 16,
				viewBox: "0 0 24 24",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.6,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				focusable: "false",
			};
			const outline = h("path", {
				key: "outline",
				d: "M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12Z",
			});
			const pupil = h("circle", { key: "pupil", cx: 12, cy: 12, r: 2.7 });
			const slash = h("path", { key: "slash", d: "M4 4.5 20 19.5" });
			return h("svg", common, ...(open ? [outline, pupil] : [outline, slash]));
		}

		/**
		 * A password input with its own open/close eye control: the glyph sits
		 * inside the field, so the row keeps no separate Show/Hide button and
		 * no stored/fallback badge beside it.
		 */
		function SecretField(props) {
			const open = props.open === true;
			return h(
				"div",
				{ style: { position: "relative", display: "flex", alignItems: "center", flex: "1 1 auto", minWidth: 0 } },
				h("input", {
					type: open ? "text" : "password",
					value: props.value,
					placeholder: props.placeholder,
					autoComplete: "off",
					spellCheck: false,
					onChange: props.onChange,
					className: FIELD_CLASS,
					style: { paddingRight: 34 },
				}),
				h(
					"button",
					{
						type: "button",
						onClick: props.onToggle,
						title: open ? "Hide key" : "Show key",
						"aria-label": open ? "Hide key" : "Show key",
						"aria-pressed": open,
						style: {
							position: "absolute",
							right: 3,
							top: "50%",
							transform: "translateY(-50%)",
							display: "inline-flex",
							alignItems: "center",
							justifyContent: "center",
							width: 26,
							height: 26,
							padding: 0,
							border: "none",
							borderRadius: 5,
							background: "transparent",
							cursor: "pointer",
							color: "var(--dsw-alias-label-tertiary)",
						},
					},
					h(EyeIcon, { open }),
				),
			);
		}

		async function requestJson(url, init) {
			const response = await fetch(url, {
				cache: "no-store",
				headers: { "content-type": "application/json" },
				...init,
			});
			const text = await response.text();
			let payload;
			try {
				payload = text.length === 0 ? {} : JSON.parse(text);
			} catch {
				throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
			}
			if (!response.ok) {
				const detail = payload?.error ?? `HTTP ${response.status}`;
				throw new Error(
					payload?.code === "access_token_rejected" || payload?.code === "access_token_required"
						? `${detail} — paste the access token below`
						: detail,
				);
			}
			return payload;
		}

	/**
	 * What a model supports, drawn as badges: the thinking ladder it takes, the
	 * modality it reads, and the window it holds. None of it is a choice — the
	 * level you actually run lives in the composer — so no pill carries a
	 * selected state; a level the model cannot take is simply absent.
	 */
	function capabilityPill(props) {
		return h(
			"span",
			{
				style: {
					display: "inline-flex",
					alignItems: "center",
					gap: 4,
					border: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.32))",
					borderRadius: 999,
					padding: "0 7px",
					lineHeight: "16px",
					color: "var(--dsw-alias-label-secondary)",
	background: "var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08))",
					whiteSpace: "nowrap",
				},
			},
			...(Array.isArray(props.parts) ? props.parts : [props.children]),
		);
	}

	function thinkingBadges(levels) {
		const list = levels.filter((level) => typeof level === "string" && level.length > 0);
		if (list.length === 0) return null;
		return h(
			"span",
			{
				style: {
					display: "inline-flex",
					alignItems: "center",
					border: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.32))",
					borderRadius: 999,
					padding: "0 2px",
					lineHeight: "16px",
					color: "var(--dsw-alias-label-secondary)",
	background: "var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08))",
					whiteSpace: "nowrap",
				},
			},
			...list.map((level, index) =>
				h(
					"span",
					{
						key: level,
						style: {
							padding: "0 5px",
							...(index === 0
								? null
								: { borderLeft: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.32))" }),
						},
					},
					level,
				),
			),
		);
	}

	/** Text, Image, PDF, Audio, Video: every input this model accepts, in words. */
	const svgProps = {
		width: 12,
		height: 12,
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: 2,
		strokeLinecap: "round",
		strokeLinejoin: "round",
		"aria-hidden": "true",
	};

	/** Lines of prose: what every model takes, so the mark stays plain. */
	function TextIcon() {
		return h(
			"svg",
			{ ...svgProps },
			h("path", { key: "a", d: "M4 6h16" }),
			h("path", { key: "b", d: "M4 12h16" }),
			h("path", { key: "c", d: "M4 18h9" }),
		);
	}

	/** A framed picture: horizon and sun. */
	function ImageIcon() {
		return h(
			"svg",
			{ ...svgProps },
			h("rect", { key: "frame", x: 3, y: 4, width: 18, height: 16, rx: 2 }),
			h("circle", { key: "sun", cx: 8.5, cy: 9.5, r: 1.5 }),
			h("path", { key: "hill", d: "M4 17l5-5 4 4 3-2 4 3" }),
		);
	}

	/** A page with a folded corner: a document is a file, not a picture. */
	function FileIcon() {
		return h(
			"svg",
			{ ...svgProps },
			h("path", { key: "body", d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" }),
			h("path", { key: "fold", d: "M14 3v5h5" }),
		);
	}

	/** A speaker with two waves. */
	function AudioIcon() {
		return h(
			"svg",
			{ ...svgProps },
			h("path", { key: "cone", d: "M11 5L6 9H3v6h3l5 4z" }),
			h("path", { key: "near", d: "M15.5 8.5a5 5 0 0 1 0 7" }),
			h("path", { key: "far", d: "M18.5 6a9 9 0 0 1 0 12" }),
		);
	}

	/** A play mark beside a frame. */
	function VideoIcon() {
		return h(
			"svg",
			{ ...svgProps },
			h("rect", { key: "frame", x: 2, y: 5, width: 14, height: 14, rx: 2 }),
			h("path", { key: "play", d: "M16 10l6-3v10l-6-3z" }),
		);
	}

	const MODALITY_MARKS = {
		text: TextIcon,
		image: ImageIcon,
		pdf: FileIcon,
		audio: AudioIcon,
		video: VideoIcon,
	};
	const MODALITY_LABELS = { text: "Text", image: "Image", pdf: "PDF", audio: "Audio", video: "Video" };

	function modalityBadges(modalities) {
		const list = (Array.isArray(modalities) ? modalities : ["text"]).filter(
			(entry) => typeof entry === "string" && entry.length > 0,
		);
		if (list.length === 0) return null;
		return h(
			"span",
			{
				style: {
					display: "inline-flex",
					alignItems: "center",
					border: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.32))",
					borderRadius: 999,
					padding: "0 2px",
					lineHeight: "16px",
					color: "var(--dsw-alias-label-secondary)",
					background: "var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08))",
					whiteSpace: "nowrap",
				},
			},
			...list.map((modality, index) => {
				const Mark = MODALITY_MARKS[modality];
				return h(
					"span",
					{
						key: modality,
						style: {
							display: "inline-flex",
							alignItems: "center",
							gap: 4,
							padding: "0 5px",
							...(index === 0
								? null
								: { borderLeft: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.32))" }),
						},
					},
					Mark === undefined ? null : h(Mark, { key: "mark" }),
					MODALITY_LABELS[modality] ?? modality[0].toUpperCase() + modality.slice(1),
				);
			}),
		);
	}

	/** A window glyph: four brackets, the frame everything has to fit inside. */
	function WindowIcon() {
		return h(
			"svg",
			{
				width: 12,
				height: 12,
				viewBox: "0 0 24 24",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 2,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				focusable: "false",
			},
			h("path", { key: "a", d: "M9 4H5.5A1.5 1.5 0 0 0 4 5.5V9" }),
			h("path", { key: "b", d: "M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9" }),
			h("path", { key: "c", d: "M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15" }),
			h("path", { key: "d", d: "M15 20h3.5a1.5 1.5 0 0 0 1.5-1.5V15" }),
		);
	}

	function ModelMeta(props) {
		const model = props.model;
		const levels = Array.isArray(model.levels) ? model.levels : [];
		const thinking =
			levels.length > 0
				? thinkingBadges(levels)
				: model.reasoning === true
					? h(capabilityPill, { children: "thinking (levels unknown)" })
					: null;
		return h(
			"span",
			{
				style: {
					display: "flex",
					alignItems: "center",
					flexWrap: "wrap",
					columnGap: 6,
					rowGap: 4,
					fontSize: 11,
					lineHeight: "16px",
					color: "var(--dsw-alias-label-tertiary)",
				},
			},
			thinking,
			modalityBadges(model.inputModalities),
			typeof model.contextWindow === "number" && model.contextWindow > 0
				? h(capabilityPill, {
						parts: [h(WindowIcon, { key: "window" }), contextLabel(model.contextWindow)],
					})
				: null,
		);
	}

/** One model row: name and badges on top, capabilities beneath. */
function ModelCell(props) {
  const model = props.model;
  return h(
    "span",
    { style: { flex: 1, display: "flex", flexDirection: "column", gap: 1, minWidth: 0 } },
    h(
      "span",
      { style: { display: "flex", alignItems: "center", gap: 6 } },
      h("span", { style: { fontSize: 13, lineHeight: "18px" } }, model.name ?? model.id),
      model.discovered === true
        ? h(
            "span",
            {
              style: {
                ...monoStyle,
                color: "var(--dsw-alias-label-primary)",
                border: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.32))",
                borderRadius: 4,
                padding: "0 4px",
              },
            },
            "new",
          )
        : null,
    ),
					h(ModelMeta, { model }),
  );
}

function MistralVibeSection() {
			const [state, setState] = React.useState(null);
			const [error, setError] = React.useState("");
			const [refreshLabel, setRefreshLabel] = React.useState("");
			const [busy, setBusy] = React.useState(false);
			const [keyDraft, setKeyDraft] = React.useState("");
			const [studioDraft, setStudioDraft] = React.useState("");
			const [reveal, setReveal] = React.useState(false);
			const [revealStudio, setRevealStudio] = React.useState(false);
			const [endpointDraft, setEndpointDraft] = React.useState("");
			const [auth, setAuth] = React.useState(null);
			const [advanced, setAdvanced] = React.useState(false);
			const [drafts, setDrafts] = React.useState(null);
			/** The sign-in address, kept only when no browser tab could be opened. */
			const [signInUrl, setSignInUrl] = React.useState("");

			const apply = React.useCallback((payload) => {
				setState(payload);
				setEndpointDraft(typeof payload?.baseURL === "string" ? payload.baseURL : "");
			}, []);

			const reload = React.useCallback(async () => {
				try {
					apply(await requestJson(CONFIG_URL, { method: "GET" }));
				} catch (err) {
					setError(String(err instanceof Error ? err.message : err));
				}
			}, [apply]);

			// The sign-in card reads its own route: what the stored session says
			// about itself is the host's business, not the settings document's.
			const reloadAuth = React.useCallback(async () => {
				try {
					setAuth(await requestJson(AUTH_URL, { method: "GET" }));
				} catch {
					setAuth(null);
				}
			}, []);

			React.useEffect(() => {
				void reload();
				void reloadAuth();
			}, [reload, reloadAuth]);

			// A save has one visible outcome: it worked, or the page says why not.
			// A sentence in between was one more thing to read and dismiss.
			const save = React.useCallback(
				async (patch) => {
					setBusy(true);
					setError("");
					try {
						await requestJson(CONFIG_URL, { method: "POST", body: JSON.stringify(patch) });
						await reload();
					} catch (err) {
						setError(String(err instanceof Error ? err.message : err));
					} finally {
						setBusy(false);
					}
				},
				[reload],
			);

			/** Answer inside the button itself: the click already had the user's eye. */
			const flashLabel = React.useCallback((label) => {
				setRefreshLabel(label);
				if (REFRESH_LABEL_TIMER !== undefined) clearTimeout(REFRESH_LABEL_TIMER);
				REFRESH_LABEL_TIMER = setTimeout(() => {
					REFRESH_LABEL_TIMER = undefined;
					setRefreshLabel("");
				}, REFRESH_LABEL_MS);
			}, []);

			React.useEffect(
				() => () => {
					if (REFRESH_LABEL_TIMER !== undefined) clearTimeout(REFRESH_LABEL_TIMER);
					REFRESH_LABEL_TIMER = undefined;
				},
				[],
			);

			const saveKey = React.useCallback(() => {
				const key = keyDraft.trim();
				if (key.length === 0) {
					setError("Paste a Mistral API key first.");
					return;
				}
				void save({ apiKey: key }).then(() => setKeyDraft(""));
			}, [keyDraft, save]);

			const saveStudioKey = React.useCallback(() => {
				const key = studioDraft.trim();
				if (key.length === 0) {
					setError("Paste the Studio API key first.");
					return;
				}
				void save({ studioApiKey: key }).then(() => setStudioDraft(""));
			}, [studioDraft, save]);

			const saveEndpoint = React.useCallback(() => {
				void save({ baseURL: endpointDraft.trim() });
			}, [endpointDraft, save]);

			/**
			 * Open the sign-in page. The host already bound the loopback listener
			 * before answering, so a fast redirect cannot outrun it; if the browser
			 * refuses to open, the URL is shown so it can be opened by hand.
			 */
			const signIn = React.useCallback(async () => {
				if (SIGN_IN_IN_FLIGHT) return;
				SIGN_IN_IN_FLIGHT = true;
				setBusy(true);
				setError("");
				setSignInUrl("");
				try {
					const payload = await requestJson(AUTH_LOGIN_URL, { method: "POST", body: "{}" });
					const url = typeof payload?.url === "string" ? payload.url : "";
					if (url.length === 0) throw new Error("The host returned no sign-in URL.");
					// The host hands the URL to the browser itself. Opening it here as
					// well is what produced a second tab, and a second tab on the same
					// state token is a failed sign-in.
					if (payload?.opened === false) setSignInUrl(url);
					await reloadAuth();
				} catch (err) {
					setError(String(err instanceof Error ? err.message : err));
				} finally {
					SIGN_IN_IN_FLIGHT = false;
					setBusy(false);
				}
			}, [reloadAuth]);

			const signInPending = auth !== null && auth.pending === true;
			React.useEffect(() => {
				if (!signInPending) return undefined;
				const timer = setInterval(() => {
					void reloadAuth();
				}, 2000);
				return () => clearInterval(timer);
			}, [signInPending, reloadAuth]);

			const signOut = React.useCallback(async () => {
				setBusy(true);
				setError("");
				try {
					await requestJson(AUTH_SIGNOUT_URL, { method: "POST", body: "{}" });
					await reloadAuth();
				} catch (err) {
					setError(String(err instanceof Error ? err.message : err));
				} finally {
					setBusy(false);
				}
			}, [reloadAuth]);

			const useAccount = React.useCallback(
				(mode) => {
					if (state?.authMode === mode) return;
					// Paint the switch at once: it is one stored field, and waiting on a
					// full config read made a two-segment control feel like a form.
					setState((previous) => (previous === null ? previous : { ...previous, authMode: mode }));
					setError("");
					void requestJson(CONFIG_URL, {
						method: "POST",
						body: JSON.stringify({ authMode: mode }),
					}).catch((err) => {
						setError(String(err instanceof Error ? err.message : err));
						void reload();
					});
					if (mode === "oidc") void reloadAuth();
				},
				[reload, reloadAuth, state],
			);

			const choosePillVisibility = React.useCallback(
				(value) => {
					// Paint and publish at once: this is one stored field, while a full
					// document rebuild would wait on models.dev.
					setState((previous) => (previous === null ? previous : { ...previous, pillVisibility: value }));
					notePillVisibility(value);
					setError("");
					void requestJson(CONFIG_URL, {
						method: "POST",
						body: JSON.stringify({ pillVisibility: value }),
					}).catch((err) => {
						setError(String(err instanceof Error ? err.message : err));
						void reload();
					});
				},
				[reload],
			);

			const toggleModel = React.useCallback(
				(id) => {
					const disabled = Array.isArray(state?.disabledModels) ? state.disabledModels : [];
					const next = disabled.includes(id)
						? disabled.filter((entry) => entry !== id)
						: [...disabled, id];
					// Paint the click at once: the write is one row, while the list comes
					// from a network read, and waiting on that made a checkbox look stuck.
					setState((previous) => (previous === null ? previous : { ...previous, disabledModels: next }));
					setError("");
					void requestJson(CONFIG_URL, {
						method: "POST",
						body: JSON.stringify({ disabledModels: next }),
					}).catch((err) => {
						setError(String(err instanceof Error ? err.message : err));
						void reload();
					});
				},
				[reload, state],
			);

			const fetchModels = React.useCallback(async () => {
				setBusy(true);
				setError("");
				try {
					const draft = keyDraft.trim();
					const payload = await requestJson(DISCOVER_URL, {
						method: "POST",
						body: JSON.stringify(draft.length > 0 ? { apiKey: draft } : {}),
					});
					await reload();
					// The list is one stored document now. If the row could not write
					// it, say so: otherwise the next reload looks like the fetch was
					// simply forgotten and the user fetches again and again.
					if (payload?.persisted === false) {
						setError(
							`Fetched ${payload?.models?.length ?? 0} models, but the list could not be saved: ${
								typeof payload?.persistError === "string" && payload.persistError.length > 0
									? payload.persistError
									: "the settings row rejected the write"
							}`,
						);
						return;
					}
					if (payload?.source === "catalogue") {
						flashLabel("Offline");
						return;
					}
					const added = Array.isArray(payload?.added) ? payload.added.length : 0;
					flashLabel(added === 0 ? "Up to date" : `Added ${added} model${added === 1 ? "" : "s"}`);
				} catch (err) {
					setError(String(err instanceof Error ? err.message : err));
				} finally {
					setBusy(false);
				}
			}, [flashLabel, keyDraft, reload]);

			if (state === null) {
				return h(
					"div",
					{ style: { padding: "12px 14px", ...hintStyle } },
					error.length > 0 ? error : "Loading the Mistral Vibe route…",
				);
			}

			const models = Array.isArray(state.models) ? state.models : [];
			const disabled = Array.isArray(state.disabledModels) ? state.disabledModels : [];

			const d = drafts ?? {};
			const segment = (label, active, onClick) =>
				h(
					"button",
					{
						type: "button",
						disabled: busy,
						onClick,
						"aria-pressed": active,
						className: active ? SEGMENT_ON_CLASS : SEGMENT_OFF_CLASS,
					},
					label,
				);
			const flag = (label, checked, onToggle) =>
				h(
					"label",
					{ style: { ...rowBaseStyle, cursor: "pointer" } },
					h("span", { style: rowLabelStyle }, label),
					h("span", { style: { flex: 1 } }),
					h("input", {
						type: "checkbox",
						checked,
						disabled: busy,
						onChange: onToggle,
						style: checkboxStyle,
					}),
				);
			const status = (stored) =>
				h(
					"span",
					{
						style: {
							flex: "0 0 auto",
							fontSize: 11,
							color: stored
								? "var(--dsw-alias-state-success-primary)"
								: "var(--dsw-alias-label-tertiary)",
						},
					},
					stored ? "Active" : "Not set",
				);
			const number = (label, key, placeholder) =>
				h(
					"label",
					{ style: { display: "inline-flex", alignItems: "center", gap: 6 } },
					h("span", { style: { fontSize: 12, color: "var(--dsw-alias-label-tertiary)" } }, label),
					h("input", {
						type: "number",
						min: 0,
						value: typeof d[key] === "string" ? d[key] : "",
						placeholder,
						onChange: (event) => setDrafts({ ...d, [key]: event.target.value }),
						className: FIELD_CLASS,
					style: { width: 68, textAlign: "right" },
					}),
				);

			const toggleAdvanced = () => {
				setDrafts(
					advanced
						? null
						: {
								kb: String(state.imageMaxBytesKb ?? ""),
								batches: String(state.imageKeepBatches ?? ""),
							},
				);
				setAdvanced(!advanced);
			};

			const saveImageNumbers = () => {
				const patch = {};
				const pairs = [
					["imageMaxBytesKb", "kb"],
					["imageKeepBatches", "batches"],
				];
				for (const [field, key] of pairs) {
					const raw = typeof d[key] === "string" ? d[key].trim() : "";
					const value = Number(raw);
					if (raw.length > 0 && Number.isFinite(value) && value >= 0) patch[field] = value;
				}
				if (Object.keys(patch).length === 0) {
					setError("Enter a number first.");
					return;
				}
				void save(patch);
			};

			// Only worth a row when the account actually has a choice to make.
			const workspaceChoices = auth !== null && Array.isArray(auth.workspaces) ? auth.workspaces : [];
			const signedIn = auth !== null && auth.signedIn === true;
			const accountLabel = signedIn
				? typeof auth.email === "string" && auth.email.length > 0
					? auth.email
					: ""
				: "";

			return h(
				"div",
				{
					className: "dshmv-section",
					style: { height: "100%", display: "flex", flexDirection: "column", minWidth: 0 },
				},
				h(
					"div",
					{ style: { display: "flex", alignItems: "center", gap: 8, padding: "4px 14px 10px" } },
					h(MistralVibeMark, { size: 18 }),
					h(
						"h3",
						{
							style: {
								margin: 0,
								fontSize: 16,
								lineHeight: "24px",
								fontWeight: 500,
								color: "var(--dsw-alias-label-primary)",
							},
						},
						"Mistral Vibe",
					),
					h("span", { style: { flex: 1 } }),
					h(
						"span",
						{
							style: { ...monoStyle, cursor: "default" },
							title:
								typeof state.build === "string" && state.build.length > 0
									? `host build ${state.build}`
									: "the host is still running an older build — restart DeepSeek Harness",
						},
						typeof state.build === "string" && state.build.length > 0 ? state.build : "stale build",
					),
				),
				error.length > 0 || auth?.expired === true
					? h(
							"div",
							{ className: "mv-alert", role: "alert" },
							h(
								"div",
								{ className: "mv-alert-body" },
								error.length > 0
									? error
									: "The account session expired. Sign in again.",
								signInUrl.length > 0
									? h("a", { href: signInUrl, target: "_blank", rel: "noreferrer" }, signInUrl)
									: null,
							),
							h(
								"button",
								{
									type: "button",
									className: "mv-alert-close",
									"aria-label": "Dismiss",
									onClick: () => {
										setError("");
										setSignInUrl("");
									},
								},
								"×",
							),
						)
					: null,
				h(
					"div",
					{
						style: {
							flex: "1 1 auto",
							minHeight: 0,
							overflowY: "auto",
							overflowX: "hidden",
							padding: "0 14px 24px",
							display: "flex",
							flexDirection: "column",
							gap: 10,
							maxWidth: 760,
							width: "100%",
							minWidth: 0,
						},
					},
					h(
						"div",
						{ className: CARD_CLASS },
						h(
							"div",
							{ style: rowBaseStyle },
							h("span", { style: rowLabelStyle }, "Account"),
							h("span", { style: { flex: 1 } }),
							h(
								"div",
								{ className: GROUP_CLASS, role: "group", "aria-label": "Sign-in method" },
								segment("API key", state.authMode !== "oidc", () => useAccount("apiKey")),
								segment("Mistral account", state.authMode === "oidc", () => useAccount("oidc")),
							),
						),
						h("div", { style: dividerStyle }),
						state.authMode === "oidc"
							? h(
									"div",
									{ style: rowBaseStyle },
									h(
										"span",
										{
											style: {
												flex: 1,
												minWidth: 0,
												fontSize: 13,
												color: "var(--dsw-alias-label-secondary)",
												overflow: "hidden",
												textOverflow: "ellipsis",
												whiteSpace: "nowrap",
											},
										},
										accountLabel,
									),
									signedIn
										? h("button", { type: "button", disabled: busy, onClick: signOut, className: BUTTON_CLASS }, "Sign out")
										: h(
												"button",
												{ type: "button", disabled: busy, onClick: signIn, className: PRIMARY_CLASS },
												"Sign in with Mistral",
											),
								)
							: h(
									React.Fragment,
									null,
									h(
										"div",
										{ style: rowBaseStyle },
										h("span", { style: rowLabelStyle }, "Vibe Code"),
										status(state.hasKey),
										h(SecretField, {
											open: reveal,
											value: keyDraft,
											placeholder: state.hasKey ? "" : "msk-…",
											onChange: (event) => setKeyDraft(event.target.value),
											onToggle: () => setReveal(!reveal),
										}),
										h("button", { type: "button", disabled: busy, onClick: saveKey, className: BUTTON_CLASS }, "Save"),
									),
									h("div", { style: dividerStyle }),
									h(
										"div",
										{ style: rowBaseStyle },
										h("span", { style: rowLabelStyle }, "Studio"),
										status(state.hasStudioKey),
										h(SecretField, {
											open: revealStudio,
											value: studioDraft,
											placeholder: state.hasStudioKey ? "" : "optional",
											onChange: (event) => setStudioDraft(event.target.value),
											onToggle: () => setRevealStudio(!revealStudio),
										}),
										h(
											"button",
											{ type: "button", disabled: busy, onClick: saveStudioKey, className: BUTTON_CLASS },
											"Save",
										),
									),
								),
					),
					h(
						"div",
						{ className: CARD_CLASS },
						h(
							"div",
							{ style: rowBaseStyle },
							h("span", { style: rowLabelStyle }, "Models"),
							h("span", { style: { flex: 1 } }),
							h(
						"button",
						{ type: "button", disabled: busy, onClick: fetchModels, className: BUTTON_CLASS },
						refreshLabel.length > 0 ? refreshLabel : "Refresh",
					),
						),
						models.length === 0
							? null
							: h("div", { style: dividerStyle }),
						models.length === 0
							? h(
									"div",
									{ style: { ...rowBaseStyle, ...hintStyle, display: "block" } },
									"No models yet. Refresh to ask Mistral what this key can reach.",
								)
							: models.map((model) =>
									h(
										"label",
										{ key: model.id, style: { ...rowBaseStyle, alignItems: "flex-start", cursor: "pointer" } },
										h("input", {
											type: "checkbox",
											checked: !disabled.includes(model.id),
											disabled: busy,
											onChange: () => toggleModel(model.id),
											style: { ...checkboxStyle, marginTop: 3 },
										}),
										h(ModelCell, { model }),
										h("span", { style: monoStyle }, model.id),
									),
								),
					),
					h(
						"div",
						{ className: CARD_CLASS },
						h(
							"button",
							{
								type: "button",
								onClick: toggleAdvanced,
								"aria-expanded": advanced === true,
								style: disclosureStyle,
							},
							h("span", { style: { ...chevronStyle, transform: advanced ? "rotate(90deg)" : "none" } }, "›"),
							"Advanced",
						),
						advanced !== true
							? null
							: h(
									React.Fragment,
									null,
									h(
										"div",
										{ style: rowBaseStyle },
										h("span", { style: rowLabelStyle }, "Base URL"),
										h("input", {
											type: "text",
											value: endpointDraft,
											placeholder: "https://api.mistral.ai/v1",
											spellCheck: false,
											onChange: (event) => setEndpointDraft(event.target.value),
											className: FIELD_CLASS,
											style: { flex: "1 1 auto", minWidth: 0 },
										}),
										h("button", { type: "button", disabled: busy, onClick: saveEndpoint, className: BUTTON_CLASS }, "Save"),
									),
									h("div", { style: dividerStyle }),
									flag("Charge the Vibe allowance", state.vibeAttribution !== false, () =>
										void save({ vibeAttribution: state.vibeAttribution === false }),
									),
									h("div", { style: dividerStyle }),
									h(
										"label",
										{ style: rowBaseStyle },
										h("span", { style: rowLabelStyle }, "User agent"),
										h(
											"select",
											{
												value: typeof state.userAgent === "string" ? state.userAgent : "vibe",
												disabled: busy,
												onChange: (event) => void save({ userAgent: event.target.value }),
												className: FIELD_CLASS,
												style: { flex: "1 1 auto", minWidth: 0 },
											},
											...(Array.isArray(state.userAgents) ? state.userAgents : []).map((option) =>
												h("option", { value: option.value }, option.label),
											),
										),
									),
									h("div", { style: dividerStyle }),
									h(
										"label",
										{ style: rowBaseStyle },
										h("span", { style: rowLabelStyle }, "Allowance pill"),
										h(
											"select",
											{
												value: typeof state.pillVisibility === "string" ? state.pillVisibility : "always",
												disabled: busy,
												onChange: (event) => choosePillVisibility(event.target.value),
												className: FIELD_CLASS,
												style: { flex: "1 1 auto", minWidth: 0 },
											},
											...PILL_CHOICES.map(([value, label]) => h("option", { key: value, value }, label)),
										),
									),
									h("div", { style: dividerStyle }),
									flag("Session affinity", state.sendAffinity !== false, () =>
										void save({ sendAffinity: state.sendAffinity === false }),
									),
									h("div", { style: dividerStyle }),
									flag("Retire seen images", state.offloadSeenImages === true, () =>
										void save({ offloadSeenImages: state.offloadSeenImages !== true }),
									),
									h("div", { style: dividerStyle }),
									h(
										"div",
										{ style: { ...rowBaseStyle, flexWrap: "wrap", columnGap: 8, rowGap: 6 } },
										h("span", { style: rowLabelStyle }, "Images"),
										number("", "kb", "768"),
										h("span", { style: dimTextStyle }, "KB max"),
										h("span", { style: { ...dimTextStyle, margin: "0 2px" } }, "·"),
										number("keep last", "batches", "3"),
										h("span", { style: dimTextStyle }, "batches"),
										h("span", { style: { flex: 1 } }),
										h(
											"button",
											{ type: "button", disabled: busy, onClick: saveImageNumbers, className: BUTTON_CLASS },
											"Save",
										),
									),
									state.authMode === "oidc" && workspaceChoices.length > 1
										? h(
												React.Fragment,
												null,
												h("div", { style: dividerStyle }),
												h(
													"label",
													{ style: rowBaseStyle },
													h("span", { style: rowLabelStyle }, "Workspace"),
													h(
														"select",
														{
															value: typeof auth.workspaceId === "string" ? auth.workspaceId : "",
															disabled: busy,
															onChange: (event) => {
																const next = workspaceChoices.find((row) => row.id === event.target.value);
																void save({
																	oidcWorkspaceId: event.target.value,
																	oidcOrganizationId: next?.organizationId ?? "",
																}).then(() => reloadAuth());
															},
															className: FIELD_CLASS,
															style: { flex: "1 1 auto", minWidth: 0 },
														},
														...workspaceChoices.map((row) =>
															h("option", { value: row.id }, row.name || row.id),
														),
													),
												),
										)
										: null,
								),
					),
				),
			);
		}

		class SectionBoundary extends React.Component {
			constructor(props) {
				super(props);
				this.state = { error: null };
			}
			static getDerivedStateFromError(error) {
				return { error };
			}
			render() {
				if (this.state.error !== null) {
					return h(
						"div",
						{
							style: {
								padding: 12,
								fontSize: 12,
								whiteSpace: "pre-wrap",
								color: "var(--dsw-alias-state-error-primary)",
							},
						},
						`Mistral Vibe crashed: ${String(
							this.state.error.stack ?? this.state.error,
						)}`,
					);
				}
				return this.props.children;
			}
		}

		const name = "dsh-mistral-vibe";
		/**
		 * `slots` is the only service the page needs, and the shell always
		 * declares it, so waiting for it can never wedge the renderer boot.
		 */
		const inject = ["slots"];

		/**
		 * The sidebar glyph, registered in `settings.section.icon` under the
		 * same id as the page.
		 *
		 * The package `icon` is only the Plugins-page artwork; the settings nav
		 * goes through this slot, addressed by `id`. The shell owns the button
		 * and keeps its own default glyph when no icon is registered for the
		 * id, so an unmatched id simply never renders.
		 *
		 * Drawn inline in `currentColor` rather than as a bitmap data URI: the
		 * nav sits on a themed surface, and an `<img>` cannot follow it.
		 */
function MistralVibeMark(props) {
			/**
			 * The nav glyph, registered in `settings.section.icon` under the
			 * package id. The artwork is the monochrome Mistral mark from
			 * @lobehub/icons (a 24-unit artboard): one evenodd path painted with
			 * `currentColor`, so the shell tints it like its own nav glyphs.
			 */
			const edge = typeof props?.size === "number" && props.size > 0 ? props.size : 16;
			const dim = props?.active === false ? 0.72 : 1;
			return h(
				"svg",
				{
					width: edge,
					height: edge,
					viewBox: "0 0 24 24",
					fill: "currentColor",
					fillRule: "evenodd",
					role: "img",
					"aria-hidden": "true",
					style: { display: "block", flex: "none", opacity: dim },
				},
				h("title", null, "Mistral"),
				h("path", {
					clipRule: "evenodd",
					d: "M3.428 3.4h3.429v3.428h3.429v3.429h-.002 3.431V6.828h3.427V3.4h3.43v13.714H24v3.429H13.714v-3.428h-3.428v-3.429h-3.43v3.428h3.43v3.429H0v-3.429h3.428V3.4zm10.286 13.715h3.428v-3.429h-3.427v3.429z",
				}),
			);
		}

		/* --- monthly allowance pill ---------------------------------------- */

		const QUOTA_URL = "/mistral-vibe/quota";
		const QUOTA_POLL_MS = 5 * 60 * 1000;

		/** What the page offers, in the order the setting accepts. */
		const PILL_CHOICES = [
			["always", "Always"],
			["selected", "This route's models only"],
			["off", "Off"],
		];
		/**
		 * Where the pill shows, as last read or written.
		 *
		 * The pill mounts once per composer and the settings page is a second mount
		 * of this same module, so a saved choice has to reach a live pill without a
		 * reload: the page writes here, and every mounted pill re-reads.
		 */
		const PILL_PREF = { visibility: undefined };
		const PILL_LISTENERS = new Set();

		/** Record the choice and wake every mounted pill. */
		function notePillVisibility(value) {
			if (typeof value !== "string" || value.length === 0 || PILL_PREF.visibility === value) return;
			PILL_PREF.visibility = value;
			for (const listener of PILL_LISTENERS) {
				try {
					listener();
				} catch {
					// One broken pill must not keep the others from updating.
				}
			}
		}

		/**
		 * Whether the pill belongs in this Session.
		 *
		 * "selected" compares the Session's effective selection with this route's
		 * provider ids. An unreadable selection counts as ours: a pill that turns out
		 * unneeded is better than one hidden because a projection was not registered.
		 */
		function pillWanted(visibility, providers, selection) {
			if (visibility === "off") return false;
			if (visibility !== "selected") return true;
			if (selection === undefined || selection === null) return true;
			const list = Array.isArray(providers) ? providers : [];
			if (list.length === 0) return true;
			return list.includes(selection.provider);
		}

		/** Green while comfortable, amber below 30% left, red below 10%. */
		function quotaColor(bucket) {
			if (bucket === undefined || !(bucket.limit > 0)) return "#3fb950";
			const ratio = bucket.remaining / bucket.limit;
			if (ratio < 0.1) return "#f85149";
			if (ratio < 0.3) return "#e3a008";
			return "#3fb950";
		}

		function quotaMoney(value) {
			return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(2)}` : "—";
		}

		function quotaReset(bucket) {
			if (bucket === undefined || typeof bucket.resetAt !== "string") return "";
			const at = new Date(bucket.resetAt);
			if (Number.isNaN(at.getTime())) return "";
			const pad = (n) => String(n).padStart(2, "0");
			return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
		}

		/**
		 * Why a reading is missing, in the pill's own words.
		 *
		 * Hiding the pill on a failed read left the composer looking like there was
		 * no allowance to show, when the truth was that this route cannot read it.
		 */
		function quotaReason(code) {
			if (code === "MISSING_CREDENTIAL") return "No Studio key, so the allowance cannot be read.";
			if (code === "AUTH") return "This key cannot read the allowance (it needs see_org_inference_usage).";
			if (code === "RATE_LIMIT") return "Mistral is rate-limiting the allowance read.";
			if (code === "SERVER") return "Mistral did not answer the allowance read.";
			return "The allowance could not be read.";
		}

		/**
		 * Where the allowance panel goes, given the pill's rect.
		 *
		 * It right-aligns to the pill and then clamps into the viewport, so a narrow
		 * column (an open sidebar) pulls the panel left instead of detaching it from the
		 * thing it describes. Vertically it prefers the space above and flips below when
		 * there is none, and it never needs the panel's own height: `bottom` and `maxHeight`
		 * do that job, which is why the panel is correct on its first paint.
		 */
		function tooltipPlacement(anchor, viewport, width = 244) {
			const gap = 8;
			const right = typeof anchor.right === "number" ? anchor.right : anchor.left + 120;
			const bottom = typeof anchor.bottom === "number" ? anchor.bottom : anchor.top + 22;
			const vw = viewport === undefined ? 1280 : viewport.innerWidth;
			const vh = viewport === undefined ? 800 : viewport.innerHeight;
			// Right-align, then pull inside the margin: a sidebar narrows the column and
			// can only drag the panel left, never leave it hanging off the pill.
			const fromRight = Math.max(gap, Math.min(vw - right, vw - width - gap));
			const roomAbove = anchor.top - gap;
			const roomBelow = vh - bottom - gap;
			const above = roomAbove >= 120 || roomAbove >= roomBelow;
			if (above) return { right: fromRight, bottom: vh - anchor.top + gap, maxHeight: Math.max(96, roomAbove) };
			return { right: fromRight, top: bottom + gap, maxHeight: Math.max(96, roomBelow) };
		}
		/**
		 * The bucket to put in front of someone.
		 *
		 * The owner share is empty, so nothing here learns the route from what the
		 * composer passes in — and it does not need to: both of this plugin's routes
		 * debit the same allowance, and the Host half knows which one that is
		 * (`spends`, from whether a credential command is configured), so the answer
		 * rides on the same response as the numbers. The other bucket keeps its
		 * place in the tooltip, where the names live too.
		 */
		function primaryBucket(budgets, spends) {
			const wanted = spends === "vibe" ? "vibe" : "api";
			const name = wanted === "vibe" ? "Vibe" : "API";
			const otherName = wanted === "vibe" ? "API" : "Vibe";
			const first = budgets === null || budgets === undefined ? undefined : budgets[wanted];
			const second = budgets === null || budgets === undefined ? undefined : budgets[wanted === "vibe" ? "api" : "vibe"];
			if (first !== undefined && typeof first.limit === "number" && first.limit > 0) {
				return { label: name, bucket: first };
			}
			if (second !== undefined && typeof second.limit === "number" && second.limit > 0) {
				return { label: otherName, bucket: second };
			}
			return undefined;
		}

		function QuotaRing(props) {
			const radius = 8;
			const circumference = 2 * Math.PI * radius;
			const used = Math.min(Math.max((props.percentage ?? 0) / 100, 0), 1);
			return h(
				"svg",
				{ width: 20, height: 20, viewBox: "0 0 20 20", "aria-hidden": "true", style: { flex: "0 0 auto", display: "block" } },
				h("circle", {
					cx: 10,
					cy: 10,
					r: radius,
					fill: "none",
					stroke: "var(--dsw-alias-border-l3, #33333a)",
					strokeWidth: 2,
				}),
				h("circle", {
					cx: 10,
					cy: 10,
					r: radius,
					fill: "none",
					stroke: props.color,
					strokeWidth: 2,
					strokeLinecap: "round",
					strokeDasharray: circumference,
					strokeDashoffset: circumference * (1 - used),
					transform: "rotate(-90 10 10)",
				}),
			);
		}

		/** A meter that throws must leave the composer alone. */
		class PillBoundary extends React.Component {
			constructor(props) {
				super(props);
				this.state = { error: null };
			}
			static getDerivedStateFromError(error) {
				return { error };
			}
			componentDidCatch(error) {
				console.error("dsh-mistral-vibe: the allowance pill failed", error);
			}
			render() {
				if (this.state.error !== null) return null;
				return this.props.children;
			}
		}

		/**
		 * The monthly allowance, left of the composer's model picker.
		 *
		 * It reads its own Host route rather than a session projection: the slot
		 * passes nothing and the numbers are account-wide, so the answer does not
		 * depend on which model is selected. A response with no usable bucket (no
		 * key, no entitlement, a failed first read) draws nothing at all.
		 */
		/**
		 * Builds the allowance panel as a detached element plus a `place()` that keeps it
		 * on the pill. It belongs on `document.body`, not inside the composer: the docked
		 * composer clips and transforms its children, so a panel rendered there is either
		 * cut off or positioned against the wrong origin.
		 */
		function buildAllowancePanel(doc, budgets, wanted, anchor, viewport, width = 244) {
			if (doc === undefined || doc === null || typeof doc.createElement !== "function") return undefined;
			if (budgets === undefined || budgets === null || wanted === undefined) return undefined;
			const style = {
				position: "fixed",
				zIndex: 2147483000,
				width,
				boxSizing: "border-box",
				overflowY: "auto",
				padding: "10px 12px",
				borderRadius: "10px",
				border: "1px solid var(--dsw-alias-border-l3, #34343a)",
				background: "var(--dsw-alias-bg-layer-3, #252529)",
				boxShadow: "0 10px 30px rgba(0, 0, 0, 0.45)",
				fontSize: "12px",
				lineHeight: "18px",
				color: "var(--dsw-alias-label-secondary, #8d8d95)",
				textAlign: "left",
				pointerEvents: "none",
			};
			const line = (name, bucket, highlighted) => {
				const item = doc.createElement("div");
				Object.assign(item.style, {
					display: "flex",
					justifyContent: "space-between",
					gap: "18px",
					color: highlighted
						? "var(--dsw-alias-label-primary, #e8e8ea)"
						: "var(--dsw-alias-label-secondary, #8d8d95)",
				});
				const key = doc.createElement("span");
				key.textContent = name;
				const value = doc.createElement("span");
				value.style.fontVariantNumeric = "tabular-nums";
				value.textContent =
					bucket === undefined ? "—" : `${quotaMoney(bucket.used)} / ${quotaMoney(bucket.limit)}`;
				item.appendChild(key);
				item.appendChild(value);
				return item;
			};
			const panel = doc.createElement("div");
			panel.setAttribute("role", "tooltip");
			Object.assign(panel.style, style);
			panel.appendChild(line("Vibe Code", budgets.vibe, wanted.label === "Vibe"));
			panel.appendChild(line("API / Studio", budgets.api, wanted.label === "API"));
			const foot = doc.createElement("div");
			Object.assign(foot.style, {
				marginTop: "6px",
				paddingTop: "6px",
				borderTop: "1px solid var(--dsw-alias-border-l3, #34343a)",
				color: "var(--dsw-alias-label-tertiary, #66666e)",
				fontSize: "11px",
			});
			foot.textContent = `Resets ${quotaReset(wanted.bucket) || "—"} · ${wanted.bucket.currency}`;
			panel.appendChild(foot);
			const place = () => {
				try {
					const box = tooltipPlacement(anchor, viewport, width);
					panel.style.right = `${Math.round(box.right)}px`;
					panel.style.maxHeight = `${Math.round(box.maxHeight)}px`;
					if (box.top === undefined) {
						panel.style.top = "";
						panel.style.bottom = `${Math.round(box.bottom)}px`;
					} else {
						panel.style.bottom = "";
						panel.style.top = `${Math.round(box.top)}px`;
					}
				} catch {
					// Keep the last placement rather than losing the reading.
				}
			};
			place();
			return { panel, place };
		}
		function QuotaPill(props) {
			// Every hook in this component sits above the early returns below: a render
			// with no reading yet must take the same hooks as one with a reading, or React
			// rejects the second render (error #310) and the pill vanishes.
			const [data, setData] = React.useState(null);
			// Where the pill sits while the panel is open. `null` means closed.
			const [anchor, setAnchor] = React.useState(null);
			// The pill re-measures itself on resize and scroll, which needs its element.
			const [node, setNode] = React.useState(null);
			// Where the page says the pill belongs.
			const [visibility, setVisibility] = React.useState(PILL_PREF.visibility);
			// The slot hands every entry the Session standard kit, so the selection the
			// composer shows is readable here. A shell without it answers undefined.
			const useProjection = props === undefined || props === null ? undefined : props.useProjection;
			const projected = typeof useProjection === "function" ? useProjection("modelSelection") : undefined;
			const selection =
				projected === undefined || projected === null ? undefined : projected.next ?? projected.lastUsed;

			React.useEffect(() => {
				let alive = true;
				const load = () => {
					fetch(QUOTA_URL, { headers: { accept: "application/json" }, cache: "no-store" })
						.then((response) => (response.ok ? response.json() : null))
						.then((next) => {
							if (!alive || next === null || next === undefined) return;
							setData(next);
							// The rule rides on the reading, so one poll tells the pill both what
							// it measures and whether this Session wants it.
							notePillVisibility(next.visibility);
						})
						.catch(() => {
							// A failed poll keeps the last snapshot on screen.
						});
				};
				load();
				// A dynamic client half runs without the page's timers, and one reading is
				// still worth more than none: take the timer only when it exists.
				let timer = null;
				if (typeof setInterval === "function") {
					timer = setInterval(load, QUOTA_POLL_MS);
				}
				return () => {
					alive = false;
					if (timer !== null && typeof clearInterval === "function") clearInterval(timer);
				};
			}, []);

			// The settings page writes PILL_PREF, which reaches a pill mounted before
			// the change through this subscription.
			React.useEffect(() => {
				const sync = () => setVisibility(PILL_PREF.visibility);
				PILL_LISTENERS.add(sync);
				sync();
				return () => {
					PILL_LISTENERS.delete(sync);
				};
			}, []);

			const width = 244;
			const viewport = typeof window === "undefined" ? undefined : window;
			const open = anchor !== null && anchor !== false;

			// The pill moves when the column is resized or the page scrolls, and the panel
			// is anchored to it, so both invalidate the anchor.
			React.useEffect(() => {
				if (open === false || node === null) return undefined;
				if (viewport === undefined || typeof viewport.addEventListener !== "function") {
					return undefined;
				}
				const reanchor = () => {
					try {
						if (typeof node.getBoundingClientRect !== "function") return;
						const rect = node.getBoundingClientRect();
						setAnchor({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
					} catch {
						// Keep the last anchor rather than throwing out of an event.
					}
				};
				viewport.addEventListener("resize", reanchor);
				viewport.addEventListener("scroll", reanchor, true);
				return () => {
					viewport.removeEventListener("resize", reanchor);
					viewport.removeEventListener("scroll", reanchor, true);
				};
			}, [open, node, viewport]);

			// The docked composer clips and transforms its children, and the slot's own
			// description says a fixed overlay has to live on the document body. This half
			// is handed React without react-dom, so the panel is a DOM element on the body
			// rather than a child of the composer.
			React.useEffect(() => {
				const doc = typeof document === "undefined" ? undefined : document;
				const budgets = data === null || data === undefined ? undefined : data.budgets;
				const wanted = primaryBucket(budgets, data === null || data === undefined ? undefined : data.spends);
				if (open === false || doc === undefined || budgets === undefined || budgets === null) return undefined;
				if (wanted === undefined || typeof doc.body === "undefined" || doc.body === null) return undefined;
				const built = buildAllowancePanel(doc, budgets, wanted, anchor, viewport, width);
				if (built === undefined) return undefined;
				const panel = built.panel;
				const place = built.place;
				doc.body.appendChild(panel);
				if (viewport !== undefined && typeof viewport.addEventListener === "function") {
					viewport.addEventListener("resize", place);
					viewport.addEventListener("scroll", place, true);
				}
				return () => {
					if (viewport !== undefined && typeof viewport.removeEventListener === "function") {
						viewport.removeEventListener("resize", place);
						viewport.removeEventListener("scroll", place, true);
					}
					if (typeof panel.remove === "function") panel.remove();
					else if (panel.parentNode !== null && panel.parentNode !== undefined) {
						panel.parentNode.removeChild(panel);
					}
				};
			}, [open, anchor, data, viewport]);

			const frame = {
				position: "relative",
				display: "inline-flex",
				alignItems: "center",
				gap: 6,
				padding: "2px 9px 2px 5px",
				border: "1px solid var(--dsw-alias-border-l2, #2b2b30)",
				borderRadius: 999,
				fontSize: 12,
				lineHeight: "18px",
				color: "var(--dsw-alias-label-secondary, #8d8d95)",
				cursor: "default",
				userSelect: "none",
			};
			// Hidden by the page's setting, or because "selected" is the rule and this
			// Session is on another provider. The poll above keeps running: it is what
			// tells the pill which rule applies.
			const providers = data === null || data === undefined ? undefined : data.providers;
			if (!pillWanted(visibility, providers, selection)) return null;
			const chosen = primaryBucket(
				data === null || data === undefined ? undefined : data.budgets,
				data === null || data === undefined ? undefined : data.spends,
			);
			if (chosen === undefined) {
				// Nothing loaded yet: an empty slot beats a pill that appears late.
				if (data === null || data === undefined) return null;
				// A failed read is still information, so say why it failed instead of
				// leaving the composer looking like there was nothing to show.
				const reason = quotaReason(data.error);
				return h(
					"span",
					{ style: { ...frame, opacity: 0.6, borderStyle: "dashed" }, title: reason, "aria-label": reason },
					h("span", null, "allowance —"),
				);
			}
			const current = chosen.bucket;
			const color = quotaColor(current);

			return h(
				"span",
				{
					ref: (element) => {
						if (element !== null && element !== node) setNode(element);
					},
					style: frame,
					title: `${chosen.label} allowance ${quotaMoney(current.used)} / ${quotaMoney(current.limit)}`,
					"aria-label": `${chosen.label} allowance ${quotaMoney(current.used)} of ${quotaMoney(current.limit)}`,
					onMouseEnter: (event) => {
						const rect = event.currentTarget.getBoundingClientRect();
						setAnchor({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
						// The element is already here, so a shell that never runs ref
						// callbacks still gets a working resize handler.
						if (event.currentTarget !== null) setNode(event.currentTarget);
					},
					onMouseLeave: () => {
						setAnchor(null);
					},
					onClick: (event) => {
						// Hover is not available everywhere (touch, keyboard, a shell that
						// eats pointer events), so the pill toggles on click too.
						if (open) {
							setAnchor(null);
							return;
						}
						const rect = event.currentTarget.getBoundingClientRect();
						setAnchor({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
					},
				},
				h(QuotaRing, { percentage: current.percentage, color }),
				h("span", { style: { color: "var(--dsw-alias-label-tertiary, #66666e)" } }, chosen.label),
				h(
					"span",
					{ style: { fontVariantNumeric: "tabular-nums", color: "var(--dsw-alias-label-primary, #e8e8ea)" } },
					`${quotaMoney(current.used)} / ${quotaMoney(current.limit)}`,
				),
			);
		}

		function apply(ctx) {
			const slots = ctx?.slots ?? (typeof ctx?.get === "function" ? ctx.get("slots") : undefined);
			if (slots === undefined || typeof slots.inject !== "function" || typeof slots.register !== "function") {
				return;
			}
			try {
				slots.inject("settings.section", () =>
					slots.register(
						{
							name: "settings.section",
							id: "mistral-vibe",
							order: 56,
							label: () => "Mistral Vibe",
						},
						() => h(SectionBoundary, null, h(MistralVibeSection, null)),
					),
				);
			} catch {
				// A shell without a settings sidebar keeps running with no page.
			}
			// The glyph is only addressable while the page's id exists, so it is
			// registered from its own inject callback and fails independently.
			try {
				slots.inject("settings.section.icon", () =>
					slots.register({ name: "settings.section.icon", id: "mistral-vibe", order: 56 }, MistralVibeMark),
				);
			} catch {
				// A shell that declares no icon slot still shows its default glyph.
			}
			// The allowance pill sits immediately left of the model picker. It
			// renders nothing until the account reports a budget, and a throw in it
			// is contained so the composer keeps working.
			try {
				slots.inject("conversation.input.right", () =>
					slots.register(
						{ name: "conversation.input.right", id: "mistral-vibe-quota", order: 10 },
						(entryProps) =>
						h(
						PillBoundary,
						null,
						h(QuotaPill, {
						useProjection:
						entryProps === undefined || entryProps === null ? undefined : entryProps.useProjection,
						}),
						),
					),
				);
			} catch {
				// A shell without the composer keeps working with no pill.
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.name = name;
		exports.MistralVibeSection = MistralVibeSection;
		exports.MistralVibeMark = MistralVibeMark;
		exports.QuotaPill = QuotaPill;
		exports.pillWanted = pillWanted;
		exports.notePillVisibility = notePillVisibility;
		exports.primaryBucket = primaryBucket;
		exports.tooltipPlacement = tooltipPlacement;
		exports.buildAllowancePanel = buildAllowancePanel;
		exports.PillBoundary = PillBoundary;
		return module.exports;
	},
});
