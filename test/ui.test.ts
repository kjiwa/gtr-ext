import { describe, expect, it } from "vitest";
import { describeConnectionResult, proxyOriginPattern, testConnection } from "../src/ui/connection";
import { formatBytes, formatSpeed } from "../src/ui/format";
import { sasExpiryNotice } from "../src/ui/sas-notice";
import { firstProblem, switchLocked } from "../src/ui/setup";
import { announcement, exportTitle, listedCount, phaseLabel, refusalText, sealEnabled, progressFraction, sortTransfers, toExportView, toTransferView } from "../src/ui/transfers-view";
import type { ExportSummary, Transfer } from "../src/transfers";

const NOW = Date.parse("2026-01-01T00:00:00Z");

function transfer(overrides: Partial<Transfer> = {}): Transfer {
  return { id: "a", name: "a.zip", phase: "copying", bytesDone: 0, bytesTotal: 0, startedAt: NOW, ...overrides };
}

describe("format", () => {
  it.each([
    [0, "0 B"],
    [1023, "1023 B"],
    [1024, "1.0 KiB"],
    [5 * 1024 ** 3, "5.0 GiB"],
  ])("formats %i bytes", (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected);
  });

  it("formats speed", () => {
    expect(formatSpeed(1536 * 1024)).toBe("1.5 MiB/s");
  });
});

describe("transfers view", () => {
  it("names every phase in words", () => {
    expect(phaseLabel("copying")).toBe("Copying to Azure");
    expect(phaseLabel("interrupted")).toBe("Interrupted");
  });

  it("computes a clamped fraction, indeterminate without a total", () => {
    expect(progressFraction(transfer({ bytesDone: 40, bytesTotal: 100 }))).toBe(0.4);
    expect(progressFraction(transfer({ bytesDone: 200, bytesTotal: 100 }))).toBe(1);
    expect(progressFraction(transfer())).toBeUndefined();
    expect(progressFraction(transfer({ phase: "done", bytesTotal: 5 }))).toBe(1);
  });

  it("sorts newest first without mutating the input", () => {
    const input = [transfer({ id: "old", startedAt: 1 }), transfer({ id: "new", startedAt: 9 })];
    expect(sortTransfers(input).map((item) => item.id)).toEqual(["new", "old"]);
    expect(input[0]?.id).toBe("old");
  });

  it("says an entry blocks sealing only while an export is listed", () => {
    const failed = transfer({ phase: "failed", name: "download" });
    expect(toTransferView(failed, NOW, true).blockNote).toContain("Blocks sealing");
    expect(toTransferView(failed, NOW, false).blockNote).toBeUndefined();
    expect(toTransferView(transfer({ phase: "done" }), NOW, true).blockNote).toBeUndefined();
  });

  it("offers dismissal only for an unfinished download with an unknown name", () => {
    expect(toTransferView(transfer({ phase: "failed", name: "download" }), NOW).dismissable).toBe(true);
    expect(toTransferView(transfer({ phase: "done", name: "download" }), NOW).dismissable).toBe(false);
    expect(toTransferView(transfer({ phase: "failed", name: "takeout-20261204T222025Z-1-001.zip" }), NOW).dismissable).toBe(false);
  });

  it("shows size, speed and percent while copying", () => {
    const view = toTransferView(transfer({ bytesDone: 2 * 1024 ** 3, bytesTotal: 5 * 1024 ** 3, startedAt: NOW - 10_000 }), NOW);
    expect(view).toMatchObject({ percent: 40, sizeText: "2.0 GiB of 5.0 GiB", speedText: "204.8 MiB/s", cancellable: true, errorText: undefined });
  });

  it("shows no speed outside copying and no cancel for finished transfers", () => {
    const view = toTransferView(transfer({ phase: "done", bytesDone: 10, bytesTotal: 10 }), NOW + 5000);
    expect(view).toMatchObject({ percent: 100, speedText: undefined, cancellable: false, sizeText: "10 B" });
  });

  it("shows the stored error message once for failed and interrupted transfers", () => {
    const failed = toTransferView(transfer({ phase: "failed", error: { code: "proxy_rejected", message: "The proxy rejected the secret." } }), NOW);
    expect(failed.errorText).toBe("The proxy rejected the secret.");
    const interrupted = toTransferView(transfer({ phase: "interrupted", error: { code: "interrupted", message: "Restarted." } }), NOW);
    expect(interrupted.errorText).toBe("Restarted.");
    expect(toTransferView(transfer({ phase: "cancelled" }), NOW).errorText).toBeUndefined();
  });
});

