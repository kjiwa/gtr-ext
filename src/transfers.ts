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
  error?: TransferError;
  destination?: string;
}

export interface ExportFile {
  name: string;
  size: number;
}

export interface SealSnapshot {
  files: ExportFile[];
  ids: string[];
  destination?: string;
}

// files and ids describe the last successful seal; both outlive the entries Clear finished and Remove from list delete.
export interface Seal extends SealSnapshot {
  phase: "pending" | "sealed" | "failed";
  error?: string;
}

export type Seals = Record<string, Seal>;

export type SealBlocker = { kind: "active" | "unfinished"; count: number } | { kind: "unknown" } | { kind: "destination"; destinations: string[] } | { kind: "gaps"; parts: string[] };

export type SealRefusal = SealBlocker | { kind: "count"; listed: number; copied: number };

export type SealStart = { snapshot: SealSnapshot } | { refusal: SealRefusal };

export interface ExportSummary extends Omit<SealSnapshot, "destination"> {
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
export const RESTART_STEP = "Start the download again in Google Takeout.";
export const SEAL_INTERRUPTED_MESSAGE = "The browser or extension restarted while sealing. Seal the export again.";
export const INTERRUPTED_MESSAGE = `The browser or extension restarted during the copy. ${RESTART_STEP}`;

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

interface ExportContents {
  files: ExportFile[];
  destinations: string[];
  unfinished: number;
}

function exportContents(entries: readonly Transfer[], seal: Seal | undefined): ExportContents {
  const copies = new Map((seal?.files ?? []).map((file) => [file.name, { size: file.size, destination: seal?.destination }]));
  let unfinished = 0;
  for (const transfer of latestByName(entries)) {
    if (transfer.phase === "done") {
      copies.set(transfer.name, { size: transfer.bytesTotal, destination: transfer.destination });
    } else {
      copies.delete(transfer.name);
      unfinished += 1;
    }
  }
  const sorted = [...copies].sort(([a], [b]) => a.localeCompare(b));
  return {
    files: sorted.map(([name, { size }]) => ({ name, size })),
    destinations: [...new Set(sorted.flatMap(([, { destination }]) => destination ?? []))],
    unfinished,
  };
}

function isElsewhere(destinations: readonly string[], current: string | undefined): boolean {
  return destinations.length > 1 || (current !== undefined && destinations.some((destination) => destination !== current));
}

function findBlocker(entries: readonly Transfer[], { files, destinations, unfinished }: ExportContents, unknown: boolean, current: string | undefined): SealBlocker | undefined {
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
  if (isElsewhere(destinations, current)) {
    return { kind: "destination", destinations };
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

function summarizeExport(key: string, entries: readonly Transfer[], seal: Seal | undefined, unknown: boolean, current: string | undefined): ExportSummary {
  const contents = exportContents(entries, seal);
  const { files } = contents;
  const ids = entries.map((transfer) => transfer.id);
  return {
    key,
    state: sealState(seal, ids),
    blocker: findBlocker(entries, contents, unknown, current),
    error: seal?.phase === "failed" ? seal.error : undefined,
    active: entries.some((transfer) => !isTerminal(transfer.phase)),
    fileCount: files.length,
    totalBytes: files.reduce((total, file) => total + file.size, 0),
    files,
    ids,
  };
}

export function summarizeExports(transfers: readonly Transfer[], seals: Seals, current?: string): ExportSummary[] {
  const groups = new Map<string, Transfer[]>();
  for (const transfer of transfers) {
    const key = exportKey(transfer.name);
    if (key !== undefined) {
      groups.set(key, [...(groups.get(key) ?? []), transfer]);
    }
  }
  const unattributed = transfers.filter(isUnattributed);
  return [...groups].sort(([a], [b]) => b.localeCompare(a)).map(([key, entries]) => summarizeExport(key, entries, seals[key], unattributed.length > 0, current));
}

// Sealing still needs the entries of unsealed exports and, while any export is listed, unfinished downloads of unknown name.
export function clearableIds(transfers: readonly Transfer[], seals: Seals): string[] {
  const exports = summarizeExports(transfers, seals);
  const sealed = new Set(exports.filter((summary) => summary.state === "sealed").map((summary) => summary.key));
  return transfers
    .filter((transfer) => {
      const key = exportKey(transfer.name);
      return isTerminal(transfer.phase) && (key === undefined ? transfer.phase === "done" || exports.length === 0 : sealed.has(key));
    })
    .map((transfer) => transfer.id);
}

type Table = Record<string, Transfer>;

// A record that has listed files stays, so a later seal of the export still lists every sealed file.
// One made against another container goes: it would block the export even after every file is copied again.
function forgetEntries(seals: Seals, key: string, current: string | undefined): void {
  const seal = seals[key];
  const elsewhere = current !== undefined && seal?.destination !== undefined && seal.destination !== current;
  if (seal?.files.length === 0 || elsewhere) {
    delete seals[key];
  } else if (seal) {
    seal.phase = "sealed";
    delete seal.error;
  }
}

export async function readTransfers(storage: StorageArea): Promise<Table> {
  const stored = await storage.get(TRANSFERS_KEY);
  return (stored[TRANSFERS_KEY] as Table | undefined) ?? {};
}

export async function readSeals(storage: StorageArea): Promise<Seals> {
  const stored = await storage.get(SEALS_KEY);
  return (stored[SEALS_KEY] as Seals | undefined) ?? {};
}

export class TransferStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lastWrite = new Map<string, number>();

  constructor(
    private readonly storage: StorageArea,
    private readonly now: () => number = Date.now,
  ) {}

  create(id: string, name: string, destination?: string): Promise<void> {
    const startedAt = this.now();
    this.lastWrite.set(id, startedAt);
    return this.mutate((table) => {
      table[id] = { id, name, phase: "starting", bytesDone: 0, bytesTotal: 0, startedAt, ...(destination !== undefined && { destination }) };
    });
  }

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

  finish(id: string, phase: TerminalPhase, extra: TransferPatch & { error?: TransferError } = {}): Promise<void> {
    this.lastWrite.delete(id);
    return this.enqueue(async () => {
      const table = await readTransfers(this.storage);
      const transfer = table[id];
      if (transfer) {
        Object.assign(transfer, { ...extra, phase });
        await this.storage.set({ [TRANSFERS_KEY]: table });
        await this.clearSealError(exportKey(transfer.name));
      }
    });
  }

  clearFinished(): Promise<void> {
    return this.enqueue(async () => {
      const [table, seals] = [await readTransfers(this.storage), await readSeals(this.storage)];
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

  removeExport(key: string, current?: string): Promise<void> {
    return this.enqueue(async () => {
      const [table, seals] = [await readTransfers(this.storage), await readSeals(this.storage)];
      for (const [id, transfer] of Object.entries(table)) {
        if (isTerminal(transfer.phase) && exportKey(transfer.name) === key) {
          delete table[id];
        }
      }
      forgetEntries(seals, key, current);
      await this.storage.set({ [TRANSFERS_KEY]: table, [SEALS_KEY]: seals });
    });
  }

  // Checking and marking pending in one queued task keeps two requests from both uploading.
  beginSeal(key: string, listed: number, current?: string): Promise<SealStart | undefined> {
    return this.enqueue(async () => {
      const [table, seals] = [await readTransfers(this.storage), await readSeals(this.storage)];
      const summary = summarizeExports(Object.values(table), seals, current).find((candidate) => candidate.key === key);
      if (summary?.state !== "open") {
        return undefined;
      }
      if (summary.blocker) {
        return { refusal: summary.blocker };
      }
      if (summary.fileCount !== listed) {
        return { refusal: { kind: "count", listed, copied: summary.fileCount } };
      }
      const previous = seals[key];
      seals[key] = { files: [], ids: [], ...previous, phase: "pending" };
      delete seals[key].error;
      await this.storage.set({ [SEALS_KEY]: seals });
      return { snapshot: { files: summary.files, ids: summary.ids, ...(current !== undefined && { destination: current }) } };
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
    await this.mutate((table) => {
      for (const transfer of Object.values(table)) {
        if (!isTerminal(transfer.phase)) {
          Object.assign(transfer, { phase: "interrupted", error: { code: "interrupted", message: INTERRUPTED_MESSAGE } });
        }
      }
    });
    await this.failPendingSeals();
  }

  failPendingSeals(): Promise<void> {
    return this.mutateSeals((seals) => {
      for (const seal of Object.values(seals)) {
        if (seal.phase === "pending") {
          Object.assign(seal, { phase: "failed", error: SEAL_INTERRUPTED_MESSAGE });
        }
      }
    });
  }

  // A seal error describes the files as they were, so a changed file retires it.
  private async clearSealError(key: string | undefined): Promise<void> {
    const seals = await readSeals(this.storage);
    const seal = key === undefined ? undefined : seals[key];
    if (seal?.error !== undefined) {
      delete seal.error;
      await this.storage.set({ [SEALS_KEY]: seals });
    }
  }

  private mutateSeals(change: (seals: Seals) => void): Promise<void> {
    return this.enqueue(async () => {
      const seals = await readSeals(this.storage);
      change(seals);
      await this.storage.set({ [SEALS_KEY]: seals });
    });
  }

  private mutate(change: (table: Table) => void): Promise<void> {
    return this.enqueue(async () => {
      const table = await readTransfers(this.storage);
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
