// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  getCollections: vi.fn(),
  createPayloadIndex: vi.fn(),
  getCollection: vi.fn(),
  retrieve: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("@qdrant/js-client-rest", () => ({
  QdrantClient: class {
    getCollections = client.getCollections;
    createPayloadIndex = client.createPayloadIndex;
    getCollection = client.getCollection;
    retrieve = client.retrieve;
    upsert = client.upsert;
  },
}));

vi.mock("../../src/services/qdrant-client-compat.js", () => ({
  ensureQdrantClientCompatibility: vi.fn(),
}));

vi.mock("../../src/services/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { requestedIndexProfile } from "../../src/services/index-profile.js";
import { logger } from "../../src/services/logger.js";
import {
  loadGraphInputs,
  loadIndexingStatus,
  loadProjectHashes,
  saveContextMetadata,
  saveGraphData,
  saveProjectMetadata,
} from "../../src/services/qdrant.js";

function transportError(code: string): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code }) });
}

function saveProject(ownsLock?: () => boolean): Promise<void> {
  return saveProjectMetadata(
    "codebase_x", "/project", 1, 1, new Map([["a.ts", "hash"]]), "in-progress", requestedIndexProfile("code"), ownsLock,
  );
}

const PROJECT_WRITE_ERROR = "saveProjectMetadata(collName=codebase_x) failed: fetch failed: other side closed [UND_ERR_SOCKET]";

const SAVES: Array<[name: string, attempts: number, save: () => Promise<void>]> = [
  ["saveProjectMetadata", 2, () => saveProject()],
  ["saveGraphData", 1, () => saveGraphData("codegraph_x", "/project", { nodes: [], edges: [] }, {} as never)],
  ["saveContextMetadata", 1, () => saveContextMetadata("context_x", "/project", [], requestedIndexProfile("context"))],
];

const STORED = [{ payload: { fileHashes: '{"a.ts":"hash"}', indexingStatus: "in-progress", graphInputs: "{}" } }];

const LOADS: Array<[string, () => Promise<unknown>, unknown]> = [
  ["loadProjectHashes", () => loadProjectHashes("codebase_x"), new Map([["a.ts", "hash"]])],
  ["loadIndexingStatus", () => loadIndexingStatus("codebase_x"), "in-progress"],
  ["loadGraphInputs", () => loadGraphInputs("codegraph_x"), { status: "stored", value: "{}" }],
];

