import { describe, expect, it } from "vitest";
import { clearableIds, exportKey, INTERRUPTED_MESSAGE, SEAL_INTERRUPTED_MESSAGE, SEALS_KEY, summarizeExports, TransferStore, TRANSFERS_KEY, type Seals, type SealSnapshot, type Transfer } from "../src/transfers";
import { fakeExt } from "./fake-ext";

function setup(initial: Record<string, unknown> = {}): { store: TransferStore; raw: () => Record<string, Transfer>; clock: { now: number } } {
  const fake = fakeExt(initial);
  const clock = { now: 1_000_000 };
  return { store: new TransferStore(fake.api.storage.local, () => clock.now), raw: () => (fake.store[TRANSFERS_KEY] ?? {}) as Record<string, Transfer>, clock };
}

describe("TransferStore", () => {
  it("creates a starting transfer", async () => {
    const { store, raw } = setup();
    await store.create("a", "a.zip");
    expect(raw()["a"]).toEqual({ id: "a", name: "a.zip", phase: "starting", bytesDone: 0, bytesTotal: 0, startedAt: 1_000_000 });
  });

  it("keeps every entry when creates and updates run concurrently", async () => {
    const { store, raw } = setup();
    const ids = Array.from({ length: 20 }, (_, index) => `t${index}`);
    await Promise.all(ids.map((id) => store.create(id, `${id}.zip`)));
    await Promise.all(ids.map((id) => store.update(id, { phase: "copying", bytesDone: 5, bytesTotal: 10 })));
    expect(Object.keys(raw())).toHaveLength(20);
    expect(Object.values(raw()).every((transfer) => transfer.phase === "copying" && transfer.bytesDone === 5)).toBe(true);
  });

  it("writes phase changes immediately but throttles progress to one write per second", async () => {
    const { store, raw, clock } = setup();
    await store.create("a", "a.zip");
    await store.update("a", { phase: "copying", bytesDone: 0, bytesTotal: 100 });
    await store.update("a", { bytesDone: 10 });
    expect(raw()["a"]?.bytesDone).toBe(0);
    clock.now += 1000;
    await store.update("a", { bytesDone: 20 });
    expect(raw()["a"]?.bytesDone).toBe(20);
    await store.update("a", { phase: "committing", bytesDone: 100 });
    expect(raw()["a"]).toMatchObject({ phase: "committing", bytesDone: 100 });
  });

  it("throttles each transfer independently", async () => {
    const { store, raw } = setup();
    await store.create("a", "a.zip");
    await store.create("b", "b.zip");
    await store.update("a", { phase: "copying", bytesDone: 1 });
    await store.update("b", { bytesDone: 7 });
    expect(raw()["b"]?.bytesDone).toBe(0);
  });

  it("finishes with a phase and error, and ignores later updates", async () => {
    const { store, raw } = setup();
    await store.create("a", "a.zip");
    await store.finish("a", "failed", { error: { code: "x", message: "boom" } });
    await store.update("a", { phase: "copying" });
    expect(raw()["a"]).toMatchObject({ phase: "failed", error: { code: "x", message: "boom" } });
  });

  it("clearFinished removes terminal transfers and keeps active ones", async () => {
    const { store, raw } = setup();
    for (const id of ["a", "b", "c", "d"]) {
      await store.create(id, id);
    }
    await store.update("b", { phase: "copying" });
    await store.finish("a", "done");
    await store.finish("c", "done");
    await store.clearFinished();
    expect(Object.keys(raw()).sort()).toEqual(["b", "d"]);
  });

  it("markInterrupted turns every non-terminal transfer into interrupted with guidance", async () => {
    const { store, raw } = setup();
    for (const id of ["a", "b", "c"]) {
      await store.create(id, id);
    }
    await store.update("b", { phase: "committing" });
    await store.finish("c", "done");
    await store.markInterrupted();
    expect(raw()["a"]).toMatchObject({ phase: "interrupted", error: { code: "interrupted", message: INTERRUPTED_MESSAGE } });
    expect(raw()["b"]?.phase).toBe("interrupted");
    expect(raw()["c"]?.phase).toBe("done");
  });
});

const KEY = "20261204T222025Z";
const part = (index: string): string => `takeout-${KEY}-${index}.zip`;

