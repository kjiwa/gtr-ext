import { isDismissable, isTerminal, RESTART_STEP, type ExportSummary, type SealRefusal, type Transfer, type TransferPhase } from "../transfers";
import { formatBytes, formatDateTime, formatSpeed } from "./format";

export interface TransferView {
  id: string;
  name: string;
  phase: TransferPhase;
  phaseLabel: string;
  fraction: number | undefined;
  percent: number | undefined;
  sizeText: string | undefined;
  speedText: string | undefined;
  errorText: string | undefined;
  cancellable: boolean;
  dismissable: boolean;
  blockNote: string | undefined;
}

export interface ExportView {
  key: string;
  title: string;
  state: ExportSummary["state"];
  stateLabel: string;
  countText: string;
  sizeText: string;
  noteText: string | undefined;
  errorText: string | undefined;
  statusText: string;
  sealLabel: string;
  fileCount: number;
  countField: boolean;
  sealable: boolean;
  removable: boolean;
}

const PHASE_LABELS: Record<TransferPhase, string> = {
  starting: "Starting",
  copying: "Copying to Azure",
  committing: "Finalizing",
  done: "Done",
  failed: "Failed",
  interrupted: "Interrupted",
  cancelled: "Cancelled",
};

export function phaseLabel(phase: TransferPhase): string {
  return PHASE_LABELS[phase];
}

export function progressFraction(transfer: Pick<Transfer, "phase" | "bytesDone" | "bytesTotal">): number | undefined {
  if (transfer.phase === "done") {
    return 1;
  }
  if (transfer.bytesTotal <= 0) {
    return undefined;
  }
  return Math.min(Math.max(transfer.bytesDone / transfer.bytesTotal, 0), 1);
}

export function sortTransfers(transfers: readonly Transfer[]): Transfer[] {
  return [...transfers].sort((a, b) => b.startedAt - a.startedAt);
}

function sizeText(transfer: Transfer): string | undefined {
  if (transfer.bytesTotal <= 0) {
    return undefined;
  }
  if (transfer.phase === "done") {
    return formatBytes(transfer.bytesTotal);
  }
  return `${formatBytes(transfer.bytesDone)} of ${formatBytes(transfer.bytesTotal)}`;
}

function speedText(transfer: Transfer, now: number): string | undefined {
  const seconds = (now - transfer.startedAt) / 1000;
  if (transfer.phase !== "copying" || seconds <= 0 || transfer.bytesDone <= 0) {
    return undefined;
  }
  return formatSpeed(transfer.bytesDone / seconds);
}

function isFailure(phase: TransferPhase): boolean {
  return phase === "failed" || phase === "interrupted";
}

export function toTransferView(transfer: Transfer, now: number, exportsListed = false): TransferView {
  const fraction = progressFraction(transfer);
  const failure = isFailure(transfer.phase);
  return {
    id: transfer.id,
    name: transfer.name,
    phase: transfer.phase,
    phaseLabel: phaseLabel(transfer.phase),
    fraction,
    percent: fraction === undefined ? undefined : Math.round(fraction * 100),
    sizeText: sizeText(transfer),
    speedText: speedText(transfer, now),
    errorText: failure ? (transfer.error?.message ?? `The transfer did not finish. ${RESTART_STEP}`) : undefined,
    cancellable: !isTerminal(transfer.phase),
    dismissable: isDismissable(transfer),
    blockNote: exportsListed && isDismissable(transfer) ? "Blocks sealing. Download this file again, then dismiss it." : undefined,
  };
}

const STATE_LABELS: Record<ExportSummary["state"], string> = { open: "Not sealed", pending: "Sealing", sealed: "Sealed" };
const SEAL_HINT = "Enter the number of files Google Takeout lists for this export. Seal turns on when it matches the files copied. Sealing lets older exports be pruned.";
const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

export function files(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}

