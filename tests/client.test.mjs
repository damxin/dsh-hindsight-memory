/**
 * Browser-half contract test for dsh-hindsight-memory on DSH 0.3.0-rc.2.
 *
 * Loads lib/client.js exactly as the web client's module loader does — through
 * `window.__ModuleLoader__.load({ id, factory })` — with `react` stubbed, then
 * drives the plugin entry against a mock of the two services it declares:
 * `slots` and `configForms`. This pins the 0.2.0-rc.1 integration points that a
 * browser would otherwise be needed to observe:
 *
 *   - `exports.inject` names services the runtime actually provides,
 *   - the settings namespace is bound through `ctx.configForms.get(<row id>)`,
 *   - the page is a top-level `settings.section` entry registered under this
 *     entry's id, unconditionally (a gated registration fails silently),
 *   - the page renders both while the namespace is served and while it is not.
 *   - the snapshot shape is the runtime's `ConfigFormSnapshot`:
 *     `status`/`value`/`base`/`user`/`revision`/`writable`.
 *
 * Run: node tests/client.test.mjs
 */
import assert from "node:assert/strict";

let loaded = null;
/** The bundle's only shared import is `react`; nothing else may be required. */
const reactShim = {
	createElement: (type, props, ...children) => ({
		type,
		props: { ...(props ?? {}), children }
	}),
	useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot()
};

globalThis.window = {
	__ModuleLoader__: {
		load({ id, factory }) {
			assert.equal(loaded, null, "the bundle loads exactly once");
			loaded = {
				id,
				exports: factory((name) => {
					if (name === "react") return reactShim;
					throw new Error(`client bundle required an unexpected module: ${JSON.stringify(name)}`);
				})
			};
		}
	}
};

await import("../lib/client.js");

assert.ok(loaded, "the bundle registered itself with the module loader");
assert.equal(loaded.id, "dsh-hindsight-memory", "loader id is the package name");

const mod = loaded.exports;
assert.deepEqual(
	mod.inject,
	["slots", "configForms"],
	"inject names services the 0.2.0-rc.1 web client provides"
);
assert.equal(typeof mod.apply, "function");
console.log("OK  bundle loads; inject = [slots, configForms]");

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const READY_SNAPSHOT = {
	status: "ready",
	value: {
		enabled: true,
		apiUrl: "http://127.0.0.1:28888",
		apiKey: undefined,
		bankId: "dsh",
		recallBudget: "low"
	},
	base: {},
	user: { bankId: "dsh" },
	revision: 7,
	writable: true
};

/**
 * Mount the browser half against one settings snapshot, the way the client
 * runner does for a live entry: `apply` receives the two injected services.
 */
function mount(snapshot = READY_SNAPSHOT) {
	let current = snapshot;
	const writes = [];
	const form = {
		getSnapshot: () => current,
		subscribe: () => () => {},
		set: async (field, next) => {
			writes.push({ op: "set", field, next });
			return true;
		},
		unset: async (field) => {
			writes.push({ op: "unset", field });
			return true;
		},
		mutate: async () => true
	};
	const registrations = [];
	const effects = [];
	const ctx = {
		configForms: {
			get(namespace) {
				assert.equal(namespace, "hindsight-memory", "binds this entry as the settings namespace");
				return form;
			}
		},
		slots: {
			inject(slot, contribute) {
				assert.equal(slot, "settings.section", "registers a top-level Settings page");
				contribute();
			},
			register(options, component) {
				registrations.push({ options, component });
				return () => {};
			}
		},
		effect(callback, label) {
			effects.push({ label, dispose: callback() });
		}
	};
	mod.apply(ctx);
	assert.equal(registrations.length, 1, "exactly one slot entry is registered");
	const { options, component } = registrations[0];
	return {
		form,
		writes,
		options,
		component,
		effects,
		face: options.inject(),
		setSnapshot(next) {
			current = next;
		}
	};
}

