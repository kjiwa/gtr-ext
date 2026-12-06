import { uiExt } from "./browser";
import { parseAccessTier } from "./access-tier";
import { generateSecret, loadConfig, saveConfig, validateConfig, type Config, type ConfigProblems } from "./config";
import { normalizeProxyBase } from "./protocol/urls";
import { byId, el } from "./ui/dom";
import { proxyOriginPattern, testConnection } from "./ui/connection";
import { sasExpiryNotice, type NoticeLevel } from "./ui/sas-notice";

const api = uiExt;
const LEVEL_LABELS: Record<NoticeLevel, string> = { ok: "OK.", warn: "Warning.", danger: "Problem." };

const form = byId<HTMLFormElement>("form");
const loadError = byId("load-error");
const proxyInput = byId<HTMLInputElement>("proxy");
const secretInput = byId<HTMLInputElement>("secret");
const sasInput = byId<HTMLInputElement>("sas");
const tierSelect = byId<HTMLSelectElement>("tier");
const grantButton = byId<HTMLButtonElement>("grant");
const permissionStatus = byId("permission-status");
const saveStatus = byId("save-status");

function formValues(): Config {
  return { enabled: false, proxyBase: proxyInput.value.trim(), secret: secretInput.value.trim(), sasUrl: sasInput.value.trim(), accessTier: parseAccessTier(tierSelect.value) };
}

// An empty notice stays rendered so its live region is announced when it fills.
function showNotice(element: HTMLElement, level: NoticeLevel | undefined, text: string): void {
  const label = level === undefined ? "" : `${LEVEL_LABELS[level]} `;
  element.className = level === undefined ? "visually-hidden" : `notice ${level}`;
  if (element.textContent !== label + text) {
    element.replaceChildren(el("span", "label", label), text);
  }
}

function showFieldProblem(input: HTMLInputElement, errorId: string, problem: string | undefined): void {
  byId(errorId).textContent = problem ?? "";
  input.setAttribute("aria-invalid", String(problem !== undefined));
}

function showProblems(problems: ConfigProblems, onlyFilled: boolean): void {
  const visible = (value: string, problem: string | undefined): string | undefined => (onlyFilled && value === "" ? undefined : problem);
  const values = formValues();
  showFieldProblem(proxyInput, "proxy-error", visible(values.proxyBase, problems.proxyBase));
  showFieldProblem(secretInput, "secret-error", visible(values.secret, problems.secret));
  showFieldProblem(sasInput, "sas-error", visible(values.sasUrl, problems.sasUrl));
}

function renderSasNotice(): void {
  const notice = sasExpiryNotice(sasInput.value, Date.now());
  showNotice(byId("sas-notice"), notice?.level, notice?.text ?? "");
}

function validProxyBase(): string | undefined {
  try {
    return normalizeProxyBase(proxyInput.value);
  } catch {
    return undefined;
  }
}

async function renderPermission(): Promise<void> {
  const proxyBase = validProxyBase();
  if (proxyBase === undefined) {
    permissionStatus.textContent = "";
    grantButton.hidden = true;
    return;
  }
  const pattern = proxyOriginPattern(proxyBase);
  let granted: boolean;
  try {
    granted = await api.permissions.contains({ origins: [pattern] });
  } catch {
    permissionStatus.textContent = "Could not check access to the proxy. Reload this page to try again.";
    return;
  }
  permissionStatus.textContent = granted ? "Access to the proxy is granted." : "Access to the proxy is not granted.";
  grantButton.hidden = granted;
}

function onInput(): void {
  showProblems(validateConfig(formValues(), Date.now()), true);
  renderSasNotice();
  saveStatus.textContent = "";
}

function onGrant(): void {
  const proxyBase = validProxyBase();
  if (proxyBase === undefined) {
    return;
  }
  void api.permissions.request({ origins: [proxyOriginPattern(proxyBase)] }).then(renderPermission, () => {
    permissionStatus.textContent = "Could not request access to the proxy. Try again.";
  });
}

