import { uiExt } from "./browser";
import { isReady, loadConfig, saveConfig, validateConfig, type Config } from "./config";
import { clearableIds, SEALS_KEY, summarizeExports, TRANSFERS_KEY, type Seals, type Transfer } from "./transfers";
import { byId, el } from "./ui/dom";
import { firstProblem } from "./ui/setup";
import { sortTransfers, toExportView, toTransferView, type ExportView, type TransferView } from "./ui/transfers-view";

const api = uiExt;
const switchButton = byId<HTMLButtonElement>("enabled");
const switchState = byId("switch-state");
const banner = byId("setup-banner");
const problemText = byId("setup-problem");
const heading = byId("title");
const exportList = byId("exports");
const list = byId("transfers");
const empty = byId("empty");
const clearButton = byId<HTMLButtonElement>("clear-finished");
const status = byId("status");

let lastPhases = new Map<string, string>();
let lastSeals = new Map<string, string>();
let announced = false;

function renderSwitch(config: Config, ready: boolean): void {
  switchButton.setAttribute("aria-checked", String(config.enabled));
  switchButton.disabled = !ready;
  switchState.textContent = config.enabled ? "On" : "Off";
}

function renderBanner(config: Config): void {
  const problem = firstProblem(validateConfig(config, Date.now()));
  banner.hidden = problem === undefined;
  problemText.textContent = problem ?? "";
}

function actionButton(action: string, target: string, text: string, label: string, className = "button"): HTMLButtonElement {
  const button = el("button", className, text);
  button.type = "button";
  button.dataset["action"] = action;
  button.dataset["target"] = target;
  button.setAttribute("aria-label", label);
  return button;
}

function renderExport(view: ExportView): HTMLElement {
  const title = el("h2", "transfer-name", view.title);
  title.tabIndex = -1;
  const head = el("div", "transfer-head", title, el("span", "phase", view.stateLabel));
  const meta = el("div", "transfer-meta", el("span", undefined, view.countText), el("span", undefined, view.sizeText));
  const item = el("li", `transfer export ${view.state}`, head, meta);
  item.dataset["export"] = view.key;
  if (view.noteText !== undefined) {
    item.append(el("p", "muted", view.noteText));
  }
  if (view.errorText !== undefined) {
    item.append(el("p", "error-text", view.errorText));
  }
  const seal = actionButton("seal", view.key, view.sealLabel, `${view.sealLabel} ${view.title}`, "button primary");
  seal.disabled = view.sealDisabled;
  const actions = el("div", "export-actions", seal);
  if (view.removable) {
    actions.append(actionButton("removeExport", view.key, "Remove from list", `Remove from list: ${view.title}`, "link-button"));
  }
  item.append(actions);
  return item;
}

function renderTransfer(view: TransferView): HTMLElement {
  const head = el("div", "transfer-head", el("span", "transfer-name", view.name), el("span", "phase", view.phaseLabel));
  const item = el("li", `transfer ${view.phase}`, head);
  if (view.fraction !== undefined && view.percent !== undefined) {
    const fill = el("span", "progress-fill");
    fill.style.width = `${view.percent}%`;
    const bar = el("div", "progress", fill);
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", `Progress of ${view.name}`);
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    bar.setAttribute("aria-valuenow", String(view.percent));
    item.append(bar);
  }
  const meta = [view.sizeText, view.speedText].filter((part): part is string => part !== undefined);
  if (meta.length > 0) {
    item.append(el("div", "transfer-meta", ...meta.map((part) => el("span", undefined, part))));
  }
  if (view.errorText !== undefined) {
    item.append(el("p", "error-text", view.errorText));
  }
  if (view.cancellable) {
    item.append(actionButton("cancel", view.id, "Cancel", `Cancel ${view.name}`));
  }
  if (view.dismissable) {
    item.append(el("p", "muted", "Blocks sealing. Download this file again, then dismiss it."), actionButton("dismiss", view.id, "Dismiss", `Dismiss ${view.name}`));
  }
  return item;
}

