import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { type SettingItem, SettingsList } from "@earendil-works/pi-tui";

type FastMode = { cost: { input: number }; provider?: { headers?: Record<string, string> } };
type Catalog = Record<string, { models: Record<string, { experimental?: { modes?: { fast?: FastMode } } }> }>;
type Model = { provider: string; id: string; cost: { input: number } };
/** Keys: "all", a provider ("anthropic"), or a model ("anthropic/claude-opus-5-5"). The most specific key wins. */
type Settings = Record<string, boolean>;

const PROVIDERS = { anthropic: "Anthropic", openai: "OpenAI" };
const SESSION = "this session";
const SAVED = "saved defaults";

const lookup = (settings: Settings, model: Model): boolean | undefined =>
	settings[`${model.provider}/${model.id}`] ?? settings[model.provider] ?? settings.all;

export default function (pi: ExtensionAPI) {
	const file = join(getAgentDir(), "pi-speed.json");
	let saved: Settings = {};
	let session: Settings = {}; // Beats saved defaults.
	let catalog: Catalog | undefined;
	let costFactor = 1;

	const fastMode = (model: Model | undefined) =>
		model && model.provider in PROVIDERS ? catalog?.[model.provider]?.models[model.id]?.experimental?.modes?.fast : undefined;
	const multiplier = (model: Model) => (fastMode(model)?.cost.input ?? 0) / (model.cost.input || 1);
	const price = (model: Model) => `${Number(multiplier(model).toFixed(2))}x price`;
	const wanted = (model: Model) => lookup(session, model) ?? lookup(saved, model) ?? false;
	const isFast = (model: Model) => !!fastMode(model) && wanted(model);

	const loadSaved = (ctx: ExtensionContext) => {
		try {
			const entries = Object.entries(JSON.parse(readFileSync(file, "utf8")));
			saved = Object.fromEntries(entries.filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
			return true;
		} catch (error) {
			saved = {};
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
			ctx.ui.notify(`Ignoring ${file} until it is fixed or deleted: ${error}`, "error");
			return false;
		}
	};

	const loadCatalog = async (ctx: ExtensionContext) => {
		try {
			const response = await fetch("https://models.dev/api.json", { signal: AbortSignal.timeout(5_000) });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const { anthropic, openai } = (await response.json()) as Catalog;
			catalog = { anthropic, openai };
			return true;
		} catch (error) {
			ctx.ui.notify(`Could not load the fast mode list from models.dev (${error}). Run /speed to retry.`, "error");
			return false;
		}
	};

	// A widget, because custom footers can hide extension statuses and paid speed must stay visible.
	const showMarker = (ctx: ExtensionContext) => {
		if (ctx.hasUI) ctx.ui.setWidget("speed", ctx.model && isFast(ctx.model) ? [ctx.ui.theme.fg("warning", `⚡ fast (${price(ctx.model)})`)] : undefined);
	};

	const openSettings = async (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return ctx.ui.notify(`The settings menu needs the terminal UI. Edit ${file} instead.`, "warning");
		// Stop on an unreadable file, because saving would overwrite it.
		if (!loadSaved(ctx) || !(await loadCatalog(ctx))) return;
		const models = ctx.modelRegistry.getAvailable().filter(fastMode);
		let layer = SESSION;
		const values = ["inherit", "on", "off"];
		const items: SettingItem[] = [
			{ id: "layer", label: "Change", currentValue: layer, values: [SESSION, SAVED], description: "Session settings end with this session and beat saved defaults." },
			{ id: "all", label: "All models", currentValue: "", values, description: "Used by every model without a more specific setting." },
			...Object.entries(PROVIDERS).map(([id, name]) => ({
				id, label: name, currentValue: "", values, description: `Beats "All models" for ${name}.`,
			})),
			...models.map((model) => ({ id: `${model.provider}/${model.id}`, label: `  ${model.id}`, currentValue: "", values })),
		];
		const refresh = () => {
			const settings = layer === SESSION ? session : saved;
			for (const item of items.slice(1)) item.currentValue = settings[item.id] === undefined ? "inherit" : settings[item.id] ? "on" : "off";
			for (const model of models) {
				const item = items.find(({ id }) => id === `${model.provider}/${model.id}`);
				if (item) item.description = `Now ${wanted(model) ? "fast" : "standard"}. Fast costs ${price(model)}.`;
			}
		};
		refresh();
		await ctx.ui.custom<void>((_tui, _theme, _keys, done) =>
			new SettingsList(items, 14, getSettingsListTheme(), (id, value) => {
				if (id === "layer") layer = value;
				else {
					const settings = layer === SESSION ? session : saved;
					if (value === "inherit") delete settings[id];
					else settings[id] = value === "on";
					if (layer === SAVED) {
						delete session[id]; // So the saved change applies here too, without undoing other session settings.
						try {
							writeFileSync(file, `${JSON.stringify(saved, null, "\t")}\n`);
						} catch (error) {
							ctx.ui.notify(`Could not save ${file}: ${error}`, "error");
						}
					}
				}
				refresh();
				showMarker(ctx);
			}, () => done(), { enableSearch: true }),
		);
	};

	pi.registerCommand("speed", {
		description: "Toggle fast mode for this session, or /speed settings for defaults, providers, and models",
		getArgumentCompletions: (prefix) => (prefix !== "settings" && "settings".startsWith(prefix) ? [{ value: "settings", label: "settings" }] : null),
		handler: async (args, ctx) => {
			if (args.trim() === "settings") return openSettings(ctx);
			if (args.trim()) return ctx.ui.notify("Usage: /speed or /speed settings", "warning");
			// Also turns off on a model without a fast mode, so switching models later stays standard.
			if (ctx.model && catalog && wanted(ctx.model)) {
				session = { all: false };
				ctx.ui.notify("Fast mode off for this session.", "info");
			} else {
				// Fetched each time, so models released mid-session work.
				if (!(await loadCatalog(ctx))) return;
				if (!ctx.model || !fastMode(ctx.model)) {
					return ctx.ui.notify(`models.dev lists no fast mode for ${ctx.model?.id ?? "no model"}.`, "warning");
				}
				session = { all: true };
				const claude = " Claude plans pay from usage credits. Switching re-caches this conversation at the fast price.";
				ctx.ui.notify(`Fast mode on for this session, ${price(ctx.model)}.${ctx.model.provider === "anthropic" ? claude : ""}`, "info");
			}
			showMarker(ctx);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		loadSaved(ctx);
		if (Object.values(saved).includes(true)) await loadCatalog(ctx);
		showMarker(ctx);
	});

	pi.on("model_select", (_event, ctx) => showMarker(ctx));

	pi.on("before_provider_request", (event, ctx) => {
		costFactor = 1;
		if (!ctx.model || !isFast(ctx.model)) return;
		const payload = event.payload as Record<string, unknown> & { betas?: string[] };
		if (ctx.model.provider === "openai") return { ...payload, service_tier: "priority" };
		costFactor = multiplier(ctx.model);
		// Added to the body, because setting the anthropic-beta header makes pi drop its own betas.
		const beta = fastMode(ctx.model)?.provider?.headers?.["anthropic-beta"];
		return { ...payload, speed: "fast", ...(beta ? { betas: [...(payload.betas ?? []), beta] } : {}) };
	});

	// pi prices OpenAI's fast tier itself but not Anthropic's, so raise the cost unless Anthropic served standard speed.
	pi.on("provider_stream_event", (event) => {
		const data = event.data as { type?: string; message?: { usage?: { speed?: string } } };
		if (event.provider === "anthropic" && data?.type === "message_start" && data.message?.usage?.speed !== "fast") costFactor = 1;
	});

	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant" || costFactor === 1) return;
		const { usage } = event.message;
		const cost = { ...usage.cost };
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) cost[key] *= costFactor;
		costFactor = 1;
		return { message: { ...event.message, usage: { ...usage, cost } } };
	});
}
