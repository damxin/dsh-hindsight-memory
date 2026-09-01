/**
 * dsh-hindsight-memory — Hindsight long-term memory for DeepSeek Harness.
 *
 * Hermes-style pipeline memory without any agent-visible tools:
 *
 *  - `agent/pre-step`  (waterfall)  AUTO-RECALL: once per turn, at the first
 *    LLM call (step 1) — mirroring hermes-agent's once-per-turn prologue
 *    prefetch. Takes the newest user text, queries the Hindsight bank, and
 *    appends one plugin-sourced user message carrying the relevant memories.
 *    Steps 2..N of the turn see the persisted step-1 block and do not re-call
 *    recall (turn-claimed WeakMap guards replays).
 *
 *  - `session/event`  (observer)   AUTO-RETAIN: when a turn ends, assemble the
 *    User/Assistant transcript of that turn from the session log and store it
 *    to Hindsight asynchronously (fire-and-forget; never blocks the loop).
 *
 * Configuration is a registered settings namespace (`hindsight-memory`): the
 * bundle-patch insert config is the composition `base` layer, user edits made
 * in the web settings UI land in `settings.yaml` as the user layer, and a
 * scope watcher adopts changes live — no restart needed. Without a settings
 * service the plugin still runs on its entry config.
 *
 * Every Hindsight failure is contained: recall timeouts skip injection and
 * retain errors are logged — chat keeps working with or without the memory
 * server.
 */
import z from "@deepseek-ai/schemastery";
import "@deepseek-ai/cordis";

/** Cordis plugin name and settings namespace. */
const name = "hindsight-memory";

/** Schemastery validation for {@link Config}; every key is optional. */
const Config = z.object({
	/** Master switch (settings UI toggle); live-reloadable. */
	enabled: z.boolean().default(true),
	/** Base URL of the Hindsight API (no trailing slash). */
	apiUrl: z.string().default("http://127.0.0.1:28888"),
	/** Optional bearer token when the Hindsight API requires auth. */
	apiKey: z.string(),
	/** Memory bank used for recall and retain. */
	bankId: z.string().default("dsh"),
	/** Recall thoroughness: low / mid / high. */
	recallBudget: z.string().default("low"),
	/** Master switches. */
	autoRecall: z.boolean().default(true),
	autoRetain: z.boolean().default(true),
	/** Recall tuning (Hermes-style defaults). */
	recallTypes: z.array(z.string()).default(["observation"]),
	maxQueryChars: z.number().default(800),
	// 8s: the first recall after a Hindsight restart can be slow (the server
	// lazily imports rerank modules on first use, briefly blocking its event
	// loop); a 3s timeout turned that cold start into a silently skipped turn.
	recallTimeoutMs: z.number().default(8000),
	maxMemories: z.number().default(8),
	maxBlockChars: z.number().default(4000),
	/** Retain tuning. */
	retainContext: z
		.string()
		.default("conversation between the DSH agent and the user"),
	retainTags: z.array(z.string()).default(["source:dsh"]),
	retainTimeoutMs: z.number().default(15000),
	maxRetainChars: z.number().default(16000),
	/** Also inject/retain for child (subagent/fork) sessions. */
	includeSubagents: z.boolean().default(true),
	/** Skip turns whose transcript is shorter than this many characters. */
	minRetainChars: z.number().default(40),
	/** Per-turn retain throttle: retain at most once every N turns (1 = every). */
	retainEveryNTurns: z.number().default(1),
	/** Log recall/retain activity. */
	verbose: z.boolean().default(false)
});

/** Keys this plugin owns in its settings namespace (base-layer picks). */
const CONFIG_KEYS = [
	"enabled",
	"apiUrl",
	"apiKey",
	"bankId",
	"recallBudget",
	"autoRecall",
	"autoRetain",
	"recallTypes",
	"maxQueryChars",
	"recallTimeoutMs",
	"maxMemories",
	"maxBlockChars",
	"retainContext",
	"retainTags",
	"retainTimeoutMs",
	"maxRetainChars",
	"includeSubagents",
	"minRetainChars",
	"retainEveryNTurns",
	"verbose"
];

/** Allowed recallBudget values; anything else falls back to "low". */
const BUDGETS = new Set(["low", "mid", "high"]);

// ---------------------------------------------------------------------------
// Message construction (mirrors dsh-llm value semantics: identified, frozen)
// ---------------------------------------------------------------------------

