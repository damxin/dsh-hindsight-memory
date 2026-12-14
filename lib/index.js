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
 *  - `session/event`  (observer)   AUTO-RETAIN: the observer is append-driven —
 *    each committed event arrives once — so a live turn's User/Assistant
 *    transcript is accumulated as it grows and stored to Hindsight when
 *    `turn/end` closes the turn (fire-and-forget; never blocks the loop).
 *    Seeded/replayed history never publishes, so a resumed session neither
 *    re-retains nor re-queries old turns.
 *
 * The injected message follows the harness's own context conventions: a
 * user-role message whose source is `{ kind, form: "snapshot", sections }`,
 * carrying the memory block inside a `<system-reminder>` frame so the model
 * reads it as harness context rather than as the person's own words. The
 * frame is escaped exactly as the harness escapes its own runtime context, so
 * recalled text cannot close the frame early.
 *
 * Configuration is the composition's own entry config: this plugin declares a
 * schemastery `Config` whose live-editable fields are `volatile()`, so the
 * profile's Settings → Plugins → this row applies edits without a restart.
 * Every field is read through {@link readConfig}, which accepts both a plain
 * value and a reactive config reference. The plugin ships its own browser card,
 * so it disables the host's automatic page policy for its namespace.
 *
 * Every Hindsight failure is contained: recall timeouts skip injection and
 * retain errors are logged — chat keeps working with or without the memory
 * server.
 *
 * @module dsh-hindsight-memory
 */
import z from "@deepseek-ai/schemastery";

/** Cordis plugin name, settings namespace, and injected-message source kind. */
const name = "hindsight-memory";

/**
 * Schemastery validation for this plugin's config.
 *
 * `volatile()` marks the fields the Settings page may change on a live
 * composition: the Loader hands them over as reactive references (read with
 * `.get()`) and applies edits without unloading the plugin. `role("secret")`
 * keeps `apiKey` out of every `settings.describe` answer.
 */
const Config = z.object({
	/** Master switch (settings UI toggle); live-reloadable. */
	enabled: z.boolean().default(true).volatile(),
	/** Base URL of the Hindsight API (no trailing slash). */
	apiUrl: z.string().default("http://127.0.0.1:28888").volatile(),
	/** Optional bearer token when the Hindsight API requires auth. */
	apiKey: z.string().role("secret").volatile(),
	/** Memory bank used for recall and retain. */
	bankId: z.string().default("dsh").volatile(),
	/** Recall thoroughness: low / mid / high. */
	recallBudget: z.string().default("low").volatile(),
	/** Master switches. */
	autoRecall: z.boolean().default(true).volatile(),
	autoRetain: z.boolean().default(true).volatile(),
	/** Recall tuning (Hermes-style defaults). */
	recallTypes: z.array(z.string()).default(["observation"]).volatile(),
	maxQueryChars: z.number().default(800).volatile(),
	// 8s: the first recall after a Hindsight restart can be slow (the server
	// lazily imports rerank modules on first use, briefly blocking its event
	// loop); a 3s timeout turned that cold start into a silently skipped turn.
	recallTimeoutMs: z.number().default(8000).volatile(),
	maxMemories: z.number().default(8).volatile(),
	maxBlockChars: z.number().default(4000).volatile(),
	/** Retain tuning. */
	retainContext: z
		.string()
		.default("conversation between the DSH agent and the user")
		.volatile(),
	retainTags: z.array(z.string()).default(["source:dsh"]).volatile(),
	retainTimeoutMs: z.number().default(15000).volatile(),
	maxRetainChars: z.number().default(16000).volatile(),
	/** Also inject/retain for child (subagent/fork) sessions. */
	includeSubagents: z.boolean().default(true).volatile(),
	/** Skip turns whose transcript is shorter than this many characters. */
	minRetainChars: z.number().default(40).volatile(),
	/** Per-turn retain throttle: retain at most once every N turns (1 = every). */
	retainEveryNTurns: z.number().default(1).volatile(),
	/** Log recall/retain activity. */
	verbose: z.boolean().default(false).volatile()
});

/** Keys this plugin owns in its config. */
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
// Config access (plain value now, reactive reference when volatile)
// ---------------------------------------------------------------------------

/**
 * Read one config field: a `volatile()` field arrives as a reactive reference
 * whose `get()` is authoritative, while a non-volatile field arrives as a plain
 * value. Accepting both keeps this plugin loadable on either shape.
 * @param field - the entry config's field, or undefined.
 * @returns the current value.
 */
function valueOf(field) {
	if (field !== null && typeof field === "object" && typeof field.get === "function") {
		return field.get();
	}
	return field;
}

/**
 * Resolve the current entry config to plain values, so defaults apply to every
 * absent or undefined field. Recomputed per read, so a live edit made in the
 * Settings page is visible on the next turn without a restart.
 *
 * Both ends unwrap references: the composition may hand a `volatile()` field
 * over as a reference, and schemastery resolves a `volatile()` schema back into
 * one — the plugin itself always works with plain values.
 * @param config - the plugin's entry config from the composition layers.
 * @returns the fully defaulted config, with every field a plain value.
 */