function entry(id: string, name: string, overrides: Partial<Transfer> = {}): Transfer {
  return { id, name, phase: "done", bytesDone: 10, bytesTotal: 10, startedAt: 1, ...overrides };
}

function summary(transfers: Transfer[], seals: Seals = {}) {
  return summarizeExports(transfers, seals)[0]!;
}

describe("exportKey", () => {
  it.each([
    [part("1-001"), KEY],
    [`takeout-${KEY}-001.tgz`, KEY],
    ["download", undefined],
    ["takeout-2026-12-04T22-20-25-000Z.bin", undefined],
    [`manifests/takeout-${KEY}.json`, undefined],
  ])("reads %s", (name, key) => {
    expect(exportKey(name)).toBe(key);
  });
});

describe("summarizeExports", () => {
  it("lists a finished export with its exact files and totals", () => {
    const result = summary([entry("b", part("1-002"), { bytesTotal: 30 }), entry("a", part("1-001"))]);
    expect(result).toMatchObject({ key: KEY, state: "open", blocker: undefined, fileCount: 2, totalBytes: 40 });
    expect(result.files).toEqual([
      { name: part("1-001"), size: 10 },
      { name: part("1-002"), size: 30 },
    ]);
  });

  it("orders exports newest first and ignores names outside any export", () => {
    const older = entry("a", "takeout-20261015T032157Z-1-001.zip");
    expect(summarizeExports([older, entry("b", part("1-001")), entry("c", "photo.jpg")], {}).map((item) => item.key)).toEqual([KEY, "20261015T032157Z"]);
  });

  it("counts a retried file once, taking the latest attempt", () => {
    const result = summary([entry("a", part("1-001"), { phase: "failed", startedAt: 1 }), entry("b", part("1-001"), { startedAt: 2 })]);
    expect(result).toMatchObject({ blocker: undefined, fileCount: 1, totalBytes: 10 });
  });

  it.each(["failed", "cancelled", "interrupted"] as const)("blocks when the latest attempt of a file is %s", (phase) => {
    const result = summary([entry("a", part("1-001"), { startedAt: 1 }), entry("b", part("1-001"), { phase, startedAt: 2 }), entry("c", part("1-002"))]);
    expect(result).toMatchObject({ blocker: { kind: "unfinished", count: 1 }, fileCount: 1 });
  });

  it.each(["starting", "copying", "committing"] as const)("blocks while any attempt is %s, even one since retried", (phase) => {
    const result = summary([entry("a", part("1-001"), { phase, startedAt: 1 }), entry("b", part("1-001"), { startedAt: 2 })]);
    expect(result.blocker).toEqual({ kind: "active", count: 1 });
  });

  it.each(["starting", "copying", "committing", "failed", "cancelled", "interrupted"] as const)("blocks every export on an unfinished %s download with an unknown name", (phase) => {
    expect(summary([entry("a", part("1-001")), entry("x", "download", { phase })]).blocker).toEqual({ kind: "unknown" });
  });

  it("blocks every export on a starting download, whose name is provisional", () => {
    const other = entry("x", "takeout-20261015T032157Z-1-001.zip", { phase: "starting" });
    expect(summarizeExports([entry("a", part("1-001")), other], {}).find((item) => item.key === KEY)?.blocker).toEqual({ kind: "unknown" });
  });

  it("ignores a finished download with an unrelated name", () => {
    expect(summary([entry("a", part("1-001")), entry("x", "photo.jpg")]).blocker).toBeUndefined();
  });

  it("reports missing part numbers within each group", () => {
    const names = [part("1-002"), part("3-001"), part("3-004")];
    expect(summary(names.map((name, index) => entry(`t${index}`, name))).blocker).toEqual({ kind: "gaps", parts: ["1-001", "3-002", "3-003"] });
  });

  it("reports missing parts of names without a group, and accepts unnumbered groups", () => {
    expect(summary([entry("a", `takeout-${KEY}-002.zip`)]).blocker).toEqual({ kind: "gaps", parts: ["001"] });
    expect(summary([entry("a", part("1-001")), entry("b", part("5-001"))]).blocker).toBeUndefined();
  });

  it("is sealed only while the seal covers every attempt", () => {
    const files = [{ name: part("1-001"), size: 10 }];
    const seals: Seals = { [KEY]: { phase: "sealed", files, ids: ["a"] } };
    expect(summary([entry("a", part("1-001"))], seals).state).toBe("sealed");
    const again = summary([entry("a", part("1-001")), entry("b", part("1-001"), { startedAt: 2 })], seals);
    expect(again).toMatchObject({ state: "open", blocker: undefined, fileCount: 1 });
  });

  it("keeps the files of an earlier seal after their entries are gone", () => {
    const seals: Seals = {
      [KEY]: {
        phase: "sealed",
        files: [
          { name: part("1-001"), size: 10 },
          { name: part("1-002"), size: 20 },
        ],
        ids: ["a", "b"],
      },
    };
    const result = summary([entry("c", part("1-002"), { bytesTotal: 25 })], seals);
    expect(result).toMatchObject({ state: "open", fileCount: 2, totalBytes: 35 });
    expect(summary([entry("c", part("1-002"), { phase: "failed" })], seals).blocker).toEqual({ kind: "unfinished", count: 1 });
  });

  it("reports a pending seal and the error of a failed one", () => {
    const base = { files: [], ids: [] };
    expect(summary([entry("a", part("1-001"))], { [KEY]: { ...base, phase: "pending" } }).state).toBe("pending");
    expect(summary([entry("a", part("1-001"))], { [KEY]: { ...base, phase: "failed", error: "boom" } })).toMatchObject({ state: "open", error: "boom" });
  });
});

