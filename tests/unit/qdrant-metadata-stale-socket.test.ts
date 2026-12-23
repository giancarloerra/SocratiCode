// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  getCollections: vi.fn(),
  createPayloadIndex: vi.fn(),
  retrieve: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("@qdrant/js-client-rest", () => ({
  QdrantClient: class {
    getCollections = client.getCollections;
    createPayloadIndex = client.createPayloadIndex;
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

const SAVES: Array<[string, () => Promise<void>]> = [
  ["saveProjectMetadata", () => saveProject()],
  ["saveGraphData", () => saveGraphData("codegraph_x", "/project", { nodes: [], edges: [] }, {} as never)],
  ["saveContextMetadata", () => saveContextMetadata("context_x", "/project", [], requestedIndexProfile("context"))],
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
    client.retrieve.mockReset().mockResolvedValue(STORED);
    client.upsert.mockReset().mockResolvedValue({ status: "completed" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["UND_ERR_SOCKET", "EPIPE", "ECONNRESET"])("sends the project write once more after %s", async (code) => {
    client.upsert.mockRejectedValueOnce(transportError(code));
    await saveProject(() => true);
    expect(client.upsert).toHaveBeenCalledTimes(2);
  });

  it.each(SAVES)("%s repeats the identical upsert", async (_name, save) => {
    client.upsert.mockRejectedValueOnce(transportError("UND_ERR_SOCKET"));
    await save();
    expect(client.upsert).toHaveBeenCalledTimes(2);
    expect(client.upsert.mock.calls[1]).toEqual(client.upsert.mock.calls[0]);
  });

  it.each(LOADS)("%s repeats the read", async (_name, load, expected) => {
    client.retrieve.mockRejectedValueOnce(transportError("UND_ERR_SOCKET"));
    expect(await load()).toEqual(expected);
    expect(client.retrieve).toHaveBeenCalledTimes(2);
  });

  it("does not repeat the project write once the lock is lost", async () => {
    let ownsLock = true;
    client.upsert.mockImplementationOnce(async () => {
      ownsLock = false;
      throw transportError("UND_ERR_SOCKET");
    });
    await saveProject(() => ownsLock);
    expect(client.upsert).toHaveBeenCalledTimes(1);
  });

  it.each(SAVES)("%s names itself and the socket error when the second attempt fails", async (name, save) => {
    client.upsert.mockRejectedValue(transportError("UND_ERR_SOCKET"));
    await expect(save()).rejects.toThrow(
      new RegExp(`^${name}\\(.*\\) failed: fetch failed: other side closed \\[UND_ERR_SOCKET\\]$`),
    );
    expect(client.upsert).toHaveBeenCalledTimes(2);
  });

  it("loadIndexingStatus names itself and the socket error when the second attempt fails", async () => {
    client.retrieve.mockRejectedValue(transportError("UND_ERR_SOCKET"));
    await expect(loadIndexingStatus("codebase_x")).rejects.toThrow(
      "loadIndexingStatus(collName=codebase_x) failed: fetch failed: other side closed [UND_ERR_SOCKET]",
    );
    expect(client.retrieve).toHaveBeenCalledTimes(2);
  });

  it.each(SAVES)("%s names itself and the socket error when its ownership read fails", async (name, save) => {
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