describe("export view", () => {
  const base: ExportSummary = { key: "20261204T222025Z", state: "open", blocker: undefined, error: undefined, active: false, fileCount: 7, totalBytes: 189.7e9, files: [], ids: [] };

  it("titles an export by its creation time and falls back to the stamp", () => {
    expect(exportTitle(base.key)).toContain("2026");
    expect(exportTitle("20261399T999999Z")).toBe("Export 20261399T999999Z");
  });

  it("shows count and size and offers sealing when nothing blocks", () => {
    expect(toExportView(base)).toMatchObject({ countText: "7 files copied", sizeText: "176.7 GiB in total", sealLabel: "Seal", sealable: true, countField: true, removable: true });
    expect(toExportView(base).noteText).toContain("Google Takeout");
    expect(toExportView({ ...base, fileCount: 1 }).countText).toBe("1 file copied");
  });

  it.each([
    [{ kind: "active", count: 2 }, "Wait for 2 files to finish copying."],
    [{ kind: "unfinished", count: 1 }, "Download 1 unfinished file again."],
    [{ kind: "unknown" }, "A download with an unknown file name is unfinished."],
    [{ kind: "gaps", parts: ["1-002", "3-001"] }, "Missing parts: 1-002, 3-001. Download them first."],
  ] as const)("explains the blocker %o", (blocker, text) => {
    const view = toExportView({ ...base, blocker: blocker as ExportSummary["blocker"] });
    expect(sealEnabled(view, "7")).toBe(false);
    expect(view.countField).toBe(true);
    expect(view.noteText).toContain(text);
  });

  it.each([
    ["7", true],
    [" 7 ", true],
    ["", false],
    ["6", false],
    ["8", false],
    ["7.0", false],
    ["7 files", false],
  ])("enables Seal for the typed count %j: %s", (typed, enabled) => {
    expect(sealEnabled(toExportView(base), typed)).toBe(enabled);
  });

  it("reads only whole numbers from the count field", () => {
    expect(listedCount("12")).toBe(12);
    expect(listedCount("-1")).toBeUndefined();
    expect(listedCount("1e2")).toBeUndefined();
  });

  it("says why a count is refused", () => {
    expect(refusalText({ kind: "count", listed: 8, copied: 7 })).toBe("The count entered was 8, but 7 files are copied. Check the count in Google Takeout, then seal again.");
    expect(refusalText({ kind: "active", count: 1 })).toBe("Wait for 1 file to finish copying.");
  });

  it("offers no sealing while pending and once sealed", () => {
    expect(toExportView({ ...base, state: "pending" })).toMatchObject({ stateLabel: "Sealing", sealLabel: "Seal", sealable: false, countField: false, removable: false });
    expect(toExportView({ ...base, state: "sealed" })).toMatchObject({ stateLabel: "Sealed", sealLabel: "Sealed", sealable: false, countField: false, removable: false });
  });

  it("announces a seal error the same way with and without a blocker", () => {
    const blocked = toExportView({ ...base, error: "boom", blocker: { kind: "unknown" } });
    const clear = toExportView({ ...base, error: "boom" });
    expect(announcement({ transfers: [], exports: [clear] }, { transfers: [], exports: [blocked] })).toBeUndefined();
    expect(announcement({ transfers: [], exports: [blocked] }, { transfers: [], exports: [clear] })).toBeUndefined();
  });

  it("hides a seal error while a blocker shows", () => {
    expect(toExportView({ ...base, error: "boom", blocker: { kind: "active", count: 1 } }).errorText).toBeUndefined();
  });

  it("keeps sealing available after a failure and offers no removal while copying", () => {
    expect(toExportView({ ...base, error: "boom" })).toMatchObject({ errorText: "boom", sealable: true });
    expect(toExportView({ ...base, active: true }).removable).toBe(false);
  });
});

describe("destination blocker", () => {
  const base: ExportSummary = { key: "20261204T222025Z", state: "open", blocker: undefined, error: undefined, active: false, fileCount: 1, totalBytes: 1, files: [], ids: [] };

  it("names the other container, or every container when mixed", () => {
    const note = (destinations: string[]) => toExportView({ ...base, blocker: { kind: "destination", destinations } });
    expect(note(["acct/old"]).noteText).toBe('These files went to "acct/old", not the container in settings. Restore that SAS URL, or choose Remove from list and download them again.');
    expect(note(["acct/old", "acct/new"]).noteText).toBe('These files are in different containers: "acct/old", "acct/new". Download the ones outside the container in settings again, or choose Remove from list and start over.');
    expect(note(["acct/old"]).sealable).toBe(false);
  });
});

