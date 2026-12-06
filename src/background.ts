import { ext, type DownloadItemInfo, type ExtApi } from "./browser";
import { formatBytes } from "./ui/format";
import { loadConfig, validateConfig, type Config } from "./config";
import { resolveFilename } from "./filename";
import { isTakeoutUrl } from "./protocol/takeout";
import { containerDestination } from "./sas";
import { putManifest, transload, TransloadError, type TransloadConfig, type TransloadResult } from "./transload";
import type { Message } from "./messages";
import { RESTART_STEP, TransferStore, type SealRefusal, type SealSnapshot, type TransferPatch } from "./transfers";
import { firstProblem } from "./ui/setup";
import { exportTitle, files, refusalText } from "./ui/transfers-view";

export interface BackgroundDeps {
  ext: ExtApi;
  transload: typeof transload;
  putManifest: typeof putManifest;
  now: () => number;
  setInterval: (callback: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  randomId: () => string;
}

const KEEPALIVE_MS = 20_000;
const SETUP_NOTICE_INTERVAL_MS = 60_000;
const SETUP_NOTICE_ID = "gtr-setup";
const ICON_PATH = "logo192.png";

interface TransferState {
  name: string;
  copying: boolean;
}

function summarize(result: TransloadResult): string {
  const seconds = Math.max(result.durationMs / 1000, 0.001);
  return `${formatBytes(result.bytes)} in ${Math.round(seconds)} s (${formatBytes(result.bytes / seconds)}/s)`;
}

function toTransloadError(error: unknown): TransloadError {
  return error instanceof TransloadError ? error : new TransloadError("protocol_error", `The transfer failed unexpectedly. ${RESTART_STEP}`);
}

function isMessage(message: unknown): message is Message {
  const candidate = message as { type?: unknown; id?: unknown; key?: unknown; listed?: unknown } | null;
  switch (candidate?.type) {
    case "cancel":
    case "dismiss":
      return typeof candidate.id === "string";
    case "seal":
      return typeof candidate.key === "string" && typeof candidate.listed === "number";
    case "removeExport":
      return typeof candidate.key === "string";
    default:
      return candidate?.type === "clearFinished" || candidate?.type === "wake";
  }
}

function transloadConfig(config: Config): TransloadConfig {
  return { proxyBase: config.proxyBase, secret: config.secret, containerSasUrl: config.sasUrl, accessTier: config.accessTier };
}

export function createBackground(deps: BackgroundDeps) {
  const { ext: api } = deps;
  const store = new TransferStore(api.storage.local, deps.now);
  const controllers = new Map<string, AbortController>();
  let keepalive: unknown;
  let sealing = 0;
  let lastSetupNotice = -Infinity;

  // A restarted worker has lost its in-flight copies, so earlier entries are stale before any event is handled.
  const ready = store.markInterrupted().catch(() => undefined);

  function startKeepalive(): void {
    keepalive ??= deps.setInterval(() => void api.runtime.getPlatformInfo().catch(() => undefined), KEEPALIVE_MS);
  }

  function stopKeepaliveIfIdle(): void {
    if (controllers.size === 0 && sealing === 0 && keepalive !== undefined) {
      deps.clearInterval(keepalive);
      keepalive = undefined;
    }
  }

  async function notify(id: string, title: string, message: string): Promise<void> {
    await api.notifications.create(id, { type: "basic", iconUrl: api.runtime.getURL(ICON_PATH), title, message }).catch(() => undefined);
  }

  async function notifyIncompleteSetup(problem: string): Promise<void> {
    const at = deps.now();
    if (at - lastSetupNotice < SETUP_NOTICE_INTERVAL_MS) {
      return;
    }
    lastSetupNotice = at;
    await notify(SETUP_NOTICE_ID, "Takeout transfer not started", `${problem} Open the extension settings to finish setup.`);
  }

  async function discardDownload(id: number): Promise<void> {
    await api.downloads.cancel(id).catch(() => undefined);
    await api.downloads.erase({ id }).catch(() => undefined);
  }

  // NID is large and not needed by Takeout; dropping it keeps the ticket within Azure's 2 KiB copy-source limit.
  async function cookieHeader(url: string): Promise<string> {
    const cookies = await api.cookies.getAll({ url });
    return cookies
      .filter((cookie) => cookie.name !== "NID")
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
  }

  function progressPatch(state: TransferState, bytesDone: number, bytesTotal: number): TransferPatch {
    if (!state.copying) {
      state.copying = true;
      return { phase: "copying", name: state.name, bytesDone, bytesTotal };
    }
    return bytesDone === bytesTotal ? { phase: "committing", bytesDone, bytesTotal } : { bytesDone, bytesTotal };
  }

  async function runTransfer(id: string, item: DownloadItemInfo, url: string, config: Config, state: TransferState, signal: AbortSignal): Promise<TransloadResult> {
    const cookie = await cookieHeader(url);
    const blobName = (contentDisposition: string | null): string => {
      state.name = resolveFilename({ contentDisposition, itemFilename: item.filename, url, now: deps.now() });
      return state.name;
    };
    const onProgress = (bytesDone: number, bytesTotal: number): void => {
      void store.update(id, progressPatch(state, bytesDone, bytesTotal)).catch(() => undefined);
    };
    return deps.transload(transloadConfig(config), { takeoutUrl: url, cookie, blobName }, { signal, onProgress });
  }

  async function finishFailed(id: string, name: string, error: unknown): Promise<void> {
    const failure = toTransloadError(error);
    const details = { name, error: { code: failure.code, message: failure.message } };
    if (failure.code === "aborted") {
      await store.finish(id, "cancelled", details);
      await notify(`gtr-${id}`, "Takeout transfer cancelled", name);
      return;
    }
    await store.finish(id, "failed", details);
    await notify(`gtr-${id}`, "Takeout transfer failed", `${name}: ${failure.message}`);
  }

  async function handleTakeoutDownload(item: DownloadItemInfo, url: string, config: Config): Promise<void> {
    await discardDownload(item.id);
    const id = deps.randomId();
    const state: TransferState = { name: resolveFilename({ contentDisposition: null, itemFilename: item.filename, url, now: deps.now() }), copying: false };
    const controller = new AbortController();
    controllers.set(id, controller);
    startKeepalive();
    try {
      await store.create(id, state.name, containerDestination(config.sasUrl));
      await notify(`gtr-${id}`, "Takeout transfer started", `Copying ${state.name} to Azure.`);
      const result = await runTransfer(id, item, url, config, state, controller.signal);
      await store.finish(id, "done", { name: state.name, bytesDone: result.bytes, bytesTotal: result.bytes });
      await notify(`gtr-${id}`, "Takeout transfer complete", `${state.name}: ${summarize(result)}`);
    } catch (error) {
      await finishFailed(id, state.name, error);
    } finally {
      controllers.delete(id);
      stopKeepaliveIfIdle();
    }
  }

  async function notifySeal(key: string, title: string, detail: string): Promise<void> {
    await notify(`gtr-seal-${key}`, title, `${exportTitle(key)}: ${detail}`);
  }

  // The notification is the only report left when storage refuses the record.
  async function failSeal(key: string, reason: string): Promise<void> {
    await store.failSeal(key, reason).catch(() => undefined);
    await notifySeal(key, "Export not sealed", reason);
  }

  // The popup derives blockers itself; only a count it cannot see is recorded.
  async function refuseSeal(key: string, refusal: SealRefusal): Promise<void> {
    if (refusal.kind === "count") {
      await failSeal(key, refusalText(refusal));
    } else {
      await notifySeal(key, "Export not sealed", refusalText(refusal));
    }
  }

  async function uploadManifest(key: string, config: Config, snapshot: SealSnapshot): Promise<void> {
    const problem = firstProblem(validateConfig(config, deps.now()));
    if (problem !== undefined) {
      await failSeal(key, `${problem} Check the extension settings, then seal again.`);
      return;
    }
    await deps.putManifest(transloadConfig(config), key, snapshot.files);
    await store.finishSeal(key, snapshot);
    await notifySeal(key, "Export sealed", `${files(snapshot.files.length)}.`);
  }

  async function startSeal(key: string, listed: number): Promise<void> {
    const config = await loadConfig(api);
    const start = await store.beginSeal(key, listed, containerDestination(config.sasUrl));
    if (!start) {
      return;
    }
    if ("refusal" in start) {
      await refuseSeal(key, start.refusal);
    } else {
      await uploadManifest(key, config, start.snapshot);
    }
  }

  async function sealExport(key: string, listed: number): Promise<void> {
    sealing += 1;
    startKeepalive();
    try {
      await ready;
      await startSeal(key, listed);
    } catch (error) {
      await failSeal(key, error instanceof TransloadError ? error.message : "Sealing failed unexpectedly. Open the popup and try again.");
    } finally {
      sealing -= 1;
      stopKeepaliveIfIdle();
    }
  }

  // With no seal running, a pending record is one whose outcome could not be written.
  async function recoverSeals(): Promise<void> {
    await ready;
    if (sealing === 0) {
      await store.failPendingSeals();
    }
  }

  async function removeExport(key: string): Promise<void> {
    const config = await loadConfig(api);
    await store.removeExport(key, containerDestination(config.sasUrl));
  }

  async function onCreated(item: DownloadItemInfo): Promise<void> {
    await ready;
    const config = await loadConfig(api);
    const url = item.finalUrl || item.url;
    if (!config.enabled || !isTakeoutUrl(url)) {
      return;
    }
    const problem = firstProblem(validateConfig(config, deps.now()));
    if (problem !== undefined) {
      await notifyIncompleteSetup(problem);
      return;
    }
    await handleTakeoutDownload(item, url, config);
  }

  function onMessage(message: unknown): void {
    if (!isMessage(message)) {
      return;
    }
    switch (message.type) {
      case "cancel":
        controllers.get(message.id)?.abort();
        break;
      case "dismiss":
        void store.dismiss(message.id);
        break;
      case "seal":
        void sealExport(message.key, message.listed);
        break;
      case "removeExport":
        void removeExport(message.key);
        break;
      case "clearFinished":
        void store.clearFinished();
        break;
      case "wake":
        void recoverSeals().catch(() => undefined);
        break;
    }
  }

  async function onWake(): Promise<void> {
    await ready;
  }

  return { onCreated, onMessage, onWake };
}

if (ext) {
  const background = createBackground({ ext, transload, putManifest, now: Date.now, setInterval: (callback, ms) => setInterval(callback, ms), clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>), randomId: () => crypto.randomUUID() });
  ext.downloads.onCreated.addListener(background.onCreated);
  ext.runtime.onMessage.addListener(background.onMessage);
  ext.runtime.onStartup.addListener(background.onWake);
  ext.runtime.onInstalled.addListener(background.onWake);
}