describe("clearableIds", () => {
  it("keeps entries of unsealed exports and unfinished downloads with unknown names", () => {
    const transfers = [entry("a", part("1-001")), entry("b", part("1-002"), { phase: "failed" }), entry("x", "download", { phase: "failed" }), entry("y", "photo.jpg"), entry("z", "download", { phase: "copying" })];
    expect(clearableIds(transfers, {})).toEqual(["y"]);
  });

  it("releases an unfinished download with an unknown name while no export is listed", () => {
    expect(clearableIds([entry("x", "download", { phase: "failed" }), entry("z", "download", { phase: "copying" })], {})).toEqual(["x"]);
  });

  it("releases the entries of a sealed export", () => {
    expect(clearableIds([entry("a", part("1-001"))], { [KEY]: { phase: "sealed", files: [{ name: part("1-001"), size: 10 }], ids: ["a"] } })).toEqual(["a"]);
  });
});

describe("TransferStore seals", () => {
  const table = (...entries: Transfer[]) => ({ [TRANSFERS_KEY]: Object.fromEntries(entries.map((item) => [item.id, item])) });

  function seals(fake: Record<string, unknown>): Seals {
    return (fake[SEALS_KEY] ?? {}) as Seals;
  }

  function sealStore(initial: Record<string, unknown>) {
    const fake = fakeExt(initial);
    return { fake, store: new TransferStore(fake.api.storage.local) };
  }

  it("begins a seal once and records the outcome", async () => {
    const { fake, store } = sealStore(table(entry("a", part("1-001"))));
    const [first, second] = await Promise.all([store.beginSeal(KEY, 1), store.beginSeal(KEY, 1)]);
    const snapshot = { files: [{ name: part("1-001"), size: 10 }], ids: ["a"] };
    expect(first).toEqual({ snapshot });
    expect(second).toBeUndefined();
    expect(seals(fake.store)[KEY]?.phase).toBe("pending");
    await store.finishSeal(KEY, snapshot);
    expect(seals(fake.store)[KEY]).toEqual({ phase: "sealed", ...snapshot });
    expect(await store.beginSeal(KEY, 1)).toBeUndefined();
  });

  it("allows a retry after a failed seal and keeps the earlier files", async () => {
    const files = [{ name: part("1-001"), size: 10 }];
    const { fake, store } = sealStore({ ...table(entry("b", part("1-001"))), [SEALS_KEY]: { [KEY]: { phase: "sealed", files, ids: ["a"] } } });
    await store.beginSeal(KEY, 1);
    await store.failSeal(KEY, "boom");
    expect(seals(fake.store)[KEY]).toMatchObject({ phase: "failed", error: "boom", files });
    expect(await store.beginSeal(KEY, 1)).toHaveProperty("snapshot");
  });

  it("refuses to seal a blocked or unknown export", async () => {
    const { fake, store } = sealStore(table(entry("a", part("1-001"), { phase: "failed" })));
    expect(await store.beginSeal(KEY, 0)).toEqual({ refusal: { kind: "unfinished", count: 1 } });
    expect(await store.beginSeal("20200101T000000Z", 1)).toBeUndefined();
    expect(seals(fake.store)).toEqual({});
  });

  it.each([0, 1, 3, Number.NaN])("refuses to seal when %s files are listed and 2 are copied", async (listed) => {
    const { fake, store } = sealStore(table(entry("a", part("1-001")), entry("b", part("1-002"))));
    expect(await store.beginSeal(KEY, listed)).toEqual({ refusal: { kind: "count", listed, copied: 2 } });
    expect(seals(fake.store)).toEqual({});
  });

  it("fails a seal left pending by a restart", async () => {
    const { fake, store } = sealStore({ [SEALS_KEY]: { [KEY]: { phase: "pending", files: [], ids: [] } } });
    await store.markInterrupted();
    expect(seals(fake.store)[KEY]).toMatchObject({ phase: "failed", error: SEAL_INTERRUPTED_MESSAGE });
  });

  it("clearFinished keeps what sealing depends on", async () => {
    const { fake, store } = sealStore(table(entry("a", part("1-001")), entry("x", "download", { phase: "failed" }), entry("y", "photo.jpg")));
    await store.clearFinished();
    expect(Object.keys(fake.store[TRANSFERS_KEY] as object).sort()).toEqual(["a", "x"]);
  });

  it("dismisses only an unfinished download with an unknown name", async () => {
    const { fake, store } = sealStore(table(entry("a", part("1-001"), { phase: "failed" }), entry("x", "download", { phase: "failed" }), entry("z", "download", { phase: "copying" })));
    for (const id of ["a", "x", "z", "missing"]) {
      await store.dismiss(id);
    }
    expect(Object.keys(fake.store[TRANSFERS_KEY] as object).sort()).toEqual(["a", "z"]);
  });

  it("removes the finished entries of one export", async () => {
    const { fake, store } = sealStore(table(entry("a", part("1-001")), entry("b", part("1-002"), { phase: "copying" }), entry("c", "takeout-20261015T032157Z-1-001.zip")));
    await store.removeExport(KEY);
    expect(Object.keys(fake.store[TRANSFERS_KEY] as object).sort()).toEqual(["b", "c"]);
  });
});

