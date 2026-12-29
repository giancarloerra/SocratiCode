// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited
import { beforeEach, describe, expect, it, vi } from "vitest";

const { deletePoints, deleteCollection, getCollections, getCollection, scroll } = vi.hoisted(() => ({
  scroll: vi.fn(), deletePoints: vi.fn(), deleteCollection: vi.fn(), getCollections: vi.fn(), getCollection: vi.fn(),
}));

vi.mock("@qdrant/js-client-rest", () => ({
  QdrantClient: class {
    scroll = scroll;
    delete = deletePoints;
    deleteCollection = deleteCollection;
    getCollections = getCollections;
    getCollection = getCollection;
    async createPayloadIndex() { return { status: "completed" }; }
    async setPayload() { return { status: "completed" }; }
  },
}));
vi.mock("../../src/services/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { symgraphMetaCollectionName } from "../../src/config.js";
import {
  deleteCollection as deleteCodeCollection, deleteContextMetadata, deleteFileChunks, deleteGraphData, deleteProjectMetadata,
  type ProjectReclamationEntry, pruneSupersededFileChunks, removeProjectReclamationEntry,
} from "../../src/services/qdrant.js";
import { deleteSymbolGraphData } from "../../src/services/symbol-graph-store.js";

describe("direct index removal", () => {
  const lock = { projectId: "one", assertHeld: vi.fn(), isCompromised: () => false, release: async () => {} };
  const failure = Object.assign(new Error("Service unavailable"), { status: 503 });
  beforeEach(() => {
    getCollections.mockReset().mockResolvedValue({ collections: [{ name: symgraphMetaCollectionName("one") }, { name: "socraticode_metadata" }] });
    deleteCollection.mockReset().mockResolvedValue(true);
    deletePoints.mockReset().mockResolvedValue({ status: "completed" });
  });

  it.each([deleteCodeCollection, deleteSymbolGraphData])("propagates $name errors only for direct removal", async remove => {
    deleteCollection.mockRejectedValue(failure);
    await expect(remove("one", lock)).rejects.toMatchObject({ cause: failure });
    await expect(remove("one")).resolves.toBeUndefined();
  });

  it.each([deleteProjectMetadata, deleteGraphData, deleteContextMetadata])("waits for $name and reports a failed deletion", async remove => {
    deletePoints.mockRejectedValueOnce(failure);
    await expect(remove("one", lock)).rejects.toMatchObject({ cause: failure });
    await remove("one", lock);
    expect(deletePoints).toHaveBeenLastCalledWith("socraticode_metadata", expect.objectContaining({ wait: true }));
    deletePoints.mockRejectedValueOnce(failure);
    await expect(remove("one")).resolves.toBeUndefined();
    expect(deletePoints).toHaveBeenCalledTimes(3);
    expect(deletePoints.mock.calls.at(-1)?.[1]).not.toHaveProperty("wait");
  });

  it("accepts already absent collections but rejects a pending metadata delete", async () => {
    deleteCollection.mockResolvedValueOnce(false);
    await deleteCodeCollection("one", lock);
    deletePoints.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { status: 404 }));
    await expect(deleteProjectMetadata("one", lock)).rejects.toThrow(/404/);
    getCollections.mockResolvedValue({ collections: [] });
    deletePoints.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { status: 404 }));
    await deleteProjectMetadata("one", lock);
    deletePoints.mockResolvedValueOnce({ status: "wait_timeout" });
    await expect(deleteProjectMetadata("one", lock)).rejects.toThrow(/wait_timeout/);
  });
});