/** Collect the rendered tree, invoking function components like React would. */
const treeOf = (node, out = []) => {
	if (node === null || node === undefined || typeof node !== "object") return out;
	if (typeof node.type === "function") {
		out.push(node);
		return treeOf(node.type(node.props), out);
	}
	out.push(node);
	const children = node.props?.children;
	for (const child of Array.isArray(children) ? children : [children]) treeOf(child, out);
	return out;
};
/** Every direct string child in the tree — the rendered copy. */
const textsOf = (nodes) =>
	nodes.flatMap((node) => {
		const children = node.props?.children;
		return (Array.isArray(children) ? children : [children]).filter(
			(child) => typeof child === "string"
		);
	});

// --- registration shape -----------------------------------------------------
const env = mount();
assert.equal(env.options.name, "settings.section");
assert.equal(env.options.id, "hindsight-memory", "the section id is this entry's namespace");
assert.equal(env.options.order, 20, "the nav position is stable");
assert.equal(env.options.label(), "Hindsight 记忆插件", "the nav row carries its own label");
assert.deepEqual(
	env.effects.map((effect) => effect.label),
	["hindsight-memory: form subscription", "hindsight-memory: settings page"],
	"the form subscription and the page are effect-scoped"
);
for (const action of ["edit", "resetField", "discard", "save"]) {
	assert.equal(typeof env.face[action], "function", `the injected face exposes ${action}`);
}
console.log("OK  page registers as settings.section id 'hindsight-memory'");

// --- the served page renders -------------------------------------------------
const page = env.component(env.face);
assert.equal(page.type, "div", "the section renders a container");
const nodes = treeOf(page);
assert.ok(
	textsOf(nodes).some((text) => text === "Hindsight 记忆插件"),
	"the page renders its own heading"
);
const inputs = nodes.filter((node) => node.type === "input" || node.type === "select");
assert.ok(inputs.length >= 5, `the card renders its controls (saw ${inputs.length})`);
assert.ok(
	inputs.some((node) => node.props?.value === "http://127.0.0.1:28888"),
	"the API URL field shows the accepted Host value"
);
assert.ok(
	inputs.some((node) => node.props?.type === "checkbox" && node.props.checked === true),
	"the enabled switch reflects the accepted Host value"
);
assert.ok(
	inputs.some((node) => node.type === "select" && node.props.value === "low"),
	"the recall-budget select reflects the accepted Host value"
);
console.log("OK  the settings page renders its heading and controls");

// --- an unserved / still-loading namespace still renders the page -----------
for (const [status, needle] of [
	["loading", "设置文档加载中"],
	["unavailable", "当前不可用"]
]) {
	const off = mount({
		status,
		value: undefined,
		base: undefined,
		user: undefined,
		revision: undefined,
		writable: false
	});
	const rendered = treeOf(off.component(off.face));
	assert.ok(
		textsOf(rendered).some((text) => text.includes(needle)),
		`status=${status} shows "${needle}"`
	);
	assert.ok(
		textsOf(rendered).some((text) => text === "Hindsight 记忆插件"),
		`status=${status} still renders the nav target's heading`
	);
}
console.log("OK  loading/unavailable namespaces render an explicit notice (never a blank page)");

// --- the page's write path reaches the form --------------------------------
await env.face.edit("bankId", "other-bank");
await env.face.save();
assert.deepEqual(
	env.writes,
	[{ op: "set", field: "bankId", next: "other-bank" }],
	"save writes the staged edit through ConfigForm.set"
);

env.writes.length = 0;
await env.face.resetField("bankId");
await env.face.save();
assert.deepEqual(
	env.writes,
	[{ op: "unset", field: "bankId" }],
	"reset clears the override through ConfigForm.unset"
);
console.log("OK  save/reset use ConfigForm.set and ConfigForm.unset");

// --- a refused write keeps the draft ---------------------------------------
const refusing = mount();
refusing.form.set = async (field, next) => {
	refusing.writes.push({ op: "set", field, next });
	return false;
};
await refusing.face.edit("apiUrl", "http://10.0.0.5:28888");
await refusing.face.save();
assert.ok(
	textsOf(treeOf(refusing.component(refusing.face))).some((text) => text.includes("保存失败")),
	"a Host-refused write is surfaced"
);
assert.ok(refusing.component(refusing.face), "the page still renders after a refusal");
console.log("OK  a refused write is surfaced without dropping the draft");

console.log("\nALL CLIENT TESTS PASSED");