describe("announcement", () => {
  const file = (phase: Transfer["phase"]) => toTransferView(transfer({ phase }), NOW);
  const group = (statusText: string) => ({ key: "k", title: "Export of today", statusText });

  it("is silent on the first render and when nothing changed", () => {
    const now = { transfers: [file("done")], exports: [group("Not sealed")] };
    expect(announcement(undefined, now)).toBeUndefined();
    expect(announcement(now, now)).toBeUndefined();
  });

  it("combines a transfer change and a seal change into one message", () => {
    const before = { transfers: [file("committing")], exports: [group("Sealing")] };
    expect(announcement(before, { transfers: [file("done")], exports: [group("Sealed")] })).toBe("a.zip: Done. Export of today: Sealed.");
    expect(announcement(before, { transfers: before.transfers, exports: [group("Azure denied the request.")] })).toBe("Export of today: Azure denied the request.");
  });

  it("announces a new transfer but not a newly listed export", () => {
    expect(announcement({ transfers: [], exports: [] }, { transfers: [file("starting")], exports: [group("Not sealed")] })).toBe("a.zip: Starting.");
  });
});

describe("firstProblem", () => {
  it("reports proxy, then secret, then SAS", () => {
    expect(firstProblem({ sasUrl: "c", secret: "b", proxyBase: "a" })).toBe("a");
    expect(firstProblem({ sasUrl: "c", secret: "b" })).toBe("b");
    expect(firstProblem({})).toBeUndefined();
  });
});

describe("switchLocked", () => {
  it.each([
    [false, false, true],
    [true, false, false],
    [false, true, false],
    [true, true, false],
  ])("with the switch on=%s and setup ready=%s is locked=%s", (enabled, ready, locked) => {
    expect(switchLocked(enabled, ready)).toBe(locked);
  });
});

describe("sasExpiryNotice", () => {
  const sas = (expiry: string): string => `https://acct.blob.core.windows.net/box?sp=racw&se=${encodeURIComponent(expiry)}&sig=SIG`;

  it("is silent for an empty value", () => {
    expect(sasExpiryNotice("  ", NOW)).toBeUndefined();
  });

  it("shows the local expiry date for a healthy SAS", () => {
    const notice = sasExpiryNotice(sas("2026-03-01T12:00:00Z"), NOW);
    expect(notice?.level).toBe("ok");
    expect(notice?.text).toContain("2026");
  });

  it("warns within 24 hours", () => {
    expect(sasExpiryNotice(sas("2026-01-01T23:00:00Z"), NOW)?.level).toBe("warn");
  });

  it("is silent for expired and malformed URLs, which the field error reports", () => {
    expect(sasExpiryNotice(sas("2025-12-31T00:00:00Z"), NOW)).toBeUndefined();
    expect(sasExpiryNotice("nope", NOW)).toBeUndefined();
  });

  it("accepts a SAS without expiry", () => {
    expect(sasExpiryNotice("https://acct.blob.core.windows.net/box?sp=w&sig=SIG", NOW)?.level).toBe("ok");
  });
});

describe("describeConnectionResult", () => {
  it("reports the version on success", () => {
    expect(describeConnectionResult({ kind: "response", status: 200, body: '{"version":"3.0.0"}' })).toEqual({ level: "ok", text: "Connected. Proxy version 3.0.0." });
  });

  it.each([
    [401, "secret"],
    [503, "GTR_SECRET"],
    [404, "HTTP 404"],
  ])("explains HTTP %i", (status, fragment) => {
    const result = describeConnectionResult({ kind: "response", status, body: "" });
    expect(result.level).toBe("danger");
    expect(result.text).toContain(fragment);
  });

  it("flags non-JSON and versionless 200 responses", () => {
    expect(describeConnectionResult({ kind: "response", status: 200, body: "<html></html>" }).text).toContain("not like a Takeout Rocket proxy");
    expect(describeConnectionResult({ kind: "response", status: 200, body: "{}" }).level).toBe("danger");
  });

  it("explains network failures", () => {
    expect(describeConnectionResult({ kind: "network" }).text).toContain("Could not reach");
  });
});

describe("testConnection", () => {
  it("sends the secret as a bearer token to /health", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"version":"3.0.0"}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await testConnection("https://p.example.com/", "s3cret", fetchFn);
    expect(result.level).toBe("ok");
    expect(calls[0]?.url).toBe("https://p.example.com/health");
    expect(calls[0]?.init?.headers).toEqual({ Authorization: "Bearer s3cret" });
  });

  it("maps a thrown fetch to a network failure", async () => {
    const fetchFn = (async () => {
      throw new TypeError("fail");
    }) as unknown as typeof fetch;
    expect((await testConnection("https://p.example.com", "x", fetchFn)).text).toContain("Could not reach");
  });
});

describe("proxyOriginPattern", () => {
  it("covers the origin only", () => {
    expect(proxyOriginPattern("https://p.example.com/base/")).toBe("https://p.example.com/*");
  });
});