function readConfig(config) {
	const source = config ?? {};
	const picked = {};
	for (const key of CONFIG_KEYS) {
		if (Object.hasOwn(source, key)) picked[key] = valueOf(source[key]);
	}
	let resolved;
	try {
		resolved = Config(picked);
	} catch {
		// An invalid live edit must never take the plugin down: fall back to the
		// schema defaults until the user corrects the field.
		resolved = Config({});
	}
	const plain = {};
	for (const key of CONFIG_KEYS) plain[key] = valueOf(resolved[key]);
	return plain;
}

// ---------------------------------------------------------------------------
// Message construction (mirrors dsh-llm value semantics: identified, frozen)
// ---------------------------------------------------------------------------

/**
 * Freeze a value and everything it holds.
 * @param value - the value to freeze.
 * @returns the same value, frozen.
 */
function deepFreeze(value) {
	if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
		return value;
	}
	Object.freeze(value);
	for (const child of Object.values(value)) deepFreeze(child);
	return value;
}

/**
 * Build one identified, immutable user-role message.
 *
 * The harness owns message identity and immutability (`dsh-llm`'s
 * `createUserMessage`): the message is detached from its inputs, frozen all
 * the way down, and carries a fresh stable identity. A linked package
 * resolves its imports from its own directory rather than from the runtime's
 * installation, so this plugin cannot import that helper and reproduces the
 * same semantics instead.
 * @param input - the message body and its producer source.
 * @returns an immutable user-role message.
 */