describe("metadata requests on a connection Qdrant already closed", () => {
  beforeEach(() => {
    client.getCollections.mockReset().mockResolvedValue({ collections: [{ name: "socraticode_metadata" }] });
    client.createPayloadIndex.mockReset().mockResolvedValue(true);
    client.getCollection.mockReset().mockResolvedValue({ points_count: 0, status: "green" });
    client.retrieve.mockReset().mockResolvedValue(STORED);
    client.upsert.mockReset().mockResolvedValue({ status: "completed" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["UND_ERR_SOCKET", "EPIPE", "ECONNRESET"])("repeats the identical project write after %s when the collection exists but is empty", async (code) => {
    client.upsert.mockRejectedValueOnce(transportError(code));
    await saveProject(() => true);
    expect(client.upsert).toHaveBeenCalledTimes(2);
    expect(client.upsert.mock.calls[1]).toEqual(client.upsert.mock.calls[0]);
  });

  it.each(LOADS)("%s repeats the read", async (_name, load, expected) => {
    client.retrieve.mockRejectedValueOnce(transportError("UND_ERR_SOCKET"));
    expect(await load()).toEqual(expected);
    expect(client.retrieve).toHaveBeenCalledTimes(2);
  });

  it("fails without repeating the project write or looking up the collection when the lock is lost during the write", async () => {
    let ownsLock = true;
    client.upsert.mockImplementationOnce(async () => {
      ownsLock = false;
      throw transportError("UND_ERR_SOCKET");
    });
    await expect(saveProject(() => ownsLock)).rejects.toThrow(PROJECT_WRITE_ERROR);
    expect(client.getCollection).not.toHaveBeenCalled();
    expect(client.upsert).toHaveBeenCalledTimes(1);
  });

  it("fails without repeating the project write when the lock is lost during the collection lookup", async () => {
    let ownsLock = true;
    client.upsert.mockRejectedValueOnce(transportError("UND_ERR_SOCKET"));
    client.getCollection.mockImplementationOnce(async () => {
      ownsLock = false;
      return { points_count: 1, status: "green" };
    });
    await expect(saveProject(() => ownsLock)).rejects.toThrow(PROJECT_WRITE_ERROR);
    expect(client.upsert).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is gone", 404, PROJECT_WRITE_ERROR],
    ["cannot be looked up", 500, "getCollectionInfo(collection=codebase_x) failed [status 500]: lookup failed"],
  ])("fails without repeating the project write when the collection %s", async (_case, status, message) => {
    client.upsert.mockRejectedValueOnce(transportError("UND_ERR_SOCKET"));
    client.getCollection.mockRejectedValueOnce(Object.assign(new Error("lookup failed"), { status }));
    await expect(saveProject(() => true)).rejects.toThrow(message);
    expect(client.upsert).toHaveBeenCalledTimes(1);
  });

  it.each(SAVES)("%s names itself and the socket error after %i failed attempt(s)", async (name, attempts, save) => {
    client.upsert.mockRejectedValue(transportError("UND_ERR_SOCKET"));
    await expect(save()).rejects.toThrow(
      new RegExp(`^${name}\\(.*\\) failed: fetch failed: other side closed \\[UND_ERR_SOCKET\\]$`),
    );
    expect(client.upsert).toHaveBeenCalledTimes(attempts);
  });

  it("loadIndexingStatus names itself and the socket error when the second attempt fails", async () => {
    client.retrieve.mockRejectedValue(transportError("UND_ERR_SOCKET"));
    await expect(loadIndexingStatus("codebase_x")).rejects.toThrow(
      "loadIndexingStatus(collName=codebase_x) failed: fetch failed: other side closed [UND_ERR_SOCKET]",
    );
    expect(client.retrieve).toHaveBeenCalledTimes(2);
  });

  it.each(SAVES)("%s names itself and the socket error when its ownership read fails", async (name, _attempts, save) => {
    vi.stubEnv("SOCRATICODE_AUTO_CLEANUP", "local");
    client.retrieve.mockRejectedValue(transportError("UND_ERR_SOCKET"));
    await expect(save()).rejects.toThrow(
      new RegExp(`^${name}\\(.*\\) failed: fetch failed: other side closed \\[UND_ERR_SOCKET\\]$`),
    );
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.stringContaining("retrying once"),
      { operation: name, code: "UND_ERR_SOCKET" },
    );
  });

  it("loadGraphInputs reports the socket error when the second attempt fails", async () => {
    client.retrieve.mockRejectedValue(transportError("UND_ERR_SOCKET"));
    expect(await loadGraphInputs("codegraph_x")).toEqual({
      status: "failed",
      error: "fetch failed: other side closed [UND_ERR_SOCKET]",
    });
  });

  it("logs the calling operation and the socket error code when it retries", async () => {
    client.retrieve.mockRejectedValueOnce(transportError("EPIPE"));
    await loadIndexingStatus("codebase_x");
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.stringContaining("retrying once"),
      { operation: "loadIndexingStatus", code: "EPIPE" },
    );
  });

  it.each([
    ["an HTTP error", Object.assign(new Error("Internal Server Error"), { status: 500 })],
    ["a bare fetch failed", new TypeError("fetch failed")],
  ])("attempts the write and the read once on %s", async (_name, error) => {
    client.upsert.mockRejectedValue(error);
    await expect(saveProject()).rejects.toThrow(error.message);
    expect(client.upsert).toHaveBeenCalledTimes(1);

    client.retrieve.mockRejectedValue(error);
    await expect(loadProjectHashes("codebase_x")).rejects.toThrow(error.message);
    expect(client.retrieve).toHaveBeenCalledTimes(1);
  });
});