describe("file deletion completion", () => {
  beforeEach(() => {
    deletePoints.mockReset().mockResolvedValue({ status: "completed" });
    getCollection.mockReset().mockResolvedValue({ config: {} });
  });

  it("reports cancellation when the pending repair configuration read fails after losing ownership", async () => {
    let ownsLock = true;
    scroll.mockReset().mockResolvedValue({ points: [{ id: "old" }], next_page_offset: null });
    getCollection.mockImplementation(async () => {
      ownsLock = false;
      throw new Error("connection lost during configuration request");
    });
    await expect(pruneSupersededFileChunks("codebase_fixture", "file.ts", new Set(), () => ownsLock, async () => {})).resolves.toBe(false);
    expect(getCollection).toHaveBeenCalledTimes(1);
    expect(deletePoints).not.toHaveBeenCalled();
  });

  it("retries a transient repair configuration failure while ownership is retained", async () => {
    scroll.mockReset().mockResolvedValue({ points: [], next_page_offset: null })
      .mockResolvedValueOnce({ points: [{ id: "old" }], next_page_offset: null });
    getCollection.mockRejectedValueOnce(new Error("temporary configuration read failure"));
    await expect(pruneSupersededFileChunks("codebase_fixture", "file.ts", new Set(), () => true, async () => {})).resolves.toBe(true);
    expect(getCollection).toHaveBeenCalledTimes(2);
    expect(deletePoints).toHaveBeenCalledTimes(1);
  });

  it.each(["following page", "retry"] as const)("requests no prune %s after cancellation", async phase => {
    let active = true;
    scroll.mockReset().mockImplementation(async () => {
      if (phase === "retry" || scroll.mock.calls.length > 1) {
        active = false;
        throw new Error("scroll unavailable");
      }
      return { points: [{ id: "old" }], next_page_offset: "next" };
    });
    deletePoints.mockImplementationOnce(async () => {
      active = false;
      return { status: "completed" };
    });
    await expect(pruneSupersededFileChunks("codebase_fixture", "file.ts", new Set(["current"]), () => active, async () => {})).resolves.toBe(false);
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("preserves the existing request when completion is not requested", async () => {
    await expect(deleteFileChunks("codebase_fixture", "removed.ts")).resolves.toBeUndefined();
    expect(deletePoints).toHaveBeenCalledWith("codebase_fixture", {
      filter: { must: [{ key: "relativePath", match: { value: "removed.ts" } }] },
    });
  });

  it("requires applied deletion when a Git refresh needs a synchronized result", async () => {
    await deleteFileChunks("codebase_fixture", "removed.ts", true);
    expect(deletePoints).toHaveBeenCalledWith("codebase_fixture", {
      filter: { must: [{ key: "relativePath", match: { value: "removed.ts" } }] },
      wait: true,
    });
  });

  it("checks ownership again before retrying a failed deletion", async () => {
    let ownsLock = true;
    deletePoints.mockImplementationOnce(async () => {
      ownsLock = false;
      throw new Error("connection closed");
    });
    await expect(deleteFileChunks("codebase_fixture", "removed.ts", true, () => ownsLock)).resolves.toBe(false);
    expect(deletePoints).toHaveBeenCalledTimes(1);
  });

  it("verifies the checkout again before a network retry and propagates a changed root immediately", async () => {
    const verifyRoot = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("checkout changed"));
    deletePoints.mockRejectedValueOnce(new Error("connection closed"));
    await expect(deleteFileChunks("codebase_fixture", "removed.ts", true, () => true, verifyRoot)).rejects.toThrow("checkout changed");
    expect(verifyRoot).toHaveBeenCalledTimes(2);
    expect(deletePoints).toHaveBeenCalledTimes(1);
  });

  it("stops a guarded deletion if ownership is lost on the last transport attempt", async () => {
    let ownsLock = true;
    let attempts = 0;
    deletePoints.mockImplementation(async () => {
      if (++attempts === 3) ownsLock = false;
      throw new Error("connection closed");
    });
    await expect(deleteFileChunks("codebase_fixture", "removed.ts", true, () => ownsLock)).resolves.toBe(false);
    expect(attempts).toBe(3);
  });

  it("propagates a failed completion request instead of reporting deletion success", async () => {
    deletePoints.mockRejectedValue(new Error("Qdrant deletion could not complete"));
    await expect(deleteFileChunks("codebase_fixture", "removed.ts", true)).rejects.toThrow("Qdrant deletion could not complete");
  });
});

describe("automatic cleanup keeps ownership until resource deletion is verified", () => {
  const entry: ProjectReclamationEntry = {
    identity: "fixture", projectPath: null, canonicalPath: null, pathState: "unknown/inaccessible",
    resourceCollections: ["codebase_fixture"], inProgress: false, possibleSuperseded: false,
    requiresManualInspection: false, manualInspectionReasons: [], confirmationToken: "synthetic",
    metadataRecords: [{ pointId: 1, collectionName: "codebase_fixture", projectPath: null, indexingStatus: "completed", lastIndexedAt: null, lastBuiltAt: null, builtByVersion: null }],
  };
  beforeEach(() => {
    deletePoints.mockReset().mockResolvedValue({ status: "completed" });
    deleteCollection.mockReset().mockResolvedValue(true);
    getCollections.mockReset().mockResolvedValue({ collections: [] });
  });
  it("retains metadata after a real deletion error or a success response with a leftover collection", async () => {
    deleteCollection.mockRejectedValueOnce(new Error("synthetic delete failure"));
    expect((await removeProjectReclamationEntry(entry, () => true, true)).map((result) => result.outcome)).toEqual(["failed", "skipped"]);
    expect(deletePoints).not.toHaveBeenCalled();
    getCollections.mockResolvedValue({ collections: [{ name: "codebase_fixture" }] });
    const result = await removeProjectReclamationEntry(entry, () => true, true);
    expect(result[0]).toMatchObject({ outcome: "failed", error: "the collection is still stored after deletion" });
    expect(deletePoints).not.toHaveBeenCalled();
  });
  it("deletes metadata only after collections are verified absent, and refuses withdrawn authorization", async () => {
    expect((await removeProjectReclamationEntry(entry, () => true, true)).map((result) => result.outcome)).toEqual(["deleted", "deleted"]);
    deleteCollection.mockClear(); deletePoints.mockClear();
    expect((await removeProjectReclamationEntry(entry, async () => false, true)).map((result) => result.outcome)).toEqual(["skipped", "skipped"]);
    expect(deleteCollection).not.toHaveBeenCalled();
    expect(deletePoints).not.toHaveBeenCalled();
  });
  it("reports the verification failure for each resource and retains ownership metadata", async () => {
    getCollections.mockRejectedValueOnce(new Error("synthetic verification connection failure"));
    const result = await removeProjectReclamationEntry(entry, () => true, true);
    expect(result.map((outcome) => outcome.outcome)).toEqual(["failed", "skipped"]);
    expect(result.every((outcome) => outcome.error?.includes("synthetic verification connection failure"))).toBe(true);
    expect(deletePoints).not.toHaveBeenCalled();
  });
});
