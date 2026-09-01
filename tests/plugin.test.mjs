/**
 * Local logic test for dsh-hindsight-memory (no network, mock fetch + ctx).
 * Run: node tests/plugin.test.mjs
 */
import assert from "node:assert/strict";
import { Config, apply } from "../lib/index.js";

const calls = [];
globalThis.fetch = async (url, init) => {
	calls.push({ url, init });
	const path = new URL(url).pathname;
	if (path.endsWith("/memories/recall")) {
		return {
			ok: true,
			json: async () => ({
				results: [
					{ text: "NAS has IP address 192.168.1.1" },
					{ text: "" },
					{ text: "User prefers Chinese replies" }
				]
			})
		};
	}
	return { ok: true, json: async () => ({ success: true }) };
};

// --- Config defaults -------------------------------------------------------
const config = Config({});
assert.equal(config.apiUrl, "http://127.0.0.1:28888");
assert.equal(config.bankId, "dsh");
assert.deepEqual(config.recallTypes, ["observation"]);
assert.equal(config.autoRecall, true);
assert.equal(config.autoRetain, true);
assert.deepEqual(config.retainTags, ["source:dsh"]);
console.log("OK  Config defaults resolve");

// --- capture listeners -----------------------------------------------------
const listeners = new Map();
const logs = [];
const ctx = {
	on(event, listener, opts) {
		listeners.set(event, { listener, opts });
	},
	logger: {
		info: (m) => logs.push(`info: ${m}`),
		warn: (m) => logs.push(`warn: ${m}`),
		debug: (m) => logs.push(`debug: ${m}`)
	}
};
apply(ctx, config);
assert.ok(listeners.has("agent/pre-step"), "pre-step listener registered");
assert.ok(listeners.has("session/event"), "session/event listener registered");
assert.deepEqual(listeners.get("agent/pre-step").opts, { prepend: true });
console.log("OK  listeners registered (pre-step prepend, session/event)");

const fakeAgent = (events = [], parentSession = undefined) => ({
	session: { events, header: parentSession ? { parentSession } : {}, id: "s-test" }
});
const userMsg = (text) => ({
	role: "user",
	content: [{ type: "text", text }],
	source: { kind: "user" }
});

// --- pre-step injection ----------------------------------------------------
calls.length = 0;
const preStep = listeners.get("agent/pre-step").listener;
const signal = AbortSignal.timeout(1000);
const decision = await preStep(
	{ agent: fakeAgent(), turn: 1, step: 1, signal },
	async () => ({ kind: "enter", messages: [userMsg("我的 NAS IP 是多少?")] })
);
assert.equal(decision.kind, "enter");
assert.equal(decision.messages.length, 2);
const injected = decision.messages[1];
assert.equal(injected.role, "user");
assert.equal(injected.source.kind, "plugin");
assert.equal(injected.source.plugin, "hindsight-memory");
assert.ok(injected.id, "injected message carries an id");
assert.match(injected.content[0].text, /192\.168\.1\.1/);
assert.match(injected.content[0].text, /Relevant memories from past conversations/);
assert.equal(calls.length, 1);
assert.match(calls[0].url, /\/v1\/default\/banks\/dsh\/memories\/recall$/);
const recallBody = JSON.parse(calls[0].init.body);
assert.equal(recallBody.query, "我的 NAS IP 是多少?");
assert.deepEqual(recallBody.types, ["observation"]);
assert.equal(recallBody.budget, "low");
console.log("OK  pre-step injects plugin-sourced memory message (recall body valid)");