function createUserMessage(input) {
	return deepFreeze(
		structuredClone({
			...input,
			role: "user",
			id: crypto.randomUUID()
		})
	);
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

/**
 * True for a message the human actually wrote. Every producer declares its own
 * source `kind` (this plugin's is {@link name}; harness context injections use
 * `time-context`, `system-prompt`, `model`, `tool`, …), so "the user" is exactly
 * the `user` kind — plugin-injected context is never queried or retained.
 */
function isHumanMessage(message) {
	return message?.source?.kind === "user";
}

/**
 * The session's committed events, oldest first. Prefers the supported snapshot
 * reader and falls back to the older array-shaped logs.
 * @param session - the session whose log is read.
 * @returns a possibly empty event array.
 */
function sessionEvents(session) {
	if (typeof session?.snapshotEvents === "function") {
		try {
			return session.snapshotEvents() ?? [];
		} catch {
			return [];
		}
	}
	return session?.events ?? session?.log ?? [];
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
 * Build the recall query: the newest human user text among the proposed step
 * messages, falling back to the newest human user message already recorded in
 * the session log.
 */
function extractQuery(decisionMessages, agent, maxChars) {
	const proposed = Array.isArray(decisionMessages) ? decisionMessages : [];
	for (let i = proposed.length - 1; i >= 0; i--) {
		const message = proposed[i];
		if (message?.role === "user" && isHumanMessage(message)) {
			const text = stripSystemReminders(textOf(message)).trim();
			if (text) return text.slice(0, maxChars);
		}
	}
	const events = sessionEvents(agent?.session);
	for (let i = events.length - 1; i >= 0; i--) {
		const event = events[i];
		if (event?.type !== "user/message") continue;
		const message = event.data;
		if (message?.role === "user" && isHumanMessage(message)) {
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

/**
 * Render the recalled memories as one model-facing block, without any
 * surrounding frame.
 * @param results - the recall results, newest and most relevant first.
 * @param config - the resolved plugin config (block bounds).
 * @returns the block text, or an empty string when nothing survived the bounds.
 */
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

/**
 * Escape a reminder body so recalled text cannot close the harness's
 * `<system-reminder>` frame early. The harness applies the same escaping to
 * the runtime context it injects; without it a stored memory containing the
 * closing tag would end the frame and let the rest of that memory read as
 * the person's own words.
 * @param text - the block text to place inside the frame.
 * @returns the escaped text.
 */
function escapeReminderBody(text) {
	return String(text).replace(
		/<\/system-reminder\s*>/gi,
		(tag) => `<\\${tag.slice(1)}`
	);
}

async function hindsightFetch(config, path, body, timeoutMs) {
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
 * 4xx answers, so a real rejection still degrades after a single attempt.
 */
async function recallWithRetry(config, query) {
	let lastError;
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			return await hindsightFetch(
				config,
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
				const payload = await recallWithRetry(config, query);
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
				// The downstream decision may carry more than the messages —
				// `startsRequestSeries` marks a new model-message series — so it
				// is spread rather than rebuilt from `kind` alone.
				...decision,
				kind: "enter",
				messages: [
					...decision.messages,
					createUserMessage({
						// The harness reads injected context inside a
						// `<system-reminder>` frame, so the model takes the block
						// for harness context instead of for the person's words.
						content: [
							{
								type: "text",
								text: `<system-reminder>\n${escapeReminderBody(text)}\n</system-reminder>`
							}
						],
						// Each producer declares its own source kind; the harness reads
						// `form: "snapshot"` with named sections to present the injection.
						source: {
							kind: name,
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
	return reason?.kind === "aborted";
}

function registerTurnRetain(ctx, runtime) {
	/** Per-session accumulation of the turn currently open. */
	const turns = new WeakMap();
	/** Per-session count of retained turns (for retainEveryNTurns). */
	const retainedTurns = new WeakMap();

	// Append-driven observer: `session/event` delivers each committed event
	// exactly once, so the open turn's transcript grows incrementally instead of
	// being re-scanned from the log at every turn end. Seeded history never
	// publishes, which is what keeps a resumed session from re-retaining.
	ctx.on("session/event", (session, event) => {
		try {
			if (!event || typeof event.type !== "string") return;
			if (event.type === "turn/start") {
				const config = runtime.current;
				if (!config.enabled || !config.autoRetain) return;
				if (!config.includeSubagents && session?.header?.parentSession != null) {
					return;
				}
				turns.set(session, {
					turn: event.data?.turn,
					entries: [],
					assistantChars: 0
				});
				return;
			}
			const state = turns.get(session);
			// No open turn: a resumed session's first live turn, or a turn this
			// observer joined midway. Nothing to accumulate yet.
			if (state === undefined) return;
			if (event.type === "user/message") {
				const message = event.data;
				if (isHumanMessage(message)) {
					const text = textOf(message).trim();
					if (text) state.entries.push({ role: "User", text });
				}
				return;
			}
			if (event.type === "assistant/message") {
				const text = textOf(event.data?.message).trim();
				if (text) {
					state.entries.push({ role: "Assistant", text });
					state.assistantChars += text.length;
				}
				return;
			}
			if (event.type !== "turn/end") return;
			turns.delete(session);
			if (isSkippableTurnEnd(event.data?.reason)) return;

			const config = runtime.current;
			if (!config.enabled || !config.autoRetain) return;
			if (!config.includeSubagents && session?.header?.parentSession != null) {
				return;
			}
			const retained = retainedTurns.get(session) ?? 0;
			retainedTurns.set(session, retained + 1);
			if (
				config.retainEveryNTurns > 1 &&
				retained % config.retainEveryNTurns !== 0
			) {
				return;
			}
			if (state.entries.length === 0) return;
			let content = state.entries
				.map((entry) => `${entry.role}: ${entry.text}`)
				.join("\n\n");
			if (content.length > config.maxRetainChars) {
				content = `${content.slice(0, config.maxRetainChars)}…`;
			}
			if (
				content.length < config.minRetainChars ||
				state.assistantChars === 0
			) {
				return;
			}
			const item = {
				content,
				context: config.retainContext,
				document_id: `dsh-${session?.id ?? "session"}`,
				timestamp: new Date(event.time ?? Date.now()).toISOString()
			};
			if (config.retainTags.length > 0) item.tags = [...config.retainTags];
			hindsightFetch(
				config,
				`/v1/default/banks/${encodeURIComponent(config.bankId)}/memories`,
				{ items: [item], async: true },
				config.retainTimeoutMs
			)
				.then(() => {
					ctx.logger?.debug?.(
						`hindsight-memory: retained turn ${state.turn} (${content.length} chars)`
					);
				})
				.catch((error) => {
					ctx.logger?.warn?.(
						`hindsight-memory: retain failed (${error?.message ?? error})`
					);
				});
		} catch (error) {
			ctx.logger?.warn?.(
				`hindsight-memory: session/event observer error (${error?.message ?? error})`
			);
		}
	});
}

/**
 * Cordis plugin entry.
 * @param ctx - plugin-scoped cordis context; listeners die with it.
 * @param config - the composition's entry config (volatile fields are references).
 */
function apply(ctx, config) {
	/** Live configuration mirror; recomputed so volatile edits apply next turn. */
	const runtime = {
		get current() {
			return readConfig(config);
		}
	};

	// This plugin ships its own browser card, so it owns its configuration page:
	// opt out of the host's automatic page policy for this entry.
	ctx.inject?.(["settings"], (sctx) => {
		try {
			if (typeof sctx.settings?.configure !== "function") return;
			sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber));
			ctx.logger?.debug?.(
				"hindsight-memory: automatic settings page disabled (custom card ships separately)"
			);
		} catch (error) {
			ctx.logger?.warn?.(
				`hindsight-memory: settings page policy failed (${error?.message ?? error})`
			);
		}
	});

	registerPreStepRecall(ctx, runtime);
	registerTurnRetain(ctx, runtime);
	const current = runtime.current;
	ctx.logger?.info?.(
		`hindsight-memory: active (api=${current.apiUrl} bank=${current.bankId} enabled=${current.enabled !== false})`
	);
}

export { Config, apply, name };