function createUserMessage(input) {
	return Object.freeze({
		...input,
		role: "user",
		id: crypto.randomUUID()
	});
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Extract concatenated text of all text blocks of a message content array. */
function textOf(message) {
	const content = message?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

/** True for messages the plugin (or any plugin) injected — never queried/kept. */
function isPluginSourced(message) {
	return message?.source?.kind === "plugin";
}

/**
 * Strip harness-injected <system-reminder>…</system-reminder> blocks (and an
 * unclosed leading one, e.g. when maxQueryChars truncated the tail) so that
 * only the human's actual words become the recall query. Turn-1 messages
 * embed the skill catalog as a reminder block; querying it verbatim once
 * produced a garbage query that missed every relevant memory.
 */
function stripSystemReminders(text) {
	return String(text ?? "").replace(
		/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g,
		""
	);
}

/**
 * Build the recall query: the newest non-plugin user text among the proposed
 * step messages, falling back to the newest non-plugin user message already
 * recorded in the session log.
 */
function extractQuery(decisionMessages, agent, maxChars) {
	const proposed = Array.isArray(decisionMessages) ? decisionMessages : [];
	for (let i = proposed.length - 1; i >= 0; i--) {
		const message = proposed[i];
		if (message?.role === "user" && !isPluginSourced(message)) {
			const text = stripSystemReminders(textOf(message)).trim();
			if (text) return text.slice(0, maxChars);
		}
	}
	const events = agent?.session?.events ?? agent?.session?.log ?? [];
	for (let i = events.length - 1; i >= 0; i--) {
		const event = events[i];
		if (event?.type !== "user/message") continue;
		const message = event.data;
		if (message?.role === "user" && !isPluginSourced(message)) {
			const text = stripSystemReminders(textOf(message)).trim();
			if (text) return text.slice(0, maxChars);
		}
	}
	return "";
}

/** Preamble text (Hermes-style) shown ahead of recalled memories. */
const PREAMBLE =
	"Relevant memories from past conversations (prioritize recent when conflicting). " +
	"Only use memories that are directly useful to continue this conversation; ignore the rest:";

/**
 * Hermes-parity trivial-prompt gate (`is_trivial_prompt`): greetings,
 * acknowledgements, and slash commands carry nothing worth recalling, so they
 * skip the recall HTTP call entirely. Exact-match after lowercasing and
 * trailing-punctuation trim; short CJK replies are covered by the set.
 */
const TRIVIAL_PROMPTS = new Set([
	// English
	"ok", "okay", "k", "kk", "yes", "no", "y", "n", "yeah", "yep", "yup", "nope",
	"sure", "thanks", "thank you", "thank u", "thx", "ty", "tysm", "got it",
	"gotcha", "cool", "nice", "great", "good", "fine", "done", "next", "continue",
	"go", "go on", "keep going", "proceed", "resume", "hi", "hello", "hey", "yo",
	"sup", "morning", "afternoon", "evening", "lol", "haha",
	// Chinese
	"嗨", "哈喽", "你好", "您好", "在吗", "喂", "嗯", "嗯嗯", "嗯呐", "哦", "噢",
	"喔", "好", "好的", "好吧", "好嘞", "好哒", "行", "行的", "行的呢", "可以",
	"是的", "对", "对的", "没错", "是滴", "不", "不用", "不了", "不用了", "谢谢",
	"谢谢啦", "感谢", "多谢", "辛苦了", "收到", "明白", "明白了", "了解", "了解了",
	"知道了", "知道啦", "懂了", "继续", "接着来", "继续吧", "下一步", "完成",
	"好了", "完事", "没问题"
]);

function isTrivialPrompt(query) {
	const text = String(query ?? "")
		.trim()
		.toLowerCase()
		.replace(/[!,.;:?!~\s\uFF01\uFF1F\u3002\uFF0C\uFF1B\uFF1A\u3001\uFF5E]+$/g, "")
		.trim();
	if (!text) return true;
	if (text.startsWith("/")) return true; // slash commands
	return TRIVIAL_PROMPTS.has(text);
}

function renderMemoryBlock(results, config) {
	const lines = [];
	let used = 0;
	for (const result of results) {
		if (lines.length >= config.maxMemories) break;
		const text = String(result?.text ?? result?.content ?? "").trim();
		if (!text) continue;
		const line = `- ${text}`;
		if (used + line.length > config.maxBlockChars) break;
		lines.push(line);
		used += line.length;
	}
	if (lines.length === 0) return "";
	return `${PREAMBLE}\n${lines.join("\n")}`;
}

async function hindsightFetch(runtime, path, body, timeoutMs) {
	const config = runtime.current;
	const headers = { "content-type": "application/json" };
	if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
	const response = await fetch(
		`${String(config.apiUrl ?? "").replace(/\/+$/, "")}${path}`,
		{
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs)
		}
	);
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(`hindsight ${path} -> ${response.status} ${detail.slice(0, 300)}`);
	}
	return response.json();
}