describe("export destination", () => {
  const here = "acct/takeout";
  const there = "acct/old";
  const at = (id: string, index: string, destination?: string, overrides: Partial<Transfer> = {}): Transfer => entry(id, part(index), { ...(destination && { destination }), ...overrides });
  const blocker = (transfers: Transfer[], current: string | undefined, seals: Seals = {}) => summarizeExports(transfers, seals, current)[0]!.blocker;

  it("allows files in the current container and files with no recorded one", () => {
    expect(blocker([at("a", "1-001", here), at("b", "1-002")], here)).toBeUndefined();
    expect(blocker([at("a", "1-001")], here)).toBeUndefined();
  });

  it("blocks files that went to another container or to several", () => {
    expect(blocker([at("a", "1-001", there)], here)).toEqual({ kind: "destination", destinations: [there] });
    expect(blocker([at("a", "1-001", there), at("b", "1-002", here)], here)).toEqual({ kind: "destination", destinations: [there, here] });
    expect(blocker([at("a", "1-001", there), at("b", "1-002", here)], undefined)).toEqual({ kind: "destination", destinations: [there, here] });
  });

  it("judges each file by its latest copy", () => {
    expect(blocker([at("a", "1-001", there, { startedAt: 1 }), at("b", "1-001", here, { startedAt: 2 })], here)).toBeUndefined();
  });

  it("applies the container of an earlier seal to the files it still supplies", () => {
    const seals: Seals = {
      [KEY]: {
        phase: "sealed",
        files: [
          { name: part("1-001"), size: 10 },
          { name: part("1-002"), size: 10 },
        ],
        ids: [],
        destination: there,
      },
    };
    expect(blocker([at("c", "1-002", here)], here, seals)).toEqual({ kind: "destination", destinations: [there, here] });
  });

  it("records the destination on the transfer and the seal", async () => {
    const fake = fakeExt();
    const store = new TransferStore(fake.api.storage.local, () => 1);
    await store.create("a", part("1-001"), here);
    await store.finish("a", "done", { bytesTotal: 10 });
    expect(await store.beginSeal(KEY, 1, there)).toEqual({ refusal: { kind: "destination", destinations: [here] } });
    const start = await store.beginSeal(KEY, 1, here);
    await store.finishSeal(KEY, (start as { snapshot: SealSnapshot }).snapshot);
    expect((fake.store[TRANSFERS_KEY] as Record<string, Transfer>)["a"]?.destination).toBe(here);
    expect((fake.store[SEALS_KEY] as Seals)[KEY]?.destination).toBe(here);
  });
});