export function exportTitle(key: string): string {
  const time = Date.parse(key.replace(STAMP, "$1-$2-$3T$4:$5:$6Z"));
  return Number.isNaN(time) ? `Export ${key}` : `Export of ${formatDateTime(time)}`;
}

function destinationText(destinations: readonly string[]): string {
  const quoted = destinations.map((destination) => `"${destination}"`).join(", ");
  if (destinations.length > 1) {
    return `These files are in different containers: ${quoted}. Download the ones outside the container in settings again, or choose Remove from list and start over.`;
  }
  return `These files went to ${quoted}, not the container in settings. Restore that SAS URL, or choose Remove from list and download them again.`;
}

export function refusalText(refusal: SealRefusal): string {
  switch (refusal.kind) {
    case "count":
      return `The count entered was ${refusal.listed}, but ${files(refusal.copied)} ${refusal.copied === 1 ? "is" : "are"} copied. Check the count in Google Takeout, then seal again.`;
    case "active":
      return `Wait for ${files(refusal.count)} to finish copying.`;
    case "unfinished":
      return `Download ${refusal.count} unfinished ${refusal.count === 1 ? "file" : "files"} again.`;
    case "unknown":
      return "A download with an unknown file name is unfinished. Wait for it, or download that file again and dismiss it.";
    case "destination":
      return destinationText(refusal.destinations);
    case "gaps":
      return `Missing parts: ${refusal.parts.join(", ")}. Download them first.`;
  }
}

function noteText(summary: ExportSummary): string | undefined {
  if (summary.state !== "open") {
    return undefined;
  }
  return summary.blocker ? refusalText(summary.blocker) : SEAL_HINT;
}

export function listedCount(typed: string): number | undefined {
  const digits = typed.trim();
  return /^\d+$/.test(digits) ? Number(digits) : undefined;
}

export function sealEnabled(view: Pick<ExportView, "sealable" | "fileCount">, typed: string): boolean {
  return view.sealable && listedCount(typed) === view.fileCount;
}

export function toExportView(summary: ExportSummary): ExportView {
  const open = summary.state === "open";
  return {
    key: summary.key,
    title: exportTitle(summary.key),
    state: summary.state,
    stateLabel: STATE_LABELS[summary.state],
    countText: `${files(summary.fileCount)} copied`,
    sizeText: `${formatBytes(summary.totalBytes)} in total`,
    noteText: noteText(summary),
    errorText: open && !summary.blocker ? summary.error : undefined,
    statusText: (open ? summary.error : undefined) ?? STATE_LABELS[summary.state],
    sealLabel: summary.state === "sealed" ? "Sealed" : "Seal",
    fileCount: summary.fileCount,
    countField: open,
    sealable: open && summary.blocker === undefined,
    removable: open && !summary.active,
  };
}

export interface Rendered {
  transfers: readonly Pick<TransferView, "id" | "name" | "phase" | "phaseLabel">[];
  exports: readonly Pick<ExportView, "key" | "title" | "statusText">[];
}

function transferChange(before: Rendered, after: Rendered): string | undefined {
  const phases = new Map(before.transfers.map((view) => [view.id, view.phase]));
  const changed = after.transfers.find((view) => phases.get(view.id) !== view.phase);
  return changed && `${changed.name}: ${changed.phaseLabel}`;
}

function sealChange(before: Rendered, after: Rendered): string | undefined {
  const states = new Map(before.exports.map((view) => [view.key, view.statusText]));
  const changed = after.exports.find((view) => states.has(view.key) && states.get(view.key) !== view.statusText);
  return changed && `${changed.title}: ${changed.statusText}`;
}

// One message per render: a second write to the live region would replace the first.
export function announcement(before: Rendered | undefined, after: Rendered): string | undefined {
  if (!before) {
    return undefined;
  }
  const changes = [transferChange(before, after), sealChange(before, after)].filter((change): change is string => change !== undefined);
  return changes.length === 0 ? undefined : changes.map((change) => (change.endsWith(".") ? change : `${change}.`)).join(" ");
}
