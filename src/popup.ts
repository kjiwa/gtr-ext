import { uiExt } from "./browser";
import { isReady, loadConfig, saveConfig, validateConfig, type Config } from "./config";
import { clearableIds, readSeals, readTransfers, summarizeExports, type Seals, type Transfer } from "./transfers";
import type { Message } from "./messages";
import { containerDestination } from "./sas";
import { byId, el } from "./ui/dom";
import { firstProblem, switchLocked } from "./ui/setup";
import { announcement, listedCount, sealEnabled, sortTransfers, toExportView, toTransferView, type ExportView, type Rendered, type TransferView } from "./ui/transfers-view";

const api = uiExt;
const switchButton = byId<HTMLButtonElement>("enabled");
const switchState = byId("switch-state");
const switchError = byId("switch-error");
const banner = byId("setup-banner");
const problemText = byId("setup-problem");
const heading = byId("title");
const exportList = byId("exports");
const list = byId("transfers");
const empty = byId("empty");
const clearButton = byId<HTMLButtonElement>("clear-finished");
const status = byId("status");
const loadError = byId("load-error");
const retryButton = byId("retry");

// Typed file counts, kept here because every storage change rebuilds the cards.
const listed = new Map<string, string>();
let lastRendered: Rendered | undefined;

function renderSwitch(config: Config, ready: boolean): void {
  switchButton.setAttribute("aria-checked", String(config.enabled));
  switchButton.disabled = switchLocked(config.enabled, ready);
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

function renderCountField(view: ExportView, describedBy: string, seal: HTMLButtonElement): HTMLElement {
  const input = el("input", undefined);
  input.id = `listed-${view.key}`;
  input.type = "text";
  input.inputMode = "numeric";
  input.autocomplete = "off";
  input.value = listed.get(view.key) ?? "";
  input.dataset["action"] = "listed";
  input.dataset["target"] = view.key;
  input.setAttribute("aria-describedby", describedBy);
  input.addEventListener("input", () => {
    listed.set(view.key, input.value);
    seal.disabled = !sealEnabled(view, input.value);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      seal.click();
    }
  });
  const label = el("label", undefined, "Files listed by Google Takeout");
  label.htmlFor = input.id;
  return el("div", "field", label, input);
}

function renderExport(view: ExportView): HTMLElement {
  const title = el("h2", "transfer-name", view.title);
  title.tabIndex = -1;
  title.id = `title-${view.key}`;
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
  seal.disabled = !sealEnabled(view, listed.get(view.key) ?? "");
  // A blocked card asks for no count, but keeps one already being typed through a passing blocker.
  if (view.countField && (view.sealable || listed.has(view.key))) {
    item.append(renderCountField(view, title.id, seal));
  }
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
    if (view.blockNote !== undefined) {
      item.append(el("p", "muted", view.blockNote));
    }
    item.append(actionButton("dismiss", view.id, "Dismiss", `Dismiss ${view.name}`));
  }
  return item;
}

interface Focus {
  action: string | undefined;
  target: string;
  selection: [number, number] | undefined;
}

function currentFocus(): Focus | undefined {
  const active = document.activeElement as HTMLElement | null;
  const target = active?.dataset["target"] ?? active?.closest<HTMLElement>("[data-export]")?.dataset["export"];
  if (target === undefined) {
    return undefined;
  }
  const selection: [number, number] | undefined = active instanceof HTMLInputElement ? [active.selectionStart ?? 0, active.selectionEnd ?? 0] : undefined;
  return { action: active?.dataset["action"], target, selection };
}

// When the focused control is gone or disabled, focus goes to its export's heading, else the page heading.
function restoreFocus({ action, target, selection }: Focus): void {
  const control = action === undefined ? null : document.querySelector<HTMLButtonElement | HTMLInputElement>(`[data-action="${action}"][data-target="${CSS.escape(target)}"]`);
  if (control && !control.disabled) {
    control.focus();
    if (selection && control instanceof HTMLInputElement) {
      control.setSelectionRange(...selection);
    }
    return;
  }
  (document.querySelector<HTMLElement>(`[data-export="${CSS.escape(target)}"] h2`) ?? heading).focus();
}