describe("a stored seal error", () => {
  const failed = { phase: "failed", error: "The count entered was 2.", files: [], ids: [] };

  async function finishing(name: string) {
    const fake = fakeExt({ [TRANSFERS_KEY]: { b: entry("b", "download", { phase: "copying" }) }, [SEALS_KEY]: { [KEY]: failed } });
    await new TransferStore(fake.api.storage.local).finish("b", "done", { name, bytesTotal: 1 });
    return (fake.store[SEALS_KEY] as Seals)[KEY]!;
  }

  it("is cleared when a file of the export finishes", async () => {
    expect((await finishing(part("1-002"))).error).toBeUndefined();
  });

  it("stays when a file of another export finishes", async () => {
    expect((await finishing("takeout-20261015T032157Z-1-001.zip")).error).toBe(failed.error);
  });
});

describe("failPendingSeals", () => {
  it("fails only the seals left pending", async () => {
    const sealed = { phase: "sealed", files: [], ids: [] };
    const fake = fakeExt({ [SEALS_KEY]: { [KEY]: { phase: "pending", files: [], ids: [] }, other: sealed } });
    await new TransferStore(fake.api.storage.local).failPendingSeals();
    expect(fake.store[SEALS_KEY]).toEqual({ [KEY]: { phase: "failed", error: SEAL_INTERRUPTED_MESSAGE, files: [], ids: [] }, other: sealed });
  });
});

describe("removeExport", () => {
  const other = "20261015T032157Z";
  const files = [
    { name: part("1-001"), size: 10 },
    { name: part("1-002"), size: 20 },
  ];

  async function remove(seal: Seals[string]) {
    const fake = fakeExt({ [TRANSFERS_KEY]: { c: entry("c", part("1-002"), { phase: "failed" }) }, [SEALS_KEY]: { [KEY]: seal, [other]: seal } });
    await new TransferStore(fake.api.storage.local).removeExport(KEY);
    expect(fake.store[TRANSFERS_KEY]).toEqual({});
    return fake.store[SEALS_KEY] as Seals;
  }

  it.each(["sealed", "failed"] as const)("keeps the files of a %s record, without its error", async (phase) => {
    const seals = await remove({ phase, files, ids: ["a", "b"], destination: "acct/box", ...(phase === "failed" && { error: "boom" }) });
    expect(seals[KEY]).toEqual({ phase: "sealed", files, ids: ["a", "b"], destination: "acct/box" });
    expect(Object.keys(seals)).toEqual([KEY, other]);
  });

  it("drops a record that never listed a file", async () => {
    expect(Object.keys(await remove({ phase: "failed", files: [], ids: [], error: "boom" }))).toEqual([other]);
  });

  it.each([
    ["acct/new", false],
    ["acct/box", true],
    [undefined, true],
  ])("with %s in settings, keeps a record made in acct/box: %s", async (current, kept) => {
    const fake = fakeExt({ [TRANSFERS_KEY]: { c: entry("c", part("1-002"), { destination: "acct/new" }) }, [SEALS_KEY]: { [KEY]: { phase: "sealed", files, ids: ["a"], destination: "acct/box" } } });
    await new TransferStore(fake.api.storage.local).removeExport(KEY, current);
    expect(KEY in (fake.store[SEALS_KEY] as Seals)).toBe(kept);
  });

  it("lists nothing for a kept record, and every sealed file once a file is downloaded again", async () => {
    const seals = await remove({ phase: "sealed", files, ids: ["a", "b"] });
    expect(summarizeExports([], seals)).toEqual([]);
    expect(summary([entry("d", part("1-001"), { bytesTotal: 15 })], seals)).toMatchObject({ state: "open", blocker: undefined, fileCount: 2, totalBytes: 35 });
  });
});