const RECALL_RETRIABLE = /timeout|abort|fetch failed|network|econn|socket|terminated/i;

/**
 * Recall with exactly one retry for transient failures. The first call after
 * a Hindsight restart can exceed the timeout while the server warms lazily
 * imported rerank modules (beartype-instrumented cold import blocking its
 * event loop); a warm second attempt completes in well under a second. The
 * retry only fires for timeout/abort/network-shaped errors, never for HTTP
 * 4xx answers, so a real rejections still degrade after a single attempt.
 */
async function recallWithRetry(runtime, config, query) {
	let lastError;
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			return await hindsightFetch(
				runtime,
				`/v1/default/banks/${encodeURIComponent(config.bankId)}/memories/recall`,
				{
					query,
					types: config.recallTypes,
					budget: BUDGETS.has(config.recallBudget) ? config.recallBudget : "low",
					max_tokens: 2048
				},
				config.recallTimeoutMs
			);
		} catch (error) {
			lastError = error;
			const retriable =
				error?.name === "TimeoutError" ||
				error?.name === "AbortError" ||
				RECALL_RETRIABLE.test(String(error?.message ?? error));
			if (!retriable || attempt === 2) break;
		}
	}
	throw lastError;
}

// ---------------------------------------------------------------------------
// AUTO-RECALL: agent/pre-step injection
// ---------------------------------------------------------------------------

function registerPreStepRecall(ctx, runtime) {
	// Hermes-parity turn gate: recall fires once per turn, at the first LLM
	// call (step 1). Later steps of the same turn reuse the transcript copy of
	// that single injection — matching hermes-agent's ext_prefetch_cache
	// ("every pass this turn sends identical bytes"), instead of re-recalling
	// per step and piling duplicate blocks into persisted session history.
	const injectedTurns = new WeakMap(); // agent -> turn number already claimed
	ctx.on(
		"agent/pre-step",
		async ({ agent, turn = 0, step = 0, signal }, next) => {
			const decision = await next();
			const config = runtime.current;
			if (!config.enabled || !config.autoRecall) return decision;
			if (!decision || decision.kind === "reject" || signal?.aborted) {
				return decision;
			}
			if (step !== 1) return decision;
			if (injectedTurns.get(agent) === turn) return decision;
			injectedTurns.set(agent, turn);
			if (
				!config.includeSubagents &&
				agent?.session?.header?.parentSession != null
			) {
				return decision;
			}
			const query = extractQuery(decision.messages, agent, config.maxQueryChars);
			if (!query) return decision;
			if (isTrivialPrompt(query)) return decision;
			let results;
			try {
				const payload = await recallWithRetry(runtime, config, query);
				results = Array.isArray(payload?.results) ? payload.results : [];
			} catch (error) {
				ctx.logger?.warn?.(
					`hindsight-memory: recall skipped (${error?.message ?? error})`
				);
				return decision;
			}
			const text = renderMemoryBlock(results, config);
			if (!text) return decision;
			ctx.logger?.debug?.(
				`hindsight-memory: injected ${results.length} memory item(s) for step query: ${JSON.stringify(query.slice(0, 80))}`
			);
			return {
				kind: "enter",
				messages: [
					...decision.messages,
					createUserMessage({
						content: [{ type: "text", text }],
						source: {
							kind: "plugin",
							plugin: name,
							form: "snapshot",
							sections: [{ name, text }]
						}
					})
				]
			};
		},
		{ prepend: true }
	);
}

// ---------------------------------------------------------------------------
// AUTO-RETAIN: session/event turn capture
// ---------------------------------------------------------------------------

/** Skip terminal reasons that carry no durable exchange worth remembering. */
function isSkippableTurnEnd(reason) {
	const kind = reason?.kind;
	return kind === "disposed" || kind === "aborted";
}

/** Collect the User/Assistant transcript of one turn from the session log. */
function collectTurnTranscript(events, turn) {
	const startIndex = events.findLastIndex(
		(event) => event.type === "turn/start" && event.data?.turn === turn
	);
	if (startIndex < 0) return null;
	const entries = [];
	for (let i = startIndex + 1; i < events.length; i++) {
		const event = events[i];
		if (event.type === "turn/end") break;
		if (event.type === "user/message") {
			const message = event.data;
			if (message?.role === "user" && !isPluginSourced(message)) {
				const sourceKind = message.source?.kind;
				if (sourceKind === "user" || sourceKind === undefined) {
					const text = textOf(message).trim();
					if (text) entries.push({ role: "User", text });
				}
			}
		} else if (event.type === "assistant/message") {
			const text = textOf(event.data?.message).trim();
			if (text) entries.push({ role: "Assistant", text });
		}
	}
	const assistantChars = entries
		.filter((entry) => entry.role === "Assistant")
		.reduce((sum, entry) => sum + entry.text.length, 0);
	return { entries, assistantChars };
}