// --- pre-step: <system-reminder> blocks are stripped from the query ---------
calls.length = 0;
const reminderMsg = {
	role: "user",
	content: [
		{
			type: "text",
			text: "<system-reminder>\nA skill is a reusable set of task-specific instructions...\n</system-reminder>"
		},
		{ type: "text", text: "Alice 现在住在哪个城市？" }
	],
	source: { kind: "user" }
};
const dReminder = await preStep(
	{ agent: fakeAgent(), turn: 1, step: 1, signal },
	async () => ({ kind: "enter", messages: [reminderMsg] })
);
assert.equal(dReminder.messages.length, 2, "injection still happens for reminder-carrying messages");
assert.equal(
	JSON.parse(calls[0].init.body).query,
	"Alice 现在住在哪个城市？",
	"system-reminder text never becomes the recall query"
);
console.log("OK  <system-reminder> blocks stripped from recall query");

// --- pre-step: reminder-only message does not recall ------------------------
calls.length = 0;
const onlyReminderMsg = {
	role: "user",
	content: [
		{ type: "text", text: "<system-reminder>\nCurrent runtime context snapshot...\n</system-reminder>" }
	],
	source: { kind: "user" }
};
const dOnlyReminder = await preStep(
	{ agent: fakeAgent(), turn: 1, step: 1, signal },
	async () => ({ kind: "enter", messages: [onlyReminderMsg] })
);
assert.equal(dOnlyReminder.messages.length, 1, "nothing injected when only reminders remain");
assert.equal(calls.length, 0, "no recall call for reminder-only messages");
console.log("OK  reminder-only user text skips recall entirely");

// --- pre-step: query falls back to session history -------------------------
calls.length = 0;
const agentWithHistory = fakeAgent([
	{ type: "turn/start", time: 1, data: { turn: 1 } },
	{ type: "user/message", time: 2, data: userMsg("earlier question about searxng") },
	{ type: "assistant/message", time: 3, data: { message: { role: "assistant", content: [{ type: "text", text: "answer" }] } } }
]);
const d2 = await preStep(
	{ agent: agentWithHistory, turn: 1, step: 1, signal },
	async () => ({ kind: "enter", messages: [] })
);
assert.equal(d2.messages.length, 1);
assert.equal(JSON.parse(calls[0].init.body).query, "earlier question about searxng");
console.log("OK  query falls back to newest session-history user message");

// --- pre-step: no user text -> no recall -----------------------------------
calls.length = 0;
const d3 = await preStep({ agent: fakeAgent(), turn: 1, step: 1, signal }, async () => ({ kind: "enter", messages: [] }));
assert.equal(d3.messages.length, 0);
assert.equal(calls.length, 0);
console.log("OK  no query -> no recall call");

// --- trivial prompts skip recall (Hermes is_trivial_prompt parity) ----------
calls.length = 0;
for (const trivial of ["好的", "嗯", "ok", "谢谢！", "收到。", "/compact", "继续"]) {
	await preStep(
		{ agent: fakeAgent(), turn: 1, step: 1, signal },
		async () => ({ kind: "enter", messages: [userMsg(trivial)] })
	);
}
assert.equal(calls.length, 0, "trivial prompts and slash commands make no recall call");
const dTrivialBoundary = await preStep(
	{ agent: fakeAgent(), turn: 1, step: 1, signal },
	async () => ({ kind: "enter", messages: [userMsg("继续帮我调试 searxng 的问题")] })
);
assert.equal(dTrivialBoundary.messages.length, 2, "a real question after trivial ones still recalls");
assert.equal(calls.length, 1);
console.log("OK  trivial prompts skip recall; real questions unaffected");

// --- turn gate: later steps of a turn never re-recall -----------------------
calls.length = 0;
const multiAgent = fakeAgent();
const dStep2 = await preStep(
	{ agent: multiAgent, turn: 1, step: 2, signal },
	async () => ({ kind: "enter", messages: [userMsg("follow-up during tool loop")] })
);
assert.equal(dStep2.messages.length, 1, "step 2 decision passes through untouched");
assert.equal(calls.length, 0, "step 2 makes no recall HTTP call");
console.log("OK  step>1 skips recall (Hermes parity: inject at turn boundary only)");

