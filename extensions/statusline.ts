/**
 * Custom statusline (footer):
 *   ↑in ↓out ↓speed cache: R W hit: % $cost ctx %/window ⏱ ttl 5h % 7d %      model (branch)
 * 5h/7d is the subscription quota used, read from Anthropic's unified rate-limit
 * response headers (subscription sign-in only); warns once when one passes 90%.
 * ↓speed is the latest assistant response's output throughput (tok/s) plus
 * time-to-first-token; live-estimated while streaming, exact (from usage) after.
 * ttl comes from the "cache" status set by pi-cache-countdown.
 * "Model & mode in editor border" moves model and thinking level from the footer to
 * the editor's bottom border, plus the input mode (bash for `!`, bash no-ctx for `!!`).
 * /usage opens an overlay with the quota windows (and when they reset) and the
 * cost, turns and tokens of each task (prompt → idle) on the current branch.
 * /statusline opens a checklist to show/hide each item; choices persist in
 * <agent dir>/statusline.json (default ~/.pi/agent). Unchecking "Custom statusline" restores Pi's built-in footer.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CustomEditor, getAgentDir, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { Container, type SettingItem, SettingsList, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const TTL_STATUS_KEY = "cache";
const CONFIG_PATH = join(getAgentDir(), "statusline.json");
const ON = "[x]";
const OFF = "[ ]";

const ITEMS = [
	["enabled", "Custom statusline"],
	["input", "↑ Input tokens"],
	["output", "↓ Output tokens"],
	["speed", "↓ Speed: tok/s (TTFT)"],
	["cache", "Cache: read/write"],
	["hit", "Hit: cache hit rate"],
	["cost", "$ Cost"],
	["ctx", "Ctx: context window"],
	["ttl", "⏱ Cache TTL"],
	["limits", "5h/7d: subscription quota used"],
	["model", "Model"],
	["effort", "Thinking effort"],
	["border", "Model & mode in editor border"],
	["branch", "Git branch"],
	["statuses", "Other extension statuses"],
] as const;
type Key = (typeof ITEMS)[number][0];
type Visibility = Record<Key, boolean>;

function loadVisibility(): Visibility {
	const v = Object.fromEntries(ITEMS.map(([k]) => [k, true])) as Visibility;
	try {
		if (existsSync(CONFIG_PATH)) {
			const saved = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
			for (const [k] of ITEMS) if (typeof saved[k] === "boolean") v[k] = saved[k];
		}
	} catch {
		// Corrupt config: fall back to defaults.
	}
	return v;
}

const fmt = (n: number) => (n < 1000 ? `${n}` : n < 1_000_000 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(1)}M`);
const fmtDur = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);

// Latest assistant response throughput, live-estimated while streaming and
// finalized from usage on message_end. Used for the ↓ speed item.
type Speed = { tps: number | null; ttft: number | null; live: boolean };

// Rough token estimate from streamed content (~4 chars/token); usage is only
// available at message_end, so this powers the live figure.
function estimateTokens(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const b of content) {
		if (typeof b?.text === "string") chars += b.text.length;
		else if (typeof b?.thinking === "string") chars += b.thinking.length;
		else if (b?.arguments != null) chars += JSON.stringify(b.arguments).length;
	}
	return Math.round(chars / 4);
}

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } };

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((c) => (c?.type === "text" ? c.text : "")).join(" ")
			: "";

type Task = { prompt: string; turns: number; tokens: number; cost: number };

/** Tasks on the current branch: each user prompt plus the model work that followed it. */
function collectTasks(ctx: ExtensionContext): Task[] {
	const tasks: Task[] = [];
	for (const e of ctx.sessionManager.getBranch() as any[]) {
		if (e.type !== "message") continue;
		const m = e.message;
		if (m.role === "user") {
			tasks.push({ prompt: textOf(m.content).replace(/\s+/g, " ").trim() || "(attachment)", turns: 0, tokens: 0, cost: 0 });
			continue;
		}
		const t = tasks.at(-1);
		const u = m.usage as Usage | undefined;
		if (!t || !u || (m.role !== "assistant" && m.role !== "toolResult")) continue;
		if (m.role === "assistant") t.turns++;
		// cacheRead excluded: it is re-reading the same context every turn, not new work.
		t.tokens += u.input + u.output + u.cacheWrite;
		t.cost += u.cost.total;
	}
	return tasks;
}

const fmtReset = (epochSec: number | undefined) => {
	if (!epochSec) return "";
	const mins = Math.max(0, Math.round((epochSec * 1000 - Date.now()) / 60_000));
	const d = Math.floor(mins / 1440);
	const h = Math.floor((mins % 1440) / 60);
	return `resets in ${d ? `${d}d ` : ""}${h ? `${h}h ` : ""}${d ? "" : `${mins % 60}m`}`.trim();
};