// A count typed for a sealed or removed export must not confirm a later seal.
function forgetCounts(exports: readonly ExportView[]): void {
  const unsealed = new Set(exports.filter((view) => view.state !== "sealed").map((view) => view.key));
  for (const key of listed.keys()) {
    if (!unsealed.has(key)) {
      listed.delete(key);
    }
  }
}

function announce(rendered: Rendered): void {
  const message = announcement(lastRendered, rendered);
  if (message !== undefined) {
    status.textContent = message;
  }
  lastRendered = rendered;
}

function renderTransfers(transfers: readonly Transfer[], seals: Seals, destination: string | undefined): void {
  const focused = currentFocus();
  const now = Date.now();
  const exports = summarizeExports(transfers, seals, destination).map(toExportView);
  const views = sortTransfers(transfers).map((transfer) => toTransferView(transfer, now, exports.length > 0));
  forgetCounts(exports);
  exportList.replaceChildren(...exports.map(renderExport));
  exportList.hidden = exports.length === 0;
  list.replaceChildren(...views.map(renderTransfer));
  empty.hidden = transfers.length > 0;
  clearButton.disabled = clearableIds(transfers, seals).length === 0;
  if (focused) {
    restoreFocus(focused);
  }
  announce({ transfers: views, exports });
}

function readAll() {
  return Promise.all([loadConfig(api), readTransfers(api.storage.local), readSeals(api.storage.local)]);
}

function showLoadError(failed: boolean): void {
  if (!failed && document.activeElement === retryButton) {
    heading.focus();
  }
  loadError.hidden = !failed;
}

// An unreadable store leaves the last rendering in place, with the switch locked.
async function refresh(): Promise<void> {
  let stored: Awaited<ReturnType<typeof readAll>>;
  try {
    stored = await readAll();
  } catch {
    switchButton.disabled = true;
    showLoadError(true);
    return;
  }
  const [config, table, seals] = stored;
  showLoadError(false);
  renderSwitch(config, isReady(config));
  renderBanner(config);
  renderTransfers(Object.values(table), seals, containerDestination(config.sasUrl));
}

function openSettings(): void {
  void api.runtime.openOptionsPage();
}

function toMessage(action: string, target: string): Message | undefined {
  switch (action) {
    case "cancel":
    case "dismiss":
      return { type: action, id: target };
    case "removeExport":
      return { type: action, key: target };
    case "seal": {
      const count = listedCount(listed.get(target) ?? "");
      return count === undefined ? undefined : { type: action, key: target, listed: count };
    }
    default:
      return undefined;
  }
}

function send(message: Message): void {
  void api.runtime.sendMessage(message);
}

function onListClick(event: Event): void {
  const { action, target } = (event.target as HTMLElement).dataset;
  const message = action === undefined || target === undefined ? undefined : toMessage(action, target);
  if (message) {
    send(message);
  }
}

// Empty, the alert stays rendered so that filling it is announced.
function showSwitchError(message: string): void {
  switchError.className = message === "" ? "visually-hidden" : "error-text";
  switchError.textContent = message;
}

async function onSwitchClick(): Promise<void> {
  showSwitchError("");
  try {
    await saveConfig({ enabled: switchButton.getAttribute("aria-checked") !== "true" }, api);
  } catch {
    showSwitchError("Could not save the switch setting, so it has not changed. Try again.");
  }
}

function main(): void {
  switchButton.addEventListener("click", () => void onSwitchClick());
  exportList.addEventListener("click", onListClick);
  list.addEventListener("click", onListClick);
  retryButton.addEventListener("click", () => void refresh());
  clearButton.addEventListener("click", () => send({ type: "clearFinished" }));
  byId("open-settings").addEventListener("click", openSettings);
  byId("settings").addEventListener("click", openSettings);
  api.storage.onChanged.addListener((_changes, area) => {
    if (area === "local") {
      void refresh();
    }
  });
  // Only a message starts a stopped worker, which then marks the copies it lost as interrupted.
  send({ type: "wake" });
  void refresh();
}

main();