// --- turn gate: replayed step-1 of the same turn is claimed -----------------
const dFirst = await preStep(
	{ agent: multiAgent, turn: 5, step: 1, signal },
	async () => ({ kind: "enter", messages: [userMsg("turn five question")] })
);
assert.equal(dFirst.messages.length, 2, "first step-1 of a turn injects");
assert.equal(calls.length, 1, "turn 5 recall fired once");
const dReplay = await preStep(
	{ agent: multiAgent, turn: 5, step: 1, signal },
	async () => ({ kind: "enter", messages: [userMsg("turn five question")] })
);
assert.equal(dReplay.messages.length, 1, "replayed step-1 of the same turn is a no-op");
assert.equal(calls.length, 1, "no extra HTTP for the replayed step-1");
const dNextTurn = await preStep(
	{ agent: multiAgent, turn: 6, step: 1, signal },
	async () => ({ kind: "enter", messages: [userMsg("turn six question")] })
);
assert.equal(dNextTurn.messages.length, 2, "next turn recalls and injects again");
assert.equal(calls.length, 2, "one recall per turn");
console.log("OK  turn-level claim: replay dedupes, next turn recalls again");

// --- pre-step: recall failure is contained ---------------------------------
globalThis.fetch = async () => {
	throw new Error("ECONNREFUSED");
};
const d4 = await preStep(
	{ agent: fakeAgent(), turn: 1, step: 1, signal },
	async () => ({ kind: "enter", messages: [userMsg("help me debug the gateway error")] })
);
assert.equal(d4.kind, "enter");
assert.equal(d4.messages.length, 1, "decision passes through unchanged on recall failure");
assert.ok(logs.some((l) => l.startsWith("warn: hindsight-memory: recall skipped")));
console.log("OK  recall failure degrades silently (chat unaffected)");

// --- subagent exclusion ----------------------------------------------------
restoreSuccessFetch();
const cfgNoSub = Config({ includeSubagents: false });
const listenersNoSub = new Map();
apply(
	{ on: (event, listener) => listenersNoSub.set(event, listener), logger: ctx.logger },
	cfgNoSub
);
const d5 = await listenersNoSub.get("agent/pre-step")(
	{ agent: fakeAgent([], "parent-123"), turn: 1, step: 1, signal },
	async () => ({ kind: "enter", messages: [userMsg("subagent task")] })
);
assert.equal(
	d5.messages.length, 1,
	"includeSubagents=false excludes child sessions"
);
console.log("OK  child sessions excludable via includeSubagents=false");

// --- session/event retain --------------------------------------------------
calls.length = 0;
const sessionListener = listeners.get("session/event").listener;
const events = [
	{ type: "turn/start", seq: 0, time: 1, data: { turn: 1 } },
	{ type: "user/message", seq: 1, time: 2, data: userMsg("记住：我的服务器叫 atlas") },
	{
		type: "assistant/message", seq: 2, time: 3,
		data: { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "text", text: "好的，我记住了：你的服务器叫 atlas。" }] } }
	},
	{ type: "turn/end", seq: 3, time: 4, data: { turn: 1, reason: { kind: "completed" } } }
];
const session = { id: "s-abc", events, firstLiveSeq: 0, header: {} };
sessionListener(session);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(calls.length, 1, "one retain call fired");
assert.match(calls[0].url, /\/v1\/default\/banks\/dsh\/memories$/);
const retainBody = JSON.parse(calls[0].init.body);
assert.equal(retainBody.async, true);
assert.equal(retainBody.items.length, 1);
assert.equal(retainBody.items[0].document_id, "dsh-s-abc");
assert.equal(retainBody.items[0].tags[0], "source:dsh");
assert.match(retainBody.items[0].content, /^User: 记住：我的服务器叫 atlas/);
assert.match(retainBody.items[0].content, /Assistant: 好的，我记住了/);
console.log("OK  turn-end retains User/Assistant transcript (body valid)");

