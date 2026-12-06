import { describe, expect, it } from "vitest";
import { createBackground, type BackgroundDeps } from "../src/background";
import { TransloadError, type TransloadOptions, type TransloadResult } from "../src/transload";
import { INTERRUPTED_MESSAGE, SEALS_KEY, TRANSFERS_KEY, type Seals, type Transfer } from "../src/transfers";
import { fakeExt, type FakeExt } from "./fake-ext";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const SAS = "https://gtrtest.blob.core.windows.net/takeouts?sp=racw&se=2026-01-02T00%3A00%3A00Z&sig=SIG%3D";
const READY = { enabled: true, proxyBase: "https://proxy.example.com", secret: "A".repeat(43), sasUrl: SAS };
const TAKEOUT = "https://takeout.google.com/takeout/download?j=abc";

type TransloadFn = BackgroundDeps["transload"];
type PutManifestFn = BackgroundDeps["putManifest"];
type Job = Parameters<TransloadFn>[1];

interface Harness {
  fake: FakeExt;
  bg: ReturnType<typeof createBackground>;
  clock: { now: number };
  intervals: { callback: () => void; ms: number; cleared: boolean }[];
  transfers: () => Record<string, Transfer>;
  seals: () => Seals;
}

function harness(transloadFn: TransloadFn, initial: Record<string, unknown> = { ...READY }, putManifest: PutManifestFn = async () => undefined): Harness {
  const fake = fakeExt(initial);
  const clock = { now: NOW };
  const intervals: Harness["intervals"] = [];
  let counter = 0;
  const bg = createBackground({
    ext: fake.api,
    transload: transloadFn,
    putManifest,
    now: () => clock.now,
    setInterval: (callback, ms) => {
      intervals.push({ callback, ms, cleared: false });
      return intervals.length - 1;
    },
    clearInterval: (handle) => {
      intervals[handle as number]!.cleared = true;
    },
    randomId: () => `t${(counter += 1)}`,
  });
  return { fake, bg, clock, intervals, transfers: () => (fake.store[TRANSFERS_KEY] ?? {}) as Record<string, Transfer>, seals: () => (fake.store[SEALS_KEY] ?? {}) as Seals };
}

const RESULT: TransloadResult = { bytes: 2048, blocks: 1, durationMs: 2000 };

function succeeding(disposition: string | null = 'attachment; filename="real.zip"'): TransloadFn {
  return async (_config, job: Job, options: TransloadOptions = {}) => {
    const name = typeof job.blobName === "function" ? job.blobName(disposition) : job.blobName;
    expect(name).toBeTruthy();
    options.onProgress?.(0, 2048);
    options.onProgress?.(2048, 2048);
    return RESULT;
  };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(condition()).toBe(true);
}

describe("interception", () => {
  it("ignores non-Takeout downloads without cancelling them", async () => {
    let called = false;
    const { fake, bg } = harness(async () => {
      called = true;
      return RESULT;
    });
    await bg.onCreated({ id: 1, url: "https://example.com/file.zip" });
    expect(called).toBe(false);
    expect(fake.cancelled).toEqual([]);
    expect(fake.erased).toEqual([]);
    expect(fake.notices).toEqual([]);
  });

  it("ignores everything while disabled", async () => {
    const { fake, bg } = harness(succeeding(), { ...READY, enabled: false });
    await bg.onCreated({ id: 1, url: TAKEOUT });
    expect(fake.cancelled).toEqual([]);
    expect(fake.notices).toEqual([]);
  });

  it("matches on finalUrl before url", async () => {
    const { fake, bg } = harness(succeeding());
    await bg.onCreated({ id: 1, url: "https://example.com/redirect", finalUrl: TAKEOUT });
    expect(fake.cancelled).toEqual([1]);
  });

  it("does not cancel and warns once a minute when setup is incomplete", async () => {
    const { fake, bg, clock } = harness(succeeding(), { ...READY, secret: "" });
    await bg.onCreated({ id: 1, url: TAKEOUT });
    await bg.onCreated({ id: 2, url: TAKEOUT });
    expect(fake.cancelled).toEqual([]);
    expect(fake.notices).toHaveLength(1);
    expect(fake.notices[0]?.message).toBe("Enter the shared secret, or generate one. Open the extension settings to finish setup.");
    clock.now += 60_000;
    await bg.onCreated({ id: 3, url: TAKEOUT });
    expect(fake.notices).toHaveLength(2);
  });
});

