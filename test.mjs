// Runs the installed pi against a local stub, so it checks the bytes sent and the cost pi records.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pi-speed-"));
const requests = [];
// Same shape as https://models.dev/api.json
const fast = (input, headers) => ({ experimental: { modes: { fast: { cost: { input }, provider: { headers } } } } });
const catalog = {
	anthropic: { models: { "claude-opus-5-5": fast(8), "claude-opus-5": fast(10, { "anthropic-beta": "fast-mode-2026-02-01" }), "claude-opus-5-6": {} } },
	openai: { models: { "gpt-6.2-sol": fast(4) } },
};
const server = createServer((req, res) => {
	let raw = "";
	req.on("data", (c) => (raw += c));
	req.on("end", () => {
		const body = JSON.parse(raw);
		requests.push({ body, betas: (req.headers["anthropic-beta"] ?? "").split(",") });
		if (!req.url.includes("/messages")) {
			res.writeHead(400, { "content-type": "application/json" });
			return res.end('{"error":{"message":"stub"}}');
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
		const usage = { input_tokens: 1000, output_tokens: 0, speed: body.speed ?? "standard" };
		send("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], usage } });
		send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
		send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
		send("content_block_stop", { index: 0 });
		send("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } });
		send("message_stop", {});
		res.end();
	});
});

before(async () => {
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const baseUrl = `http://127.0.0.1:${server.address().port}`;
	writeFileSync(
		join(dir, "stub.ts"),
		`const realFetch = globalThis.fetch;
		globalThis.fetch = ((url: any, init: any) => String(url).startsWith("https://models.dev/")
			? Promise.resolve(process.env.NO_CATALOG ? new Response("", { status: 503 }) : Response.json(${JSON.stringify(catalog)}))
			: realFetch(url, init)) as any;
		export default (pi: any) => { for (const p of ["anthropic", "openai"]) pi.registerProvider(p, { baseUrl: "${baseUrl}" }); };`,
	);
});
after(() => {
	server.close();
	rmSync(dir, { recursive: true });
});

const save = (settings) => writeFileSync(join(dir, "pi-speed.json"), JSON.stringify(settings));

async function run(model, ...prompts) {
	requests.length = 0;
	const child = spawn(
		process.env.PI_BIN ?? "pi",
		["-ne", "-e", join(dir, "stub.ts"), "-e", join(import.meta.dirname, "index.ts"), "--no-session", "--mode", "json", "--model", model, "-p", ...prompts],
		{
			cwd: dir,
			env: { ...process.env, PI_CODING_AGENT_DIR: dir, ANTHROPIC_API_KEY: "sk-ant-oat-fake", OPENAI_API_KEY: "fake" },
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	let out = "";
	child.stdout.on("data", (c) => (out += c));
	await new Promise((done) => child.on("close", done));
	const costs = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l))
		.filter((e) => e.type === "message_end" && e.message.role === "assistant")
		.map((e) => e.message.usage.cost.total);
	return { requests: [...requests], costs };
}

test("off by default, on after /speed, off after a second /speed", async () => {
	const { requests, costs } = await run("anthropic/claude-opus-5-5", "hi", "/speed", "hi", "/speed", "hi");
	assert.deepEqual(requests.map((r) => r.body.speed), [undefined, "fast", undefined]);
	assert.ok(costs[0] > 0);
	assert.deepEqual(costs, [costs[0], costs[0] * 2, costs[0]]);
});

test("Opus 5 gets the fast beta and keeps pi's own betas", async () => {
	const { requests: [plain, fast] } = await run("anthropic/claude-opus-5", "hi", "/speed", "hi");
	assert.ok(plain.betas.includes("oauth-2025-04-20"));
	assert.deepEqual(fast.betas, [...plain.betas, "fast-mode-2026-02-01"]);
});

test("stays at standard speed when models.dev is down", async () => {
	process.env.NO_CATALOG = "1";
	const { requests } = await run("anthropic/claude-opus-5-5", "/speed", "hi");
	delete process.env.NO_CATALOG;
	assert.equal(requests[0].body.speed, undefined);
});

test("a model without a listed fast mode (Opus 5.6) stays at standard speed", async () => {
	const { requests } = await run("anthropic/claude-opus-5-6", "/speed", "hi");
	assert.equal(requests.length, 1);
	assert.equal(requests[0].body.speed, undefined);
});

test("OpenAI gets the priority tier", async () => {
	const { requests } = await run("openai/gpt-6.2-sol", "/speed", "hi");
	assert.equal(requests[0].body.service_tier, "priority");
});

test("saved defaults: model beats provider beats all, and /speed beats them for the session", async () => {
	const speed = async (settings, model, ...prompts) => {
		save(settings);
		return (await run(model, ...prompts)).requests.map((r) => r.body.speed ?? r.body.service_tier);
	};
	const opus = "anthropic/claude-opus-5-5";
	assert.deepEqual(await speed({ all: true }, opus, "hi"), ["fast"]);
	assert.deepEqual(await speed({ all: true }, "anthropic/claude-opus-5-6", "hi"), [undefined]);
	assert.deepEqual(await speed({ all: true, anthropic: false }, opus, "hi"), [undefined]);
	assert.deepEqual(await speed({ all: true, anthropic: false }, "openai/gpt-6.2-sol", "hi"), ["priority"]);
	assert.deepEqual(await speed({ anthropic: false, [opus]: true }, opus, "hi", "/speed", "hi"), ["fast", undefined]);
	save({});
});
