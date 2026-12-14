/* dsh-hindsight-memory client bundle — the plugin's own page in Settings
 * (设置 → Hindsight 记忆插件).
 *
 * Hand-written against the documented slot contract (`settings.section`, a
 * root list slot whose entries carry `id`/`order`/`label`) and the shared
 * `configForms` service the settings domain provides (`ConfigForm`:
 * getSnapshot/subscribe/set/unset/mutate), so the only shared module required
 * here is `react` — no build step, no Host imports.
 *
 * The namespace bound here is the profile entry id (`hindsight-memory`), which
 * is the id the Host's settings domain publishes for this entry; the entry's
 * own `Config` schema decides which fields it serves.
 *
 * The form stages edits locally and writes them on save (one save = the only
 * moment a draft becomes a document mutation), mirroring the official plugin
 * cards' semantics: per-field override badges, reset-to-composition, and a
 * save that keeps drafts when the Host rejects it.
 */
window.__ModuleLoader__.load({
	id: "dsh-hindsight-memory",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const react = require("react");
		const h = react.createElement;
		const useSyncExternalStore = react.useSyncExternalStore;

		/** Settings namespace edited by this card; must match the Host half. */
		const NS = "hindsight-memory";

		// ---------------------------------------------------------------------
		// Field specs: convert between stored values and draft text
		// ---------------------------------------------------------------------

		const textSpec = (field) => ({
			field,
			format: (value) => (value === undefined || value === null ? "" : String(value)),
			parse: (text) => (text === "" ? { kind: "clear" } : { kind: "set", value: text })
		});
		const boolSpec = (field) => ({
			field,
			format: (value) => (value === undefined ? "" : String(value)),
			parse: (text) =>
				text === ""
					? { kind: "clear" }
					: text === "true"
						? { kind: "set", value: true }
						: text === "false"
							? { kind: "set", value: false }
							: undefined
		});
		const enumSpec = (field, allowed) => ({
			field,
			format: (value) => (value === undefined ? "" : String(value)),
			parse: (text) =>
				text === ""
					? { kind: "clear" }
					: allowed.includes(text)
						? { kind: "set", value: text }
						: undefined
		});

		const SPECS = [
			boolSpec("enabled"),
			textSpec("apiUrl"),
			textSpec("apiKey"),
			textSpec("bankId"),
			enumSpec("recallBudget", ["low", "mid", "high"])
		];

		// ---------------------------------------------------------------------
		// Staged form over the namespace scope
		// ---------------------------------------------------------------------

		class CardController {
			constructor(scope) {
				this.scope = scope;
				this.specs = new Map(SPECS.map((spec) => [spec.field, spec]));
				this.staged = new Map();
				this.saving = false;
				this.failed = false;
				this.snapshot = this.projection();
				this.listeners = new Set();
				this.unsubscribe = scope.subscribe(() => this.publish());
			}
			getSnapshot = () => this.snapshot;
			subscribe = (listener) => {
				this.listeners.add(listener);
				return () => this.listeners.delete(listener);
			};
			publish() {
				const next = this.projection();
				if (shallowEqual(next, this.snapshot)) return;
				this.snapshot = next;
				for (const listener of this.listeners) listener();
			}
			snap() {
				try {
					return this.scope.getSnapshot() ?? {};
				} catch {
					return {};
				}
			}
			sectionValue(field) {
				return this.snap().value?.[field];
			}
			baseValue(field) {
				return this.snap().base?.[field];
			}
			stored(field) {
				const user = this.snap().user;
				return user !== undefined && user !== null && Object.hasOwn(user, field);
			}
			field(name) {
				const spec = this.specs.get(name);
				const staged = this.staged.get(name);
				if (staged === undefined) {
					return {
						text: spec.format(this.sectionValue(name)),
						overridden: this.stored(name),
						invalid: false
					};
				}
				const write = staged.clear ? { kind: "clear" } : spec.parse(staged.text);
				return {
					text: staged.text,
					overridden: write !== undefined && write.kind === "set",
					invalid: write === undefined
				};
			}
			shell() {
				const snap = this.snap();
				const plan = this.plan();
				return {
					available: snap.status === "ready",
					writable: snap.writable !== false,
					dirty: this.staged.size > 0,
					invalid: plan.some((item) => item.run === undefined),
					saving: this.saving,
					failed: this.failed
				};
			}
			plan() {
				const out = [];
				for (const [field, staged] of this.staged) {
					const spec = this.specs.get(field);
					const write = staged.clear ? { kind: "clear" } : spec.parse(staged.text);
					out.push({
						field,
						run:
							write === undefined
								? undefined
								: write.kind === "clear"
									? () => this.scope.unset(field)
									: () => this.scope.set(field, write.value)
					});
				}
				return out;
			}
			projection() {
				return {
					...this.shell(),
					diag: this.diag(),
					enabled: this.field("enabled"),
					apiUrl: this.field("apiUrl"),
					apiKey: this.field("apiKey"),
					bankId: this.field("bankId"),
					recallBudget: this.field("recallBudget")
				};
			}
			diag() {
				try {
					const snap = this.scope.getSnapshot() ?? {};
					return {
						status: String(snap.status ?? "?"),
						writable: snap.writable === true,
						revision: snap.revision,
						hasValue: snap.value !== undefined && snap.value !== null
					};
				} catch (error) {
					return {
						status: `error: ${error?.message ?? error}`,
						writable: false,
						revision: undefined,
						hasValue: false
					};
				}
			}
			actions() {
				return {
					edit: (field, text) => {
						this.staged.set(field, { text, clear: false });
						this.failed = false;
						this.publish();
					},
					resetField: (field) => {
						this.staged.set(field, {
							text: this.specs.get(field).format(this.baseValue(field)),
							clear: true
						});
						this.failed = false;
						this.publish();
					},
					discard: () => {
						if (this.staged.size === 0 && !this.failed) return;
						this.staged.clear();
						this.failed = false;
						this.publish();
					},
					save: () => {
						this.save();
					}
				};
			}
			async save() {
				const plan = this.plan();
				if (plan.length === 0 || this.saving) return;
				if (plan.some((item) => item.run === undefined)) return;
				this.saving = true;
				this.failed = false;
				this.publish();
				try {
					for (const item of plan) {
						const accepted = await item.run();
						// The Host answers a refused or skipped write with `false`; the
						// draft is kept so the user can correct it and save again.
						if (accepted === false) throw new Error("write refused");
					}
					this.staged.clear();
				} catch {
					this.failed = true;
				}
				this.saving = false;
				this.publish();
			}
			dispose() {
				try {
					this.unsubscribe?.();
				} catch {
					// A torn-down scope may already have dropped its listeners.
				}
				this.listeners.clear();
			}
		}

		function shallowEqual(left, right) {
			const lk = Object.keys(left);
			const rk = Object.keys(right);
			if (lk.length !== rk.length) return false;
			for (const key of lk) {
				if (!Object.is(left[key], right[key]) && !sameField(left[key], right[key])) {
					return false;
				}
			}
			return true;
		}
		function sameField(a, b) {
			if (a === b) return true;
			if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
				return false;
			}
			return a.text === b.text && a.overridden === b.overridden && a.invalid === b.invalid;
		}

		// ---------------------------------------------------------------------
		// Styles (own class names; Host alias variables keep the look native)
		// ---------------------------------------------------------------------

		const CSS =
			".dshim-section{max-width:760px;color:var(--dsw-alias-label-primary);flex-direction:column;gap:12px;display:flex}" +
			".dshim-heading{margin:0;font-size:18px;font-weight:600}" +
			".dshim-intro{color:var(--dsw-alias-label-tertiary);margin:0;font-size:13px}" +
			".dshim-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);border-radius:10px;color:var(--dsw-alias-label-primary)}" +
			".dshim-head{width:100%;text-align:left;cursor:pointer;background:0 0;border:0;font:inherit;color:inherit;display:flex;align-items:center;gap:8px;padding:12px 14px}" +
			".dshim-title{margin:0;font-size:13px;font-weight:600;line-height:1.4}" +
			".dshim-desc{margin:2px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:400;line-height:1.5}" +
			".dshim-dot{width:7px;height:7px;border-radius:999px;background:var(--dsw-alias-state-attention,#e6a23c);flex:none}" +
			".dshim-body{display:flex;flex-direction:column;padding:2px 14px 6px}" +
			".dshim-row{display:flex;flex-direction:column;gap:6px;padding:11px 0;border-top:1px solid var(--dsw-alias-border-l2)}" +
			".dshim-rowhead{display:flex;align-items:center;gap:8px}" +
			".dshim-label{min-width:0;flex:1;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.5}" +
			".dshim-badge{white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px}" +
			".dshim-reset{font:inherit;color:var(--dsw-alias-label-secondary);cursor:pointer;background:0 0;border:none;padding:0;font-size:12px;line-height:1.5}" +
			".dshim-reset:hover:not(:disabled){color:var(--dsw-alias-label-primary)}" +
			".dshim-reset:disabled{cursor:default}" +
			".dshim-input,.dshim-select{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);height:34px;font:inherit;color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 12px;font-size:13px;line-height:1.5;width:100%;box-sizing:border-box}" +
			".dshim-input:focus-visible,.dshim-select:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none}" +
			".dshim-input:disabled,.dshim-select:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}" +
			".dshim-inputInvalid{border-color:var(--dsw-alias-label-error)}" +
			".dshim-invalid,.dshim-hint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}" +
			".dshim-invalid{color:var(--dsw-alias-label-error)}" +
			".dshim-switch{appearance:none;width:36px;height:20px;border-radius:999px;background:var(--dsw-alias-border-l2);position:relative;cursor:pointer;transition:background .15s;flex:none;margin:0}" +
			".dshim-switch:checked{background:var(--dsw-alias-brand-primary)}" +
			".dshim-switch:disabled{cursor:default;opacity:.5}" +
			".dshim-switch:after{content:\"\";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:999px;background:var(--dsw-alias-bg-layer-1,#fff);transition:transform .15s}" +
			".dshim-switch:checked:after{transform:translateX(16px)}" +
			".dshim-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:10px 14px 12px;border-top:1px solid var(--dsw-alias-border-l2)}" +
			".dshim-failed{margin:0 auto 0 0;color:var(--dsw-alias-label-error);font-size:12px;line-height:1.5}" +
			".dshim-readonly{margin:0 auto 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}" +
			".dshim-btn{font:inherit;cursor:pointer;border-radius:8px;padding:5px 12px;font-size:13px;line-height:1.4;border:1px solid var(--dsw-alias-border-l2);background:0 0;color:var(--dsw-alias-label-primary)}" +
			".dshim-btn:disabled{cursor:default;opacity:.5}" +
			".dshim-save{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-layer-1,#fff)}";
		if (typeof document !== "undefined" && document.querySelector('style[data-plugin-css="dsh-hindsight-memory/card"]') === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-hindsight-memory";
			tag.dataset.pluginCss = "dsh-hindsight-memory/card";
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}
		const css = {
			section: "dshim-section",
			heading: "dshim-heading",
			intro: "dshim-intro",
			card: "dshim-card",
			head: "dshim-head",
			title: "dshim-title",
			desc: "dshim-desc",
			dot: "dshim-dot",
			body: "dshim-body",
			row: "dshim-row",
			rowhead: "dshim-rowhead",
			label: "dshim-label",
			badge: "dshim-badge",
			reset: "dshim-reset",
			input: "dshim-input",
			select: "dshim-select",
			inputInvalid: "dshim-inputInvalid",
			invalid: "dshim-invalid",
			hint: "dshim-hint",
			switch: "dshim-switch",
			footer: "dshim-footer",
			failed: "dshim-failed",
			readonly: "dshim-readonly",
			btn: "dshim-btn",
			save: "dshim-save"
		};

		// ---------------------------------------------------------------------
		// Controls
		// ---------------------------------------------------------------------

		function RowHead(props) {
			const { id, label, field, disabled, onReset } = props;
			return h("div", { className: css.rowhead },
				h("label", { className: css.label, htmlFor: id }, label),
				field.overridden ? h("span", { className: css.badge }, "已覆盖") : null,
				h("button", {
					type: "button",
					className: css.reset,
					disabled: disabled || (!field.overridden && !props.canReset),
					onClick: onReset
				}, "重置")
			);
		}

		function TextFieldRow(props) {
			const { id, label, hint, field, disabled, onEdit, onReset } = props;
			return h("div", { className: css.row },
				h(RowHead, { id, label, field, disabled, onReset, canReset: true }),
				h("input", {
					id,
					type: "text",
					className: field.invalid ? `${css.input} ${css.inputInvalid}` : css.input,
					value: field.text,
					placeholder: props.placeholder,
					disabled,
					onChange: (event) => onEdit(event.target.value)
				}),
				field.invalid
					? h("p", { className: css.invalid }, props.invalidLabel ?? "该输入不是此字段接受的值")
					: h("p", { className: css.hint }, hint)
			);
		}

		function ToggleRow(props) {
			const { id, label, hint, field, disabled, onEdit, onReset } = props;
			const checked = field.text === "true";
			return h("div", { className: css.row },
				h(RowHead, { id, label, field, disabled, onReset, canReset: true }),
				h("div", { className: css.rowhead },
					h("input", {
						id,
						type: "checkbox",
						role: "switch",
						className: css.switch,
						checked,
						disabled,
						onChange: (event) => onEdit(event.target.checked ? "true" : "false")
					}),
					h("span", { className: css.hint }, checked ? "已启用" : "已停用")
				),
				h("p", { className: css.hint }, hint)
			);
		}

		function SelectRow(props) {
			const { id, label, hint, field, disabled, options, onEdit, onReset } = props;
			return h("div", { className: css.row },
				h(RowHead, { id, label, field, disabled, onReset, canReset: true }),
				h("select", {
					id,
					className: css.select,
					value: field.text,
					disabled,
					onChange: (event) => onEdit(event.target.value)
				}, options.map((option) =>
					h("option", { key: option.value, value: option.value }, option.label)
				)),
				field.invalid
					? h("p", { className: css.invalid }, "该输入不是此字段接受的值")
					: h("p", { className: css.hint }, hint)
			);
		}

		// ---------------------------------------------------------------------
		// The card
		// ---------------------------------------------------------------------

		const BUDGET_OPTIONS = [
			{ value: "low", label: "low（最快，注入最省）" },
			{ value: "mid", label: "mid（平衡）" },
			{ value: "high", label: "high（最全面，最慢）" }
		];

		function HindsightCard(props) {
			const controller = props.hindsight;
			const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
			const disabled = !state.writable;
			const blocked = !state.dirty || state.saving || state.invalid;
			return h("div", { className: css.card },
				h("div", { className: css.body },
					h(ToggleRow, {
						id: "dshim-enabled",
						label: "启用",
						hint: "关闭后本会话立即停止记忆注入与留存（实时生效，无需重启）。",
						field: state.enabled,
						disabled,
						onEdit: (text) => props.edit("enabled", text),
						onReset: () => props.resetField("enabled")
					}),
					h(TextFieldRow, {
						id: "dshim-api-url",
						label: "API URL",
						hint: "Hindsight API 地址（不含末尾斜杠），例如 http://127.0.0.1:28888。",
						field: state.apiUrl,
						disabled,
						placeholder: "http://127.0.0.1:28888",
						onEdit: (text) => props.edit("apiUrl", text),
						onReset: () => props.resetField("apiUrl")
					}),
					h(TextFieldRow, {
						id: "dshim-api-key",
						label: "API KEY",
						hint: "Hindsight 的 Bearer Token；留空表示不携带认证（当前部署未开启认证时可留空）。",
						field: state.apiKey,
						disabled,
						placeholder: "留空表示不认证",
						onEdit: (text) => props.edit("apiKey", text),
						onReset: () => props.resetField("apiKey")
					}),
					h(TextFieldRow, {
						id: "dshim-bank-id",
						label: "BANK ID",
						hint: "记忆库名称。不同 bank 相互隔离；多个 agent 指向同一 bank 即可共享记忆。",
						field: state.bankId,
						disabled,
						placeholder: "dsh",
						onEdit: (text) => props.edit("bankId", text),
						onReset: () => props.resetField("bankId")
					}),
					h(SelectRow, {
						id: "dshim-recall-budget",
						label: "Recall Budget",
						hint: "记忆召回的彻底程度：每次注入前检索所花的检索力度。",
						field: state.recallBudget,
						disabled,
						options: BUDGET_OPTIONS,
						onEdit: (value) => props.edit("recallBudget", value),
						onReset: () => props.resetField("recallBudget")
					})
				),
				h("div", { className: css.footer },
					state.failed
						? h("p", { className: css.failed, role: "status" }, "保存失败：部分修改未被接受，草稿已保留，可修正后重试。")
						: disabled
							? h("p", { className: css.readonly, role: "status" }, "当前文档为只读，无法修改。")
							: null,
					h("button", {
						type: "button",
						className: css.btn,
						disabled: !state.dirty || state.saving,
						onClick: props.discard
					}, "放弃"),
					h("button", {
						type: "button",
						className: `${css.btn} ${css.save}`,
						disabled: blocked,
						onClick: props.save
					}, state.saving ? "保存中…" : "保存")
				)
			);
		}

		/**
		 * The Settings page body. A `settings.section` entry owns its own heading
		 * (the shell contributes only the nav row), and it renders whether or not
		 * the Host currently serves this namespace — an unavailable namespace shows
		 * an explicit notice instead of a page that silently never appears.
		 */
		function HindsightSection(props) {
			const controller = props.hindsight;
			const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
			if (!state.available) {
				const status = state.diag?.status ?? "?";
				return h("div", { className: css.section },
					h("h2", { className: css.heading }, "Hindsight 记忆插件"),
					h("p", { className: css.readonly, role: "status" },
						status === "loading"
							? "设置文档加载中…"
							: `命名空间 ${NS} 当前不可用（status=${status}）。宿主未提供该入口的配置，或插件未能激活。`)
				);
			}
			return h("div", { className: css.section },
				h("h2", { className: css.heading }, "Hindsight 记忆插件"),
				h("p", { className: css.intro },
					"把 Hindsight 作为 DSH 的长期记忆：每次模型调用前自动注入相关记忆，每轮对话结束自动留存。修改保存后实时生效，无需重启。"),
				h(HindsightCard, {
					hindsight: controller,
					edit: props.edit,
					resetField: props.resetField,
					discard: props.discard,
					save: props.save
				})
			);
		}

		// ---------------------------------------------------------------------
		// Plugin entry
		// ---------------------------------------------------------------------

		/** This bundle's package name, and the settings namespace its Host half owns. */
		const ROW_ID = NS;

		function apply(ctx) {
			let scope;
			try {
				scope = ctx.configForms.get(ROW_ID);
			} catch {
				return;
			}
			const controller = new CardController(scope);
			ctx.effect(
				() => () => controller.dispose(),
				"hindsight-memory: form subscription"
			);
			// A third-party plugin's own configuration page is a
			// top-level `settings.section` entry (same shape the shipped sections and
			// sibling third-party plugins use). It is registered unconditionally: a
			// page that renders "namespace unavailable" is diagnostic, while a
			// registration gated on the Host serving the namespace fails silently.
			ctx.effect(
				() =>
					ctx.slots.inject("settings.section", () =>
						ctx.slots.register(
							{
								name: "settings.section",
								id: ROW_ID,
								order: 20,
								label: () => "Hindsight 记忆插件",
								inject: () => ({
									hindsight: controller,
									...controller.actions()
								})
							},
							HindsightSection
						)
					),
				"hindsight-memory: settings page"
			);
		}

		exports.apply = apply;
		exports.inject = ["slots", "configForms"];
		return module.exports;
	}
});