describe("transfers", () => {
  it("cancels and erases the download, then records a successful copy with an updated notification", async () => {
    const seen: { job?: Job } = {};
    const inner = succeeding();
    const { fake, bg, transfers } = harness(async (config, job, options) => {
      seen.job = job;
      return inner(config, job, options);
    });
    fake.cookies = [
      { name: "SID", value: "1" },
      { name: "NID", value: "huge" },
      { name: "HSID", value: "2" },
    ];
    await bg.onCreated({ id: 7, url: TAKEOUT, filename: "/dl/takeout-001.zip" });
    expect(fake.cancelled).toEqual([7]);
    expect(fake.erased).toEqual([7]);
    expect(fake.cookieUrls).toEqual([TAKEOUT]);
    expect(seen.job).toMatchObject({ takeoutUrl: TAKEOUT, cookie: "SID=1; HSID=2" });
    expect(transfers()["t1"]).toMatchObject({ id: "t1", name: "real.zip", phase: "done", bytesDone: 2048, bytesTotal: 2048 });
    expect(fake.notices.map((notice) => notice.id)).toEqual(["gtr-t1", "gtr-t1"]);
    expect(fake.notices[0]?.message).toBe("Copying takeout-001.zip to Azure.");
    expect(fake.notices[1]).toMatchObject({ title: "Takeout transfer complete", message: "real.zip: 2.0 KiB in 2 s (1.0 KiB/s)", iconUrl: "chrome-extension://fake/logo192.png" });
  });

  it("passes the configured accessTier to transload", async () => {
    const seen: { config?: object }[] = [];
    const capture: TransloadFn = async (config, job, options) => {
      seen.push({ config });
      return succeeding()(config, job, options);
    };
    await harness(capture, { ...READY, accessTier: "Archive" }).bg.onCreated({ id: 1, url: TAKEOUT });
    await harness(capture, { ...READY }).bg.onCreated({ id: 2, url: TAKEOUT });
    expect(seen[0]?.config).toMatchObject({ accessTier: "Archive" });
    expect(seen[1]?.config).toMatchObject({ accessTier: "" });
  });

  it("passes through intermediate phases", async () => {
    const phases: string[] = [];
    const gate = deferred();
    const { bg, transfers } = harness(async (_config, job, options) => {
      if (typeof job.blobName === "function") {
        job.blobName(null);
      }
      options?.onProgress?.(0, 100);
      await until(() => transfers()["t1"]?.phase === "copying");
      phases.push(transfers()["t1"]!.phase);
      options?.onProgress?.(100, 100);
      await until(() => transfers()["t1"]?.phase === "committing");
      phases.push(transfers()["t1"]!.phase);
      gate.resolve();
      return RESULT;
    });
    await bg.onCreated({ id: 1, url: TAKEOUT });
    await gate.promise;
    expect(phases).toEqual(["copying", "committing"]);
    expect(transfers()["t1"]?.phase).toBe("done");
  });

  it("records the user-actionable message when the copy fails", async () => {
    const message = "The Takeout cookie is too large to fit in Azure's 2 KiB copy-source limit. Sign out of Google accounts you do not need, then start the download again.";
    const { fake, bg, transfers } = harness(async () => {
      throw new TransloadError("ticket_too_long", message);
    });
    await bg.onCreated({ id: 1, url: TAKEOUT, filename: "a.zip" });
    expect(transfers()["t1"]).toMatchObject({ phase: "failed", error: { code: "ticket_too_long", message } });
    expect(fake.notices.at(-1)).toMatchObject({ title: "Takeout transfer failed", message: `a.zip: ${message}` });
  });

  it("hides unexpected error details", async () => {
    const { fake, bg, transfers } = harness(async () => {
      throw new Error("secret https://leak.example/?sig=1");
    });
    await bg.onCreated({ id: 1, url: TAKEOUT, filename: "a.zip" });
    expect(transfers()["t1"]?.phase).toBe("failed");
    expect(JSON.stringify([transfers(), fake.notices])).not.toContain("leak");
  });

  it("aborts the matching transfer on a cancel message", async () => {
    const started = deferred();
    const { fake, bg, transfers } = harness(async (_config, _job, options) => {
      started.resolve();
      await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()));
      throw new TransloadError("aborted", "The transfer was cancelled.");
    });
    const running = bg.onCreated({ id: 1, url: TAKEOUT, filename: "a.zip" });
    await started.promise;
    bg.onMessage({ type: "cancel", id: "other" });
    bg.onMessage({ type: "status" });
    expect(transfers()["t1"]?.phase).toBe("starting");
    bg.onMessage({ type: "cancel", id: "t1" });
    await running;
    expect(transfers()["t1"]).toMatchObject({ phase: "cancelled", error: { code: "aborted" } });
    expect(fake.notices.at(-1)?.title).toBe("Takeout transfer cancelled");
  });

  it("clears finished transfers on request without touching active ones", async () => {
    const started = deferred();
    const release = deferred();
    const old: Transfer = { id: "old", name: "old.zip", phase: "done", bytesDone: 1, bytesTotal: 1, startedAt: 1 };
    const { bg, transfers } = harness(
      async () => {
        started.resolve();
        await release.promise;
        return RESULT;
      },
      { ...READY, [TRANSFERS_KEY]: { old } },
    );
    const running = bg.onCreated({ id: 1, url: TAKEOUT, filename: "a.zip" });
    await started.promise;
    bg.onMessage({ type: "clearFinished" });
    await until(() => !("old" in transfers()));
    expect(Object.keys(transfers())).toEqual(["t1"]);
    release.resolve();
    await running;
    expect(transfers()["t1"]?.phase).toBe("done");
  });

  it("records the resolved name of a copy that fails after naming", async () => {
    const { bg, transfers } = harness(async (_config, job) => {
      if (typeof job.blobName === "function") {
        job.blobName('attachment; filename="real.zip"');
      }
      throw new TransloadError("too_large", "Too large.");
    });
    await bg.onCreated({ id: 1, url: TAKEOUT });
    expect(transfers()["t1"]).toMatchObject({ phase: "failed", name: "real.zip" });
  });

  it("records two concurrent downloads independently", async () => {
    const gates = [deferred(), deferred()];
    let next = 0;
    const { bg, transfers } = harness(async () => {
      const gate = gates[next++]!;
      await gate.promise;
      return RESULT;
    });
    const first = bg.onCreated({ id: 1, url: TAKEOUT, filename: "a.zip" });
    const second = bg.onCreated({ id: 2, url: `${TAKEOUT}&x=1`, filename: "b.zip" });
    await until(() => next === 2 && Object.keys(transfers()).length === 2);
    gates.forEach((gate) => gate.resolve());
    await Promise.all([first, second]);
    expect(
      Object.values(transfers())
        .map((transfer) => [transfer.name, transfer.phase])
        .sort(),
    ).toEqual([
      ["a.zip", "done"],
      ["b.zip", "done"],
    ]);
  });
});