// --- resume: firstLiveSeq skips replayed history ---------------------------
calls.length = 0;
const resumed = { id: "s-abc", events, firstLiveSeq: events.length, header: {} };
sessionListener(resumed);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(calls.length, 0, "seeded history is never re-retained");
console.log("OK  resumed sessions skip seeded history (no duplicate retains)");

// --- disposed/aborted turns skipped ----------------------------------------
calls.length = 0;
const aborted = {
	id: "s-2",
	events: [
		...events.slice(0, 3),
		{ type: "turn/end", seq: 3, time: 4, data: { turn: 1, reason: { kind: "aborted" } } }
	],
	firstLiveSeq: 0,
	header: {}
};
sessionListener(aborted);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(calls.length, 0, "aborted turn is not retained");
console.log("OK  aborted turns skipped");

// --- plugin-sourced + tool events excluded from transcript -----------------
calls.length = 0;
const pluginMsg = {
	role: "user",
	content: [{ type: "text", text: "Relevant memories: x" }],
	source: { kind: "plugin", plugin: "hindsight-memory" }
};
const mixed = {
	id: "s-3",
	events: [
		{ type: "turn/start", seq: 0, time: 1, data: { turn: 1 } },
		{ type: "user/message", seq: 1, time: 2, data: pluginMsg },
		{ type: "user/message", seq: 2, time: 3, data: userMsg("real question") },
		{
			type: "assistant/message", seq: 3, time: 4,
			data: { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "text", text: "real answer with enough length to pass the minimum threshold check" }] } }
		},
		{ type: "turn/end", seq: 4, time: 5, data: { turn: 1, reason: { kind: "completed" } } }
	],
	firstLiveSeq: 0,
	header: {}
};
sessionListener(mixed);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(calls.length, 1);
const body3 = JSON.parse(calls[0].init.body);
assert.ok(!body3.items[0].content.includes("Relevant memories"));
assert.match(body3.items[0].content, /^User: real question/);
console.log("OK  plugin-injected messages never enter retained transcripts");

// ***************************************************************************
// Settings-namespace wiring (enabled toggle, live scope adoption, base pick)
// ***************************************************************************

function makeSettingsAwareCtx(scopeImpl, logs2) {
	const listeners2 = new Map();
	const registrations = [];
	let settingsCb;
	return {
		ctx: {
			on(event, listener, opts) {
				listeners2.set(event, { listener, opts });
			},
			inject(services, cb) {
				assert.deepEqual(services, ["settings"]);
				settingsCb = cb;
			},
			logger: {
				info: (m) => logs2.push(`info: ${m}`),
				warn: (m) => logs2.push(`warn: ${m}`),
				debug: (m) => logs2.push(`debug: ${m}`)
			}
		},
		mount() {
			settingsCb({
				settings: {
					register(ns, schema, opts) {
						registrations.push({ ns, schema, opts });
						return scopeImpl;
					}
				}
			});
		},
		registrations,
		listeners: listeners2
	};
}

const scopeState = {
	value: undefined,
	watchers: [],
	get() { return this.value; },
	watch(fn) { this.watchers.push(fn); },
	set(next) { this.value = next; for (const fn of this.watchers) fn(); }
};

