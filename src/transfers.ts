import type { StorageArea } from "./browser";

export type TransferPhase = "starting" | "copying" | "committing" | "done" | "failed" | "interrupted" | "cancelled";

export interface TransferError {
  code: string;
  message: string;
}

export interface Transfer {
  id: string;
  name: string;
  phase: TransferPhase;
  bytesDone: number;
  bytesTotal: number;
  startedAt: number;
  finishedAt?: number;
  error?: TransferError;
}

export interface ExportFile {
  name: string;
  size: number;
}

export interface SealSnapshot {
  files: ExportFile[];
  ids: string[];
}

// files and ids describe the last successful seal; both outlive the entries Clear finished removes.
export interface Seal extends SealSnapshot {
  phase: "pending" | "sealed" | "failed";
  error?: string;
}

export type Seals = Record<string, Seal>;

export type SealBlocker = { kind: "active" | "unfinished"; count: number } | { kind: "unknown" } | { kind: "gaps"; parts: string[] };

export interface ExportSummary extends SealSnapshot {
  key: string;
  state: "open" | "pending" | "sealed";
  blocker: SealBlocker | undefined;
  error: string | undefined;
  active: boolean;
  fileCount: number;
  totalBytes: number;
}

export type TransferPatch = Partial<Pick<Transfer, "name" | "phase" | "bytesDone" | "bytesTotal">>;
export type TerminalPhase = "done" | "failed" | "interrupted" | "cancelled";

export const TRANSFERS_KEY = "transfers";
export const SEALS_KEY = "seals";
export const SEAL_INTERRUPTED_MESSAGE = "The browser or extension restarted while sealing. Seal the export again.";
export const INTERRUPTED_MESSAGE = "The browser or extension restarted during the copy. Start the download again in Google Takeout.";

const PROGRESS_INTERVAL_MS = 1000;
const TERMINAL_PHASES: ReadonlySet<TransferPhase> = new Set<TransferPhase>(["done", "failed", "interrupted", "cancelled"]);