describe("restart recovery", () => {
  it("marks stale transfers interrupted before handling a new event", async () => {
    const stale: Record<string, Transfer> = { old: { id: "old", name: "old.zip", phase: "copying", bytesDone: 1, bytesTotal: 2, startedAt: 1 } };
    const { bg, transfers } = harness(succeeding(), { ...READY, enabled: false, [TRANSFERS_KEY]: stale });
    await bg.onCreated({ id: 1, url: "https://example.com/x" });
    expect(transfers()["old"]).toMatchObject({ phase: "interrupted", error: { message: INTERRUPTED_MESSAGE } });
  });

  it("also recovers on startup and install events", async () => {
    const stale: Record<string, Transfer> = { old: { id: "old", name: "old.zip", phase: "starting", bytesDone: 0, bytesTotal: 0, startedAt: 1 } };
    const { bg, transfers } = harness(succeeding(), { ...READY, [TRANSFERS_KEY]: stale });
    await bg.onWake();
    expect(transfers()["old"]?.phase).toBe("interrupted");
  });
});

describe("keepalive", () => {
  it("polls getPlatformInfo every 20 s while a transfer is active and stops afterwards", async () => {
    const gates = [deferred(), deferred()];
    let next = 0;
    const { fake, bg, intervals } = harness(async () => {
      await gates[next++]!.promise;
      return RESULT;
    });
    expect(intervals).toHaveLength(0);
    const first = bg.onCreated({ id: 1, url: TAKEOUT });
    const second = bg.onCreated({ id: 2, url: `${TAKEOUT}&x=1` });
    await until(() => next === 2);
    expect(intervals).toHaveLength(1);
    expect(intervals[0]?.ms).toBe(20_000);
    intervals[0]!.callback();
    expect(fake.platformInfoCalls.count).toBe(1);
    gates[0]!.resolve();
    await first;
    expect(intervals[0]?.cleared).toBe(false);
    gates[1]!.resolve();
    await second;
    expect(intervals[0]?.cleared).toBe(true);
  });
});