// defaults when scope is absent ---------------------------------------------
restoreSuccessFetch();
calls.length = 0;
{
	const logs2 = [];
	const env = makeSettingsAwareCtx(scopeState, logs2);
	apply(env.ctx, { apiUrl: "http://10.0.0.9:28888", bankId: "entry-bank" });
	// settings service mounts later; before that the entry config rules
	let preStep = env.listeners.get("agent/pre-step").listener;
	const d = await preStep(
		{ agent: fakeAgent(), turn: 1, step: 1, signal: AbortSignal.timeout(1000) },
		async () => ({ kind: "enter", messages: [userMsg("question")] })
	);
	assert.equal(d.messages.length, 2, "entry config drives behavior before settings mount");
	assert.equal(new URL(calls[0].url).host, "10.0.0.9:28888", "recall used the entry-config URL");
	// now the settings service appears; scope resolves schema defaults + base
	scopeState.value = {
		enabled: true,
		apiUrl: "http://10.0.0.9:28888",
		bankId: "entry-bank",
		recallBudget: "mid",
		autoRecall: true,
		autoRetain: true,
		recallTypes: ["observation"],
		maxQueryChars: 800,
		recallTimeoutMs: 3000,
		maxMemories: 8,
		maxBlockChars: 4000,
		retainContext: "ctx",
		retainTags: ["source:dsh"],
		retainTimeoutMs: 15000,
		maxRetainChars: 16000,
		includeSubagents: true,
		minRetainChars: 40,
		retainEveryNTurns: 1,
		verbose: false
	};
	env.mount();
	assert.equal(env.registrations.length, 1, "namespace registered once");
	assert.equal(env.registrations[0].ns, "hindsight-memory");
	assert.equal(env.registrations[0].opts.base.apiUrl, "http://10.0.0.9:28888");
	assert.equal(env.registrations[0].opts.base.bankId, "entry-bank");
	assert.ok(logs2.some((l) => l.includes("settings namespace registered")));
	// recall now goes to the scope URL (same here) — and hot watch works:
	calls.length = 0;
	preStep = env.listeners.get("agent/pre-step").listener;
	const d2 = await preStep(
		{ agent: fakeAgent(), turn: 2, step: 1, signal: AbortSignal.timeout(1000) },
		async () => ({ kind: "enter", messages: [userMsg("question 2")] })
	);
	assert.equal(d2.messages.length, 2, "scope-resolved config drives injection after mount");
	assert.equal(new URL(calls[0].url).pathname, "/v1/default/banks/entry-bank/memories/recall");
	// flip enabled + budget live; watcher adopts without restart
	scopeState.set({ ...scopeState.value, enabled: false, recallBudget: "high" });
	const d3 = await preStep(
		{ agent: fakeAgent(), turn: 3, step: 1, signal: AbortSignal.timeout(1000) },
		async () => ({ kind: "enter", messages: [userMsg("question 3")] })
	);
	assert.equal(d3.messages.length, 1, "enabled=false stops injection live (base message only, nothing appended)");
	assert.equal(calls.length, 1, "no recall request while disabled");
	console.log("OK  settings namespace registered; base picked; live toggle works");
}

// enabled=false also gates retain --------------------------------------------
restoreSuccessFetch();
calls.length = 0;
{
	const logs2 = [];
	const env = makeSettingsAwareCtx(scopeState, logs2);
	apply(env.ctx, {});
	env.mount();
	const retainListener = env.listeners.get("session/event").listener;
	const events = [
		{ type: "turn/start", seq: 0, time: 1, data: { turn: 1 } },
		{ type: "user/message", seq: 1, time: 2, data: userMsg("hello there, remembering things") },
		{ type: "assistant/message", seq: 2, time: 3, data: { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "text", text: "a sufficiently long assistant answer for the threshold" }] } } },
		{ type: "turn/end", seq: 3, time: 4, data: { turn: 1, reason: { kind: "completed" } } }
	];
	retainListener({ id: "s-9", events, firstLiveSeq: 0, header: {} });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(calls.length, 0, "enabled=false stops retain live");
	assert.ok(scopeState.value.enabled === false);
	console.log("OK  disabled plugin skips retain as well");
}

// ***************************************************************************
console.log("\nALL TESTS PASSED");

function restoreSuccessFetch() {
	globalThis.fetch = async (url, init) => {
		calls.push({ url, init });
		const path = new URL(url).pathname;
		if (path.endsWith("/memories/recall")) {
			return { ok: true, json: async () => ({ results: [{ text: "mem" }] }) };
		}
		return { ok: true, json: async () => ({ success: true }) };
	};
}