function collectStats(ctx: ExtensionContext) {
	const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	let hit: number | undefined;
	const add = (u?: Usage) => {
		if (!u) return;
		t.input += u.input;
		t.output += u.output;
		t.cacheRead += u.cacheRead;
		t.cacheWrite += u.cacheWrite;
		t.cost += u.cost.total;
	};
	// Same accounting as the built-in footer: all entries, incl. tool/subagent/compaction usage.
	for (const e of ctx.sessionManager.getEntries() as any[]) {
		if (e.type === "usage") add(e.usage);
		else if (e.type === "message" && e.message.role === "assistant") {
			const u = e.message.usage as Usage;
			add(u);
			const prompt = u.input + u.cacheRead + u.cacheWrite;
			hit = prompt > 0 ? (u.cacheRead / prompt) * 100 : undefined;
		} else if (e.type === "message" && e.message.role === "toolResult") add(e.message.usage);
		else if (e.type === "branch_summary" || e.type === "compaction") add(e.usage);
	}
	return { ...t, hit };
}

export default function (pi: ExtensionAPI) {
	const show = loadVisibility();
	let rerender: (() => void) | undefined;

	// --- output throughput (tok/s + TTFT) ---------------------------------
	const speed: Speed = { tps: null, ttft: null, live: false };
	let respStart = 0;
	let firstToken = 0;

	const isAssistant = (m: unknown) => (m as { role?: string } | undefined)?.role === "assistant";

	// Reset at the start of each assistant response; the first stream update
	// marks time-to-first-token.
	pi.on("message_start", (event) => {
		if (!isAssistant(event.message)) return;
		respStart = Date.now();
		firstToken = 0;
		speed.tps = null;
		speed.ttft = null;
		speed.live = true;
	});

	// Live estimate per streamed chunk (the TUI already re-renders on tokens).
	pi.on("message_update", (event) => {
		if (!isAssistant(event.message)) return;
		if (!firstToken) {
			firstToken = Date.now();
			speed.ttft = firstToken - respStart;
		}
		const elapsed = (Date.now() - firstToken) / 1000;
		if (elapsed > 0) speed.tps = estimateTokens((event.message as { content?: unknown }).content) / elapsed;
		rerender?.();
	});

	// Finalize with the exact output token count from usage.
	pi.on("message_end", (event) => {
		if (!isAssistant(event.message)) return;
		const u = (event.message as { usage?: { output?: number } }).usage;
		const now = Date.now();
		if (u?.output && respStart) {
			const base = firstToken || respStart;
			const secs = (now - base) / 1000;
			if (secs > 0) speed.tps = u.output / secs;
			if (firstToken) speed.ttft = firstToken - respStart;
		}
		speed.live = false;
		respStart = 0;
		rerender?.();
	});
	// ----------------------------------------------------------------------

	// --- subscription quota (Anthropic unified rate limits) ---------------
	// Utilization is a 0..1 fraction per window; headers only appear when
	// signed in with a Claude subscription.
	const quota: { "5h"?: number; "7d"?: number } = {};
	const quotaReset: { "5h"?: number; "7d"?: number } = {}; // epoch seconds
	const warned = new Set<string>();
	pi.on("after_provider_response", (event, ctx) => {
		const h = event.headers ?? {};
		let changed = false;
		for (const w of ["5h", "7d"] as const) {
			const v = Number.parseFloat(h[`anthropic-ratelimit-unified-${w}-utilization`] ?? "");
			if (!Number.isFinite(v)) continue;
			quota[w] = v * 100;
			quotaReset[w] = Number.parseInt(h[`anthropic-ratelimit-unified-${w}-reset`] ?? "", 10) || undefined;
			changed = true;
			if (quota[w] >= 90 && !warned.has(w)) {
				warned.add(w);
				if (ctx.hasUI) ctx.ui.notify(`Subscription ${w} quota at ${quota[w].toFixed(0)}% — consider a cheaper or local model.`, "warning");
			}
		}
		if (changed) rerender?.();
	});
	// ----------------------------------------------------------------------

	// "claude-opus-5-5 • high": same wording as the built-in footer; only reasoning models have an effort level.
	const modelLabel = (ctx: ExtensionContext) => {
		const level = pi.getThinkingLevel();
		const effort = show.effort && ctx.model?.reasoning ? (level === "off" ? "thinking off" : level) : "";
		return [show.model ? ctx.model?.id || "no-model" : "", effort].filter(Boolean).join(" • ");
	};

	let editorTui: TUI | undefined;
	const applyBorder = (ctx: ExtensionContext) => {
		if (!show.border) {
			editorTui = undefined;
			ctx.ui.setEditorComponent(undefined);
			return;
		}
		class StatusBorderEditor extends CustomEditor {
			constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) {
				// Same as Pi's default editor; Pi copies padding, border color and handlers onto it.
				super(tui, theme, keybindings, { embedWorkingStatus: true });
				editorTui = tui;
			}
			protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
				const text = this.getText();
				const mode = text.startsWith("!!") ? "bash no-ctx" : text.startsWith("!") ? "bash" : "";
				const label = [modelLabel(ctx), mode].filter(Boolean).join(" · ");
				// Keep the scroll indicator ("↓ N more") when the input overflows.
				if (hiddenLineCount > 0 || !label || width < 8) return super.renderBottomBorder(width, hiddenLineCount);
				const right = ` ${truncateToWidth(label, width - 6)} `;
				return this.borderColor("─".repeat(width - visibleWidth(right) - 2)) + ctx.ui.theme.fg("dim", right) + this.borderColor("──");
			}
		}
		ctx.ui.setEditorComponent((tui, theme, keybindings) => new StatusBorderEditor(tui, theme, keybindings));
	};

	const apply = (ctx: ExtensionContext) => {
		if (ctx.mode === "tui") applyBorder(ctx);
		if (!show.enabled) {
			ctx.ui.setFooter(undefined);
			return;
		}
		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsub = footerData.onBranchChange(() => tui.requestRender());
			rerender = () => tui.requestRender();
			return {
				dispose() {
					unsub();
					rerender = undefined;
				},
				invalidate() {},
				render(width: number): string[] {
					const s = collectStats(ctx);
					const parts: string[] = [];
					if (show.input && s.input) parts.push(`↑${fmt(s.input)}`);
					if (show.output && s.output) parts.push(`↓${fmt(s.output)}`);
					if (show.speed && speed.tps !== null) {
						const tps = speed.tps >= 100 ? `${Math.round(speed.tps)}` : speed.tps.toFixed(1);
						parts.push(`↓${tps} tok/s${speed.ttft !== null ? ` ${fmtDur(speed.ttft)}` : ""}`);
					}
					if (show.cache && (s.cacheRead || s.cacheWrite)) parts.push(`cache: R${fmt(s.cacheRead)} W${fmt(s.cacheWrite)}`);
					if (show.hit && (s.cacheRead || s.cacheWrite) && s.hit !== undefined) parts.push(`hit: ${s.hit.toFixed(1)}%`);
					if (show.cost && s.cost) parts.push(`$${s.cost.toFixed(3)}`);

					if (show.ctx) {
						const cu = ctx.getContextUsage();
						const window = cu?.contextWindow ?? ctx.model?.contextWindow ?? 0;
						const pct = cu?.percent ?? null;
						const text = `ctx ${pct === null ? "?" : `${pct.toFixed(1)}%`}/${fmt(window)}`;
						parts.push(pct !== null && pct > 90 ? theme.fg("error", text) : pct !== null && pct > 70 ? theme.fg("warning", text) : text);
					}

					const statuses = footerData.getExtensionStatuses();
					const ttl = statuses.get(TTL_STATUS_KEY);
					if (show.ttl && ttl) parts.push(ttl);

					if (show.limits) {
						for (const w of ["5h", "7d"] as const) {
							const pct = quota[w];
							if (pct === undefined) continue;
							const text = `${w} ${pct.toFixed(0)}%`;
							parts.push(pct >= 90 ? theme.fg("error", text) : pct >= 70 ? theme.fg("warning", text) : text);
						}
					}

					const left = theme.fg("dim", parts.join(" "));
					const branch = show.branch ? footerData.getGitBranch() : null;
					const modelText = show.border ? "" : modelLabel(ctx);
					const rightText = [modelText, branch ? `(${branch})` : ""].filter(Boolean).join(" ");
					const right = theme.fg("dim", rightText);
					const pad = " ".repeat(Math.max(2, width - visibleWidth(left) - visibleWidth(right)));
					const lines = [truncateToWidth(left + pad + right, width)];

					// Other extensions' statuses on a second line.
					if (show.statuses) {
						const others = [...statuses].filter(([k]) => k !== TTL_STATUS_KEY).map(([, v]) => v);
						if (others.length) lines.push(truncateToWidth(theme.fg("dim", others.join(" ")), width));
					}
					return lines;
				},
			};
		});
	};

	const rerenderAll = () => {
		rerender?.();
		editorTui?.requestRender();
	};
	pi.on("thinking_level_select", rerenderAll);
	pi.on("model_select", rerenderAll);

	pi.on("session_start", (_e, ctx) => {
		if (ctx.mode === "tui") apply(ctx);
	});

	pi.registerCommand("usage", {
		description: "Subscription quota and per-task cost for this session",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/usage requires TUI mode", "error");
				return;
			}
			const MAX_TASKS = 15;
			await ctx.ui.custom<void>(
				(_tui, theme, _kb, done) => ({
					invalidate() {},
					handleInput(data: string) {
						if (matchesKey(data, "escape") || matchesKey(data, "return") || data === "q") done();
					},
					render(width: number): string[] {
						const dim = (s: string) => theme.fg("dim", s);
						const out = [theme.fg("accent", theme.bold("Usage")), ""];

						out.push(theme.bold("Claude subscription"));
						if (quota["5h"] === undefined && quota["7d"] === undefined) {
							out.push(dim("  no data yet (needs a Claude subscription response this session)"));
						}
						for (const w of ["5h", "7d"] as const) {
							const pct = quota[w];
							if (pct === undefined) continue;
							const barW = 20;
							const filled = Math.min(barW, Math.round((pct / 100) * barW));
							const color = pct >= 90 ? "error" : pct >= 70 ? "warning" : "success";
							const bar = theme.fg(color, "█".repeat(filled)) + dim("░".repeat(barW - filled));
							out.push(`  ${w.padEnd(3)} ${bar} ${pct.toFixed(0).padStart(3)}%  ${dim(fmtReset(quotaReset[w]))}`);
						}

						const tasks = collectTasks(ctx);
						const total = tasks.reduce((a, t) => ({ cost: a.cost + t.cost, tokens: a.tokens + t.tokens }), { cost: 0, tokens: 0 });
						out.push("", theme.bold(`Tasks this session (${tasks.length})`) + dim("  API-equiv. cost, tokens excl. cache reads"));
						const row = (cost: string, turns: string, tokens: string, prompt: string) =>
							`  ${cost.padStart(8)} ${turns.padStart(5)} ${tokens.padStart(7)}  ${prompt}`;
						out.push(dim(row("cost", "turns", "tokens", "prompt")));
						if (tasks.length > MAX_TASKS) out.push(dim(`  … ${tasks.length - MAX_TASKS} earlier`));
						for (const t of tasks.slice(-MAX_TASKS)) {
							out.push(row(`$${t.cost.toFixed(3)}`, `${t.turns}`, fmt(t.tokens), t.prompt));
						}
						out.push(theme.bold(row(`$${total.cost.toFixed(3)}`, "", fmt(total.tokens), "total")));
						out.push("", dim("Esc / Enter / q: close"));
						// Framed so it reads as a modal over the transcript.
						const inner = Math.max(1, width - 4);
						const b = (s: string) => theme.fg("border", s);
						return [
							b(`╭${"─".repeat(width - 2)}╮`),
							...out.map((l) => {
								const cell = truncateToWidth(l, inner);
								return `${b("│")} ${cell}${" ".repeat(inner - visibleWidth(cell))} ${b("│")}`;
							}),
							b(`╰${"─".repeat(width - 2)}╯`),
						];
					},
				}),
				{ overlay: true, overlayOptions: { anchor: "center", width: "80%", margin: 1 } },
			);
		},
	});

	pi.registerCommand("statusline", {
		description: "Show/hide statusline items",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/statusline requires TUI mode", "error");
				return;
			}
			await ctx.ui.custom((tui, theme, _kb, done) => {
				const items: SettingItem[] = ITEMS.map(([id, label]) => ({
					id,
					label,
					currentValue: show[id] ? ON : OFF,
					values: [ON, OFF],
				}));
				const container = new Container();
				container.addChild({
					render: () => [theme.fg("accent", theme.bold("Statusline")), theme.fg("dim", "Enter/Space: toggle • Esc: close"), ""],
					invalidate() {},
				});
				const list = new SettingsList(
					items,
					Math.min(items.length + 2, 15),
					getSettingsListTheme(),
					(id, value) => {
						show[id as Key] = value === ON;
						try {
							writeFileSync(CONFIG_PATH, `${JSON.stringify(show, null, 2)}\n`);
						} catch (err) {
							ctx.ui.notify(`Could not save ${CONFIG_PATH}: ${err}`, "error");
						}
						apply(ctx);
					},
					() => done(undefined),
				);
				container.addChild(list);
				return {
					capturesViewportInput: list.capturesViewportInput,
					render: (width: number) => container.render(width),
					invalidate: () => container.invalidate(),
					handleInput(data: string) {
						list.handleInput?.(data);
						tui.requestRender();
					},
				};
			});
		},
	});
}