function registerTurnRetain(ctx, runtime) {
	/** Per-session cursor of already-processed event counts. */
	const cursors = new WeakMap();
	/** Per-session counter of retained turns (for retainEveryNTurns). */
	const retainedTurns = new WeakMap();

	ctx.on("session/event", (session) => {
		try {
			const events = session?.events ?? session?.log;
			if (!Array.isArray(events)) return;
			let cursor = cursors.get(session);
			if (cursor === undefined || cursor > events.length) {
				// First sight in this process: skip replayed/seeded history so a
				// resumed session never re-retains turns from previous runs.
				cursor = session?.firstLiveSeq ?? 0;
			}
			cursors.set(session, events.length);
			const config = runtime.current;
			if (!config.enabled || !config.autoRetain) return;
			if (
				!config.includeSubagents &&
				session?.header?.parentSession != null
			) {
				return;
			}
			while (cursor < events.length) {
				const event = events[cursor++];
				if (event?.type !== "turn/end") continue;
				if (isSkippableTurnEnd(event.data?.reason)) continue;
				const turn = event.data?.turn;
				const retained = retainedTurns.get(session) ?? 0;
				retainedTurns.set(session, retained + 1);
				if (config.retainEveryNTurns > 1 && retained % config.retainEveryNTurns !== 0) {
					continue;
				}
				const transcript = collectTurnTranscript(events, turn);
				if (!transcript) continue;
				let content = transcript.entries
					.map((entry) => `${entry.role}: ${entry.text}`)
					.join("\n\n");
				if (content.length > config.maxRetainChars) {
					content = `${content.slice(0, config.maxRetainChars)}…`;
				}
				if (
					content.length < config.minRetainChars ||
					transcript.assistantChars === 0
				) {
					continue;
				}
				const item = {
					content,
					context: config.retainContext,
					document_id: `dsh-${session?.id ?? "session"}`,
					timestamp: new Date(event.time ?? Date.now()).toISOString()
				};
				if (config.retainTags.length > 0) item.tags = [...config.retainTags];
				hindsightFetch(
					runtime,
					`/v1/default/banks/${encodeURIComponent(config.bankId)}/memories`,
					{ items: [item], async: true },
					config.retainTimeoutMs
				)
					.then(() => {
						ctx.logger?.debug?.(
							`hindsight-memory: retained turn ${turn} (${content.length} chars)`
						);
					})
					.catch((error) => {
						ctx.logger?.warn?.(
							`hindsight-memory: retain failed (${error?.message ?? error})`
						);
					});
			}
		} catch (error) {
			ctx.logger?.warn?.(
				`hindsight-memory: session/event observer error (${error?.message ?? error})`
			);
		}
	});
}

/**
 * Resolve the entry config through the schema so defaults apply even without
 * a settings service; on invalid entry config keep it raw and let the
 * settings schema (registered later) produce the authoritative view.
 */
function resolveEntryConfig(config) {
	try {
		return Config(config ?? {});
	} catch {
		return config ?? {};
	}
}

/** The composition-layer subset this plugin owns in its namespace. */
function pickBase(config) {
	const base = {};
	if (config && typeof config === "object") {
		for (const key of CONFIG_KEYS) {
			if (Object.hasOwn(config, key)) base[key] = config[key];
		}
	}
	return base;
}

/**
 * Cordis plugin entry.
 * @param ctx - plugin-scoped cordis context; listeners die with it.
 * @param config - validated entry config from the composition layers.
 */
function apply(ctx, config) {
	/** Live configuration mirror; swapped by the settings scope when present. */
	const runtime = { current: resolveEntryConfig(config) };

	// Optional settings wiring: register the namespace with the entry config as
	// the base layer, adopt the resolved view, and follow user edits live.
	ctx.inject?.(["settings"], (sctx) => {
		try {
			const scope = sctx.settings.register(name, Config, {
				base: pickBase(config)
			});
			const adopt = () => {
				runtime.current = scope.get();
			};
			adopt();
			scope.watch(adopt);
			ctx.logger?.info?.(
				"hindsight-memory: settings namespace registered (edits apply live)"
			);
		} catch (error) {
			ctx.logger?.warn?.(
				`hindsight-memory: settings registration failed (${error?.message ?? error}); using entry config`
			);
		}
	});

	registerPreStepRecall(ctx, runtime);
	registerTurnRetain(ctx, runtime);
	ctx.logger?.info?.(
		`hindsight-memory: active (api=${runtime.current.apiUrl} bank=${runtime.current.bankId} enabled=${runtime.current.enabled !== false})`
	);
}

export { Config, apply, name };