async function onSave(event: Event): Promise<void> {
  event.preventDefault();
  const values = formValues();
  const problems = validateConfig(values, Date.now());
  showProblems(problems, false);
  if (Object.keys(problems).length > 0) {
    saveStatus.textContent = "Not saved. Fix the fields marked above.";
    return;
  }
  const request = api.permissions.request({ origins: [proxyOriginPattern(values.proxyBase)] }).catch(() => false);
  try {
    await saveConfig({ proxyBase: normalizeProxyBase(values.proxyBase), secret: values.secret, sasUrl: values.sasUrl, accessTier: values.accessTier }, api);
  } catch {
    saveStatus.textContent = "Not saved. The browser could not store the settings. Try again.";
    return;
  }
  saveStatus.textContent = (await request) ? "Saved." : "Saved, but access to the proxy was not granted.";
  await renderPermission();
}

function toggleReveal(button: HTMLElement, input: HTMLInputElement, name: string): void {
  const reveal = input.type === "password";
  input.type = reveal ? "text" : "password";
  button.textContent = reveal ? "Hide" : "Show";
  button.setAttribute("aria-label", `${button.textContent} ${name}`);
  button.setAttribute("aria-pressed", String(reveal));
}

function generate(): void {
  secretInput.value = generateSecret();
  onInput();
  byId("copy-status").textContent = "Generated. Save to keep it, then set it on the Worker.";
}

async function copySecret(): Promise<void> {
  const status = byId("copy-status");
  const secret = secretInput.value.trim();
  if (secret === "") {
    status.textContent = "There is no secret to copy.";
    return;
  }
  try {
    await navigator.clipboard.writeText(secret);
    status.textContent = "Copied.";
  } catch {
    status.textContent = "Copy failed. Show the secret and copy it by hand.";
  }
}

async function runTest(): Promise<void> {
  const result = byId("test-result");
  const button = byId<HTMLButtonElement>("test");
  const values = formValues();
  const problems = validateConfig(values, Date.now());
  if (problems.proxyBase !== undefined || problems.secret !== undefined) {
    showProblems(problems, false);
    showNotice(result, "danger", problems.proxyBase ?? problems.secret ?? "");
    return;
  }
  button.disabled = true;
  result.className = "notice";
  result.textContent = "Testing...";
  const outcome = await testConnection(values.proxyBase, values.secret);
  showNotice(result, outcome.level, outcome.text);
  button.disabled = false;
}

async function load(): Promise<void> {
  let config: Config;
  try {
    config = await loadConfig(api);
  } catch {
    loadError.hidden = false;
    form.hidden = true;
    return;
  }
  loadError.hidden = true;
  form.hidden = false;
  proxyInput.value = config.proxyBase;
  secretInput.value = config.secret;
  sasInput.value = config.sasUrl;
  tierSelect.value = config.accessTier;
  showProblems(validateConfig(formValues(), Date.now()), true);
  renderSasNotice();
  await renderPermission();
}

async function onRetry(): Promise<void> {
  await load();
  if (loadError.hidden) {
    byId("title").focus();
  }
}

function listenToForm(): void {
  form.addEventListener("submit", (event) => void onSave(event));
  for (const input of [proxyInput, secretInput, sasInput, tierSelect]) {
    input.addEventListener("input", onInput);
  }
  proxyInput.addEventListener("input", () => void renderPermission());
  grantButton.addEventListener("click", onGrant);
}

function listenToButtons(): void {
  byId("toggle-secret").addEventListener("click", (event) => toggleReveal(event.currentTarget as HTMLElement, secretInput, "secret"));
  byId("toggle-sas").addEventListener("click", (event) => toggleReveal(event.currentTarget as HTMLElement, sasInput, "SAS URL"));
  byId("generate").addEventListener("click", generate);
  byId("copy").addEventListener("click", () => void copySecret());
  byId("test").addEventListener("click", () => void runTest());
  byId("retry").addEventListener("click", () => void onRetry());
}

function main(): void {
  listenToForm();
  listenToButtons();
  void load();
}

main();