export function isTerminal(phase: TransferPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

const EXPORT_NAME = /^takeout-(\d{8}T\d{6}Z)-/;
const PART_NAME = /^takeout-\d{8}T\d{6}Z-(?:(\d+)-)?(\d+)\./;

export function exportKey(name: string): string | undefined {
  return EXPORT_NAME.exec(name)?.[1];
}

// A starting transfer carries a provisional name, so it could belong to any export.
function isUnattributed(transfer: Transfer): boolean {
  return transfer.phase !== "done" && (transfer.phase === "starting" || exportKey(transfer.name) === undefined);
}

export function isDismissable(transfer: Transfer): boolean {
  return isTerminal(transfer.phase) && isUnattributed(transfer);
}

function latestByName(entries: readonly Transfer[]): Transfer[] {
  const byName = new Map([...entries].sort((a, b) => a.startedAt - b.startedAt).map((transfer) => [transfer.name, transfer]));
  return [...byName.values()];
}

// A part missing after the highest number seen cannot be detected.
function missingParts(files: readonly ExportFile[]): string[] {
  const groups = new Map<string, { width: number; parts: Set<number> }>();
  for (const { name } of files) {
    const match = PART_NAME.exec(name);
    if (match) {
      const [, group = "", part = ""] = match;
      const seen = groups.get(group) ?? { width: part.length, parts: new Set<number>() };
      groups.set(group, seen);
      seen.parts.add(Number(part));
    }
  }
  return [...groups].flatMap(([group, { width, parts }]) =>
    Array.from({ length: Math.max(...parts) }, (_, index) => index + 1)
      .filter((part) => !parts.has(part))
      .map((part) => `${group === "" ? "" : `${group}-`}${String(part).padStart(width, "0")}`),
  );
}

function findBlocker(entries: readonly Transfer[], files: readonly ExportFile[], unfinished: number, unknown: boolean): SealBlocker | undefined {
  const active = entries.filter((transfer) => !isTerminal(transfer.phase)).length;
  if (active > 0) {
    return { kind: "active", count: active };
  }
  if (unfinished > 0) {
    return { kind: "unfinished", count: unfinished };
  }
  if (unknown) {
    return { kind: "unknown" };
  }
  const parts = missingParts(files);
  return parts.length > 0 ? { kind: "gaps", parts } : undefined;
}

function sealState(seal: Seal | undefined, ids: readonly string[]): ExportSummary["state"] {
  if (seal?.phase === "pending") {
    return "pending";
  }
  return seal?.phase === "sealed" && ids.every((id) => seal.ids.includes(id)) ? "sealed" : "open";
}

function summarizeExport(key: string, entries: readonly Transfer[], seal: Seal | undefined, unknown: boolean): ExportSummary {
  const sizes = new Map((seal?.files ?? []).map((file) => [file.name, file.size]));
  let unfinished = 0;
  for (const transfer of latestByName(entries)) {
    if (transfer.phase === "done") {
      sizes.set(transfer.name, transfer.bytesTotal);
    } else {
      sizes.delete(transfer.name);
      unfinished += 1;
    }
  }
  const files = [...sizes].map(([name, size]) => ({ name, size })).sort((a, b) => a.name.localeCompare(b.name));
  const ids = entries.map((transfer) => transfer.id);
  return {
    key,
    state: sealState(seal, ids),
    blocker: findBlocker(entries, files, unfinished, unknown),
    error: seal?.phase === "failed" ? seal.error : undefined,
    active: entries.some((transfer) => !isTerminal(transfer.phase)),
    fileCount: files.length,
    totalBytes: files.reduce((total, file) => total + file.size, 0),
    files,
    ids,
  };
}

export function summarizeExports(transfers: readonly Transfer[], seals: Seals): ExportSummary[] {
  const groups = new Map<string, Transfer[]>();
  for (const transfer of transfers) {
    const key = exportKey(transfer.name);
    if (key !== undefined) {
      groups.set(key, [...(groups.get(key) ?? []), transfer]);
    }
  }
  const unattributed = transfers.filter(isUnattributed);
  return [...groups].sort(([a], [b]) => b.localeCompare(a)).map(([key, entries]) => summarizeExport(key, entries, seals[key], unattributed.length > 0));
}

// Entries of an unsealed export and unfinished downloads of unknown name are the record of what sealing still lacks.
export function clearableIds(transfers: readonly Transfer[], seals: Seals): string[] {
  const sealed = new Set(
    summarizeExports(transfers, seals)
      .filter((summary) => summary.state === "sealed")
      .map((summary) => summary.key),
  );
  return transfers
    .filter((transfer) => {
      const key = exportKey(transfer.name);
      return isTerminal(transfer.phase) && (key === undefined ? transfer.phase === "done" : sealed.has(key));
    })
    .map((transfer) => transfer.id);
}

type Table = Record<string, Transfer>;

export class TransferStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lastWrite = new Map<string, number>();

  constructor(
    private readonly storage: StorageArea,
    private readonly now: () => number = Date.now,
  ) {}

  list(): Promise<Transfer[]> {
    return this.enqueue(async () => Object.values(await this.read()).sort((a, b) => b.startedAt - a.startedAt));
  }

  create(id: string, name: string): Promise<void> {
    const startedAt = this.now();
    this.lastWrite.set(id, startedAt);
    return this.mutate((table) => {
      table[id] = { id, name, phase: "starting", bytesDone: 0, bytesTotal: 0, startedAt };
    });
  }

  // Patches without a phase are progress ticks, written at most once per second per transfer.
  async update(id: string, patch: TransferPatch): Promise<void> {
    const at = this.now();
    if (patch.phase === undefined && at - (this.lastWrite.get(id) ?? 0) < PROGRESS_INTERVAL_MS) {
      return;
    }
    this.lastWrite.set(id, at);
    await this.mutate((table) => {
      const transfer = table[id];
      if (transfer && !isTerminal(transfer.phase)) {
        Object.assign(transfer, patch);
      }
    });
  }

  async finish(id: string, phase: TerminalPhase, extra: TransferPatch & { error?: TransferError } = {}): Promise<void> {
    const finishedAt = this.now();
    this.lastWrite.delete(id);
    await this.mutate((table) => {
      const transfer = table[id];
      if (transfer) {
        Object.assign(transfer, { ...extra, phase, finishedAt });
      }
    });
  }

  clearFinished(): Promise<void> {
    return this.enqueue(async () => {
      const [table, seals] = [await this.read(), await this.readSeals()];
      for (const id of clearableIds(Object.values(table), seals)) {
        delete table[id];
      }
      await this.storage.set({ [TRANSFERS_KEY]: table });
    });
  }

  dismiss(id: string): Promise<void> {
    return this.mutate((table) => {
      const transfer = table[id];
      if (transfer && isDismissable(transfer)) {
        delete table[id];
      }
    });
  }

  removeExport(key: string): Promise<void> {
    return this.mutate((table) => {
      for (const [id, transfer] of Object.entries(table)) {
        if (isTerminal(transfer.phase) && exportKey(transfer.name) === key) {
          delete table[id];
        }
      }
    });
  }

  // Checking and marking pending in one queued task keeps two requests from both uploading.
  beginSeal(key: string): Promise<SealSnapshot | undefined> {
    return this.enqueue(async () => {
      const [table, seals] = [await this.read(), await this.readSeals()];
      const summary = summarizeExports(Object.values(table), seals).find((candidate) => candidate.key === key);
      if (summary?.state !== "open" || summary.blocker) {
        return undefined;
      }
      const previous = seals[key];
      seals[key] = { phase: "pending", files: previous?.files ?? [], ids: previous?.ids ?? [] };
      await this.storage.set({ [SEALS_KEY]: seals });
      return { files: summary.files, ids: summary.ids };
    });
  }

  finishSeal(key: string, snapshot: SealSnapshot): Promise<void> {
    return this.mutateSeals((seals) => {
      seals[key] = { phase: "sealed", ...snapshot };
    });
  }

  failSeal(key: string, error: string): Promise<void> {
    return this.mutateSeals((seals) => {
      seals[key] = { files: [], ids: [], ...seals[key], phase: "failed", error };
    });
  }

  async markInterrupted(): Promise<void> {
    const finishedAt = this.now();
    await this.mutate((table) => {
      for (const transfer of Object.values(table)) {
        if (!isTerminal(transfer.phase)) {
          Object.assign(transfer, { phase: "interrupted", finishedAt, error: { code: "interrupted", message: INTERRUPTED_MESSAGE } });
        }
      }
    });
    await this.mutateSeals((seals) => {
      for (const seal of Object.values(seals)) {
        if (seal.phase === "pending") {
          Object.assign(seal, { phase: "failed", error: SEAL_INTERRUPTED_MESSAGE });
        }
      }
    });
  }

  private async read(): Promise<Table> {
    const stored = await this.storage.get(TRANSFERS_KEY);
    return (stored[TRANSFERS_KEY] as Table | undefined) ?? {};
  }

  private async readSeals(): Promise<Seals> {
    const stored = await this.storage.get(SEALS_KEY);
    return (stored[SEALS_KEY] as Seals | undefined) ?? {};
  }

  private mutateSeals(change: (seals: Seals) => void): Promise<void> {
    return this.enqueue(async () => {
      const seals = await this.readSeals();
      change(seals);
      await this.storage.set({ [SEALS_KEY]: seals });
    });
  }

  private mutate(change: (table: Table) => void): Promise<void> {
    return this.enqueue(async () => {
      const table = await this.read();
      change(table);
      await this.storage.set({ [TRANSFERS_KEY]: table });
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