function announceChanges(transfers: readonly Transfer[]): void {
  const phases = new Map(transfers.map((transfer) => [transfer.id, transfer.phase]));
  const changed = transfers.find((transfer) => lastPhases.get(transfer.id) !== transfer.phase);
  if (announced && changed) {
    status.textContent = `${changed.name}: ${toTransferView(changed, Date.now()).phaseLabel}`;
  }
  lastPhases = phases;
  announced = true;
}

function announceSeals(exports: readonly ExportView[]): void {
  const states = new Map(exports.map((view) => [view.key, view.errorText ?? view.stateLabel]));
  const changed = exports.find((view) => lastSeals.has(view.key) && lastSeals.get(view.key) !== states.get(view.key));
  if (changed) {
    status.textContent = `${changed.title}: ${states.get(changed.key)}`;
  }
  lastSeals = states;
}

interface Focus {
  action: string | undefined;
  target: string;
}

function currentFocus(): Focus | undefined {
  const active = document.activeElement as HTMLElement | null;
  const target = active?.dataset["target"] ?? active?.closest<HTMLElement>("[data-export]")?.dataset["export"];
  return target === undefined ? undefined : { action: active?.dataset["action"], target };
}

// When the focused button is gone or disabled, focus goes to its export's heading, else the page heading.
function restoreFocus({ action, target }: Focus): void {
  const button = action === undefined ? null : document.querySelector<HTMLButtonElement>(`[data-action="${action}"][data-target="${CSS.escape(target)}"]`);
  if (button && !button.disabled) {
    button.focus();
    return;
  }
  (document.querySelector<HTMLElement>(`[data-export="${CSS.escape(target)}"] h2`) ?? heading).focus();
}

function renderTransfers(transfers: readonly Transfer[], seals: Seals): void {
  const focused = currentFocus();
  const now = Date.now();
  const exports = summarizeExports(transfers, seals).map(toExportView);
  exportList.replaceChildren(...exports.map(renderExport));
  exportList.hidden = exports.length === 0;
  list.replaceChildren(...sortTransfers(transfers).map((transfer) => renderTransfer(toTransferView(transfer, now))));
  empty.hidden = transfers.length > 0;
  clearButton.disabled = clearableIds(transfers, seals).length === 0;
  if (focused) {
    restoreFocus(focused);
  }
  announceChanges(transfers);
  announceSeals(exports);
}

async function readStored(): Promise<{ transfers: Transfer[]; seals: Seals }> {
  const stored = await api.storage.local.get([TRANSFERS_KEY, SEALS_KEY]);
  return { transfers: Object.values((stored[TRANSFERS_KEY] as Record<string, Transfer> | undefined) ?? {}), seals: (stored[SEALS_KEY] as Seals | undefined) ?? {} };
}

async function refresh(): Promise<void> {
  const [config, { transfers, seals }] = await Promise.all([loadConfig(api), readStored()]);
  renderSwitch(config, isReady(config));
  renderBanner(config);
  renderTransfers(transfers, seals);
}

function openSettings(): void {
  void api.runtime.openOptionsPage();
}

function onListClick(event: Event): void {
  const { action, target } = (event.target as HTMLElement).dataset;
  if (action !== undefined && target !== undefined) {
    const field = action === "seal" || action === "removeExport" ? "key" : "id";
    void api.runtime.sendMessage({ type: action, [field]: target });
  }
}

async function onSwitchClick(): Promise<void> {
  await saveConfig({ enabled: switchButton.getAttribute("aria-checked") !== "true" }, api);
}

function main(): void {
  switchButton.addEventListener("click", () => void onSwitchClick());
  exportList.addEventListener("click", onListClick);
  list.addEventListener("click", onListClick);
  clearButton.addEventListener("click", () => void api.runtime.sendMessage({ type: "clearFinished" }));
  byId("open-settings").addEventListener("click", openSettings);
  byId("settings").addEventListener("click", openSettings);
  api.storage.onChanged.addListener((_changes, area) => {
    if (area === "local") {
      void refresh();
    }
  });
  void refresh();
}

main();