describe("sealing", () => {
  const key = "20261204T222025Z";
  const name = `takeout-${key}-1-001.zip`;
  const done: Transfer = { id: "a", name, phase: "done", bytesDone: 5, bytesTotal: 5, startedAt: 1 };
  const initial = { ...READY, [TRANSFERS_KEY]: { a: done } };

  it("uploads the manifest of the export and records it as sealed, keeping the worker alive", async () => {
    const calls: Parameters<PutManifestFn>[] = [];
    const gate = deferred();
    const { bg, seals, intervals } = harness(succeeding(), initial, async (...args) => {
      calls.push(args);
      await gate.promise;
    });
    bg.onMessage({ type: "seal", key, listed: 1 });
    bg.onMessage({ type: "seal", key, listed: 1 });
    await until(() => calls.length === 1);
    expect(seals()[key]?.phase).toBe("pending");
    expect(intervals[0]?.cleared).toBe(false);
    gate.resolve();
    await until(() => seals()[key]?.phase === "sealed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 3)).toEqual([{ proxyBase: READY.proxyBase, secret: READY.secret, containerSasUrl: SAS, accessTier: "" }, key, [{ name, size: 5 }]]);
    await until(() => intervals[0]!.cleared);
  });

  it("notifies when the export is sealed", async () => {
    const { fake, bg } = harness(succeeding(), initial);
    bg.onMessage({ type: "seal", key, listed: 1 });
    await until(() => fake.notices.length === 1);
    expect(fake.notices[0]).toMatchObject({ id: `gtr-seal-${key}`, title: "Export sealed" });
    expect(fake.notices[0]?.message).toMatch(/: 1 file\.$/);
  });

  it("refuses a count that does not match, and says why", async () => {
    let called = false;
    const { fake, bg, seals } = harness(succeeding(), initial, async () => {
      called = true;
    });
    bg.onMessage({ type: "seal", key, listed: 2 });
    await until(() => fake.notices.length === 1);
    expect(seals()[key]).toMatchObject({ phase: "failed", error: "The count entered was 2, but 1 file is copied. Check the count in Google Takeout, then seal again." });
    expect(fake.notices[0]).toMatchObject({ title: "Export not sealed" });
    expect(called).toBe(false);
  });

  function failingSealWrites(fake: FakeExt, allowed: number): { restore: () => void } {
    const set = fake.api.storage.local.set;
    let writes = 0;
    fake.api.storage.local.set = async (items) => {
      if (SEALS_KEY in items && (writes += 1) > allowed) {
        throw new Error("quota");
      }
      await set(items);
    };
    return { restore: () => void (fake.api.storage.local.set = set) };
  }

  it.each([
    ["the seal cannot start", 0],
    ["the outcome cannot be recorded", 1],
  ])("notifies when %s", async (_name, allowed) => {
    const { fake, bg, intervals } = harness(succeeding(), initial);
    await bg.onWake();
    failingSealWrites(fake, allowed);
    bg.onMessage({ type: "seal", key, listed: 1 });
    await until(() => fake.notices.some((notice) => notice.title === "Export not sealed"));
    await until(() => intervals[0]!.cleared);
  });

  it("fails a seal left pending by a lost write when the popup next opens", async () => {
    const { fake, bg, seals } = harness(succeeding(), initial);
    await bg.onWake();
    const writes = failingSealWrites(fake, 1);
    bg.onMessage({ type: "seal", key, listed: 1 });
    await until(() => fake.notices.length === 1);
    expect(seals()[key]?.phase).toBe("pending");
    writes.restore();
    bg.onMessage({ type: "wake" });
    await until(() => seals()[key]?.phase === "failed");
  });

  it("leaves a running seal alone when the popup opens", async () => {
    const gate = deferred();
    const { bg, seals } = harness(succeeding(), initial, async () => gate.promise);
    bg.onMessage({ type: "seal", key, listed: 1 });
    bg.onMessage({ type: "wake" });
    await until(() => seals()[key]?.phase === "pending");
    bg.onMessage({ type: "wake" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seals()[key]?.phase).toBe("pending");
    gate.resolve();
    await until(() => seals()[key]?.phase === "sealed");
  });

  it("ignores a seal message without a count", async () => {
    const { bg, seals } = harness(succeeding(), initial);
    bg.onMessage({ type: "seal", key });
    await bg.onWake();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seals()).toEqual({});
  });

  it("records the failure so the seal can be retried", async () => {
    let attempts = 0;
    const { fake, bg, seals } = harness(succeeding(), initial, async () => {
      if ((attempts += 1) === 1) {
        throw new TransloadError("proxy_unreachable", "Could not reach the proxy.");
      }
    });
    bg.onMessage({ type: "seal", key, listed: 1 });
    await until(() => seals()[key]?.phase === "failed");
    expect(seals()[key]?.error).toBe("Could not reach the proxy.");
    await until(() => fake.notices.some((notice) => notice.title === "Export not sealed" && notice.message.endsWith("Could not reach the proxy.")));
    bg.onMessage({ type: "seal", key, listed: 1 });
    await until(() => seals()[key]?.phase === "sealed");
  });

  it("hides unexpected error details", async () => {
    const { bg, seals } = harness(succeeding(), initial, async () => {
      throw new Error("https://leak.example/?sig=1");
    });
    bg.onMessage({ type: "seal", key, listed: 1 });
    await until(() => seals()[key]?.phase === "failed");
    expect(JSON.stringify(seals())).not.toContain("leak");
  });

  it("does not upload an incomplete export", async () => {
    let called = false;
    const { fake, bg, seals } = harness(succeeding(), { ...READY, [TRANSFERS_KEY]: { a: { ...done, phase: "failed" } } }, async () => {
      called = true;
    });
    bg.onMessage({ type: "seal", key, listed: 1 });
    await bg.onWake();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(called).toBe(false);
    expect(seals()).toEqual({});
    expect(fake.notices[0]).toMatchObject({ title: "Export not sealed", message: expect.stringContaining("Download 1 unfinished file again.") });
  });

  it("dismisses and removes entries on request", async () => {
    const unknown: Transfer = { ...done, id: "x", name: "download", phase: "failed" };
    const { bg, transfers } = harness(succeeding(), { ...READY, [TRANSFERS_KEY]: { a: done, x: unknown } });
    bg.onMessage({ type: "dismiss", id: "x" });
    await until(() => !("x" in transfers()));
    bg.onMessage({ type: "removeExport", key });
    await until(() => !("a" in transfers()));
  });
});

describe("destination", () => {
  const key = "20261204T222025Z";
  const name = `takeout-${key}-1-001.zip`;
  const done: Transfer = { id: "a", name, phase: "done", bytesDone: 5, bytesTotal: 5, startedAt: 1 };

  it("records the account and container of each copy, never the SAS", async () => {
    const { bg, transfers } = harness(succeeding());
    await bg.onCreated({ id: 1, url: TAKEOUT });
    expect(transfers()["t1"]?.destination).toBe("gtrtest/takeouts");
    expect(JSON.stringify(transfers())).not.toContain("SIG");
  });

  it("does not seal files that went to another container", async () => {
    let called = false;
    const { bg, seals } = harness(succeeding(), { ...READY, [TRANSFERS_KEY]: { a: { ...done, destination: "gtrtest/old" } } }, async () => {
      called = true;
    });
    bg.onMessage({ type: "seal", key, listed: 1 });
    await bg.onWake();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(called).toBe(false);
    expect(seals()).toEqual({});
  });

  it.each([
    [{ proxyBase: "" }, "Enter the URL of your proxy."],
    [{ proxyBase: "http://proxy.example.com" }, "Proxy URL must use https."],
    [{ sasUrl: "" }, "Enter the container SAS URL."],
    [{ sasUrl: "nope" }, "The SAS URL is not a valid URL."],
  ])("names the setting at fault when sealing with %o", async (settings, problem) => {
    let called = false;
    const { bg, seals } = harness(succeeding(), { ...READY, ...settings, [TRANSFERS_KEY]: { a: { ...done, destination: "gtrtest/takeouts" } } }, async () => {
      called = true;
    });
    bg.onMessage({ type: "seal", key, listed: 1 });
    await until(() => seals()[key]?.phase === "failed");
    expect(seals()[key]?.error).toBe(`${problem} Check the extension settings, then seal again.`);
    expect(called).toBe(false);
  });
});
