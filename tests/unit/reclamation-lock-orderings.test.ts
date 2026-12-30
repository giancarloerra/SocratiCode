// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited

/**
 * The race between a writer and reclamation is settled by the lock, not by
 * inference. Real lock files, real barrier; only the store and the file
 * watcher are stood in for. Two orders: reclamation holds the writer's lock
 * before the writer asks, and the writer holds it before reclamation asks.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("proper-lockfile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("proper-lockfile")>();
  return { default: { ...actual.default, lock: vi.fn(actual.default.lock) } };
});

vi.mock("../../src/services/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@parcel/watcher", () => ({
  default: { subscribe: vi.fn(async () => ({ unsubscribe: vi.fn(async () => {}) })) },
}));

/** Runs at each read of the store inside the writer's lock; an error aborts the writer, null lets it go on. */
let onStoreTouch: (() => Promise<Error | null>) | null = null;
const storeWrites = vi.fn();
async function touchStore(): Promise<null> {
  if (onStoreTouch) {
    const abort = await onStoreTouch();
    if (abort) {
      onStoreTouch = null;
      throw abort;
    }
  }
  return null;
}

/** The collection-state read, replaceable per test so an update can be told the store is empty. */
const collectionInfo = vi.fn(async (..._args: unknown[]): Promise<null> => touchStore());
const symbolCollections = vi.fn(async (): Promise<{ collections: { name: string }[] }> => ({ collections: [] }));

vi.mock("../../src/services/qdrant.js", () => ({
  getClient: () => ({ getCollections: symbolCollections, deleteCollection: storeWrites }),
  getCollectionInfo: (...args: unknown[]) => collectionInfo(...args),
  ensureCollection: (..._args: unknown[]) => touchStore(),
  loadProjectEffectiveProfile: (..._args: unknown[]) => touchStore(),
  getProjectMetadata: (..._args: unknown[]) => touchStore(),
  loadProjectHashes: (..._args: unknown[]) => touchStore(),
  loadGraphData: vi.fn(async () => null),
  loadGraphInputs: vi.fn(async () => ({ status: "absent" })),
  loadContextIndexMetadata: vi.fn(async () => null),
  upsertChunks: (...args: unknown[]) => storeWrites(...args),
  upsertPreEmbeddedChunks: (...args: unknown[]) => storeWrites(...args),
  getProjectReclamationInventory: async () => ({
    entries: [{ identity, confirmationToken: "token", projectPath: project, resourceCollections: [], metadataRecords: [], manualInspectionReasons: [] }],
    unrecognisedMetadata: [], unattributedCollections: [],
  }),
  removeProjectReclamationEntry: () => storeWrites(),
  deleteFileChunks: (...args: unknown[]) => storeWrites(...args),
  saveProjectMetadata: (...args: unknown[]) => storeWrites(...args),
  deleteCollection: (...args: unknown[]) => storeWrites(...args),
  deleteProjectMetadata: (...args: unknown[]) => storeWrites(...args),
  deleteGraphData: (...args: unknown[]) => storeWrites(...args),
  deleteContextMetadata: (...args: unknown[]) => storeWrites(...args),
}));

import {
  collectionName, contextCollectionName, graphCollectionName, projectIdFromPath,
  symgraphFileCollectionName, symgraphMetaCollectionName,
} from "../../src/config.js";
import { indexProject, removeProjectIndex, updateProjectIndex } from "../../src/services/indexer.js";
import { acquireIdentityLock, getLockHolderPid, holdsIdentityLock, releaseAllLocks, releaseIdentityLock } from "../../src/services/lock.js";
import {
  acquireReclamationBarrier,
  isReclamationBarrierHeld,
  resetReclamationBarriers,
} from "../../src/services/reclamation-barrier.js";
import { cachedSymbolGraphGeneration, resetSymbolGraphCacheRegistry, SymbolGraphCache, setSymbolGraphCache } from "../../src/services/symbol-graph-cache.js";
import { startWatching, stopWatching } from "../../src/services/watcher.js";

const LOCK_DIR = path.join(os.tmpdir(), "socraticode-locks");
let project: string;
let identity: string;

function lockFilesHeld(): string[] {
  return ["prune", "index", "watch", "graph", "context"].filter((operation) => holdsIdentityLock(identity, operation));
}

beforeEach(() => {
  // An ambient explicit id would replace the pinned one and the lock keys with it.
  vi.stubEnv("SOCRATICODE_PROJECT_ID", undefined);
  onStoreTouch = null;
  storeWrites.mockReset();
  collectionInfo.mockClear();
  vi.mocked(lockfile.lock).mockClear();
  resetReclamationBarriers();
  project = fs.mkdtempSync(path.join(os.tmpdir(), "socraticode-orderings-"));
  identity = `orderings-${path.basename(project).slice(-6)}`;
  fs.writeFileSync(path.join(project, ".socraticode.json"), JSON.stringify({ projectId: identity }));
  expect(projectIdFromPath(project)).toBe(identity);
});

afterEach(async () => {
  await stopWatching(project).catch(() => {});
  await releaseAllLocks();
  resetReclamationBarriers();
  resetSymbolGraphCacheRegistry();
  vi.unstubAllEnvs();
  fs.rmSync(project, { recursive: true, force: true });
  for (const operation of ["prune", "index", "watch", "graph", "context"]) {
    fs.rmSync(path.join(LOCK_DIR, `${identity}-${operation}`), { force: true });
  }
});

describe("direct index removal", () => {
  it("keeps the gate closed through cleanup without releasing a successor's index lock", async () => {
    const lose: Array<() => void> = [];
    for (const operation of ["prune", "index"]) {
      vi.mocked(lockfile.lock).mockImplementationOnce(async (file, options) => {
        expect(file.endsWith(`-${operation}`)).toBe(true);
        lose.push(() => options?.onCompromised?.(new Error("lost lock")));
        return async () => {};
      });
    }
    const barrier = await acquireReclamationBarrier(identity);
    if (!barrier) throw new Error("Expected to acquire the barrier");
    for (const compromise of lose) compromise();
    // A writer that passed its preflight before acquisition can now take the lost lock.
    expect(await acquireIdentityLock(identity, "index", undefined, identity, false)).toBe(true);
    const releasing = barrier.release();
    const blocked = isReclamationBarrierHeld(identity);
    await releasing;
    expect(blocked).toBe(true);
    expect(isReclamationBarrierHeld(identity)).toBe(false);
    expect(lockFilesHeld()).toEqual(["index"]);
  });

  it("drains an active removal on shutdown and refuses new deletions", async () => {
    // Shutdown is permanent for that server, so use a fresh module instance.
    vi.resetModules();
    const indexer = await import("../../src/services/indexer.js");
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    storeWrites.mockReturnValueOnce(blocked);
    const removal = indexer.removeProjectIndex(project);
    await vi.waitFor(() => expect(storeWrites).toHaveBeenCalledOnce());
    const drained = vi.fn();
    const shutdown = indexer.drainProjectRemovals().then(drained);
    try {
      await expect(indexer.removeProjectIndex(project)).rejects.toThrow("shutting down");
      expect(drained).not.toHaveBeenCalled();
    } finally {
      finish();
      await Promise.all([removal, shutdown]);
    }
    expect(drained).toHaveBeenCalledOnce();
  });

  it.each(["success", "failure"])("keeps locks until manual prune settles during shutdown (%s)", async outcome => {
    vi.resetModules();
    const { handleIndexTool } = await import("../../src/tools/index-tools.js");
    const { gracefulShutdown } = await import("../../src/services/startup.js");
    const args = { apply: true, identity, confirmationToken: "token", acknowledgeNoRemoteWriters: true };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    storeWrites.mockImplementationOnce(async () => {
      await pending;
      if (outcome === "failure") throw new Error("delete failed");
      return [];
    });
    const removal = handleIndexTool("codebase_prune", args);
    const expected = outcome === "failure"
      ? expect(removal).rejects.toThrow("delete failed")
      : expect(removal).resolves.toContain(identity);
    await vi.waitFor(() => expect(storeWrites).toHaveBeenCalledOnce());
    const stopped = vi.fn();
    const shutdown = gracefulShutdown("SIGTERM").then(stopped);
    try {
      await expect(handleIndexTool("codebase_prune", args)).rejects.toThrow(/shutting down/);
      expect(await handleIndexTool("codebase_prune", {})).toContain(identity);
      expect(await acquireIdentityLock(identity, "index", undefined, identity, false)).toBe(false);
      expect(stopped).not.toHaveBeenCalled();
    } finally {
      finish();
      await Promise.all([shutdown, expected]);
    }
    expect(await acquireIdentityLock(identity, "index", undefined, identity, false)).toBe(true);
  });

  it("releases the acquired lock if it cannot clear the previous PID", async () => {
    const file = path.join(LOCK_DIR, `${identity}-index`);
    expect(await acquireIdentityLock(identity, "index")).toBe(true);
    await releaseIdentityLock(identity, "index");
    const write = fs.writeFileSync;
    const fail = vi.spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
      if (target === file) throw new Error("PID file is read-only");
      return write(target, data, options);
    });
    try {
      expect(await acquireReclamationBarrier(identity)).toBeNull();
    } finally {
      fail.mockRestore();
    }
    expect(lockFilesHeld()).toEqual([]);
    expect(await acquireIdentityLock(identity, "index")).toBe(true);
  });

  it("never erases a successor's PID on normal release or shutdown", async () => {
    // A successor can reclaim a stale lock before the old holder's next heartbeat.
    for (const operation of ["index", "watch"]) {
      expect(await acquireIdentityLock(identity, operation)).toBe(true);
      fs.writeFileSync(path.join(LOCK_DIR, `${identity}-${operation}`), "12345\n");
    }
    await releaseIdentityLock(identity, "index");
    await releaseAllLocks();
    for (const operation of ["index", "watch"]) {
      expect(fs.readFileSync(path.join(LOCK_DIR, `${identity}-${operation}`), "utf8").trim()).toBe("12345");
      expect(await getLockHolderPid(project, operation)).toBeNull();
    }
  });

  it("does not expose a deletion as an indexer or watcher to older clients", async () => {
    for (const operation of ["index", "watch"]) {
      expect(await acquireIdentityLock(identity, operation)).toBe(true);
      await releaseIdentityLock(identity, operation);
    }
    const barrier = await acquireReclamationBarrier(identity);
    expect(barrier).not.toBeNull();
    try {
      for (const operation of ["index", "watch"]) {
        expect(holdsIdentityLock(identity, operation)).toBe(true);
        expect(fs.readFileSync(path.join(LOCK_DIR, `${identity}-${operation}`), "utf8").trim()).toBe("");
      }
    } finally {
      await barrier?.release();
    }
    expect(await acquireIdentityLock(identity, "index")).toBe(true);
    expect(fs.readFileSync(path.join(LOCK_DIR, `${identity}-index`), "utf8").trim()).toBe(String(process.pid));
  });

  it("leaves the collection and checkpoint alone when the writer has not stopped", async () => {
    expect(await acquireIdentityLock(identity, "index")).toBe(true);
    await expect(removeProjectIndex(project)).rejects.toThrow(/writer lock/);
    expect(storeWrites).not.toHaveBeenCalled();
    expect(lockFilesHeld()).toEqual(["index"]);
  });

  it("removes only the locked identity if the checkout changes during deletion", async () => {
    storeWrites.mockImplementationOnce(() => vi.stubEnv("SOCRATICODE_PROJECT_ID", "another-project"));
    await removeProjectIndex(project);
    expect(storeWrites.mock.calls.map(([name]) => name)).toEqual([
      collectionName(identity), collectionName(identity), graphCollectionName(identity),
      contextCollectionName(identity), contextCollectionName(identity),
    ]);
    expect(lockFilesHeld()).toEqual([]);
  });

  it("stops inside the symbol graph, including a closed-socket retry, on loss of the lock", async () => {
    const first = symgraphMetaCollectionName(identity);
    symbolCollections.mockResolvedValueOnce({ collections: [{ name: first }, { name: symgraphFileCollectionName(identity) }] });
    vi.mocked(lockfile.lock).mockImplementationOnce(async (_file, options) => {
      storeWrites.mockImplementation((name) => {
        if (name === first) {
          options?.onCompromised?.(new Error("lost lock"));
          throw Object.assign(new Error("connection closed"), { code: "ECONNRESET" });
        }
      });
      return async () => {};
    });
    await expect(removeProjectIndex(project)).rejects.toThrow(/lock.*lost/);
    expect(storeWrites.mock.calls.map(([name]) => name)).toEqual([
      collectionName(identity), collectionName(identity), graphCollectionName(identity), first,
    ]);
  });

  it("keeps the request failure and recovery guidance when removal loses its lock", async () => {
    const failure = new Error("metadata delete failed");
    vi.mocked(lockfile.lock).mockImplementationOnce(async (_file, options) => {
      storeWrites.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
        options?.onCompromised?.(new Error("lost lock"));
        throw failure;
      });
      return async () => {};
    });

    await expect(removeProjectIndex(project)).rejects.toMatchObject({
      projectId: identity,
      cause: failure,
      message: expect.stringMatching(/lock lost.*do not retry automatically.*metadata delete failed/i),
    });
    expect(storeWrites).toHaveBeenCalledTimes(2);
    expect(lockFilesHeld()).toEqual([]);
  });

  it.each([
    { generation: "original", replace: false },
    { generation: undefined, replace: false },
    { generation: "original", replace: true },
  ])("retires only the interrupted symbol graph ($generation, replacement: $replace)", async ({ generation, replace }) => {
    const meta = {
      projectId: identity, generation, schemaVersion: generation ? 2 as const : 1 as const, builtAt: 1,
      symbolCount: 1, edgeCount: 0, fileCount: 1, unresolvedEdgePct: 0,
    };
    setSymbolGraphCache(new SymbolGraphCache(identity, meta));
    expect(cachedSymbolGraphGeneration(identity)).toBeDefined();
    const first = symgraphMetaCollectionName(identity);
    symbolCollections.mockResolvedValueOnce({ collections: [{ name: first }, { name: symgraphFileCollectionName(identity) }] });
    vi.mocked(lockfile.lock).mockImplementationOnce(async (_file, options) => {
      storeWrites.mockImplementation((name) => {
        if (name !== first) return;
        options?.onCompromised?.(new Error("lost lock"));
        if (replace) setSymbolGraphCache(new SymbolGraphCache(identity, { ...meta, generation: "replacement" }));
      });
      return async () => {};
    });

    await expect(removeProjectIndex(project)).rejects.toThrow(/lock lost/);
    expect(cachedSymbolGraphGeneration(identity)).toBe(replace ? "replacement" : undefined);
    expect(storeWrites).toHaveBeenCalledTimes(4);
  });

  it("keeps new writers out during deletion and releases the locks on failure", async () => {
    storeWrites.mockImplementationOnce(async () => {
      expect(isReclamationBarrierHeld(identity)).toBe(true);
      expect(await acquireIdentityLock(identity, "index", undefined, identity, false)).toBe(false);
      throw new Error("delete failed");
    });

    await expect(removeProjectIndex(project)).rejects.toThrow("delete failed");
    expect(isReclamationBarrierHeld(identity)).toBe(false);
    expect(lockFilesHeld()).toEqual([]);
    expect(await acquireIdentityLock(identity, "index")).toBe(true);
  });

  it("stops before deleting the checkpoint if the lock is lost during collection removal", async () => {
    vi.mocked(lockfile.lock).mockImplementationOnce(async (_file, options) => {
      storeWrites.mockImplementationOnce(() => {
        vi.stubEnv("SOCRATICODE_PROJECT_ID", "another-project");
        options?.onCompromised?.(new Error("lost lock"));
      });
      return async () => {};
    });

    const removal = removeProjectIndex(project);
    await expect(removal).rejects.toThrow(/lock.*lost/);
    await expect(removal).rejects.toThrow(identity);
    await expect(removal).rejects.toThrow(/do not retry automatically/i);
    await expect(removal).rejects.toThrow(/prune without apply.*checkpoint.*original project ID.*codebase_remove/i);
    await expect(removal).rejects.toThrow(/confirm.*rebuilt/i);
    expect(storeWrites).toHaveBeenCalledOnce();
    expect(isReclamationBarrierHeld(identity)).toBe(false);
    expect(lockFilesHeld()).toEqual([]);
  });
});

describe("reclamation holds the writer's lock before the writer asks", () => {
  it("indexProject is refused, writes nothing, and leaves the barrier's lock in place", async () => {
    const barrier = await acquireReclamationBarrier(identity);
    expect(barrier).not.toBeNull();
    const progress: string[] = [];

    const result = await indexProject(project, (message) => progress.push(message));

    expect(result).toEqual({ filesIndexed: 0, chunksCreated: 0, cancelled: false });
    expect(storeWrites).not.toHaveBeenCalled();
    expect(lockFilesHeld()).toEqual(["prune", "index", "watch", "graph", "context"]);
    await barrier?.release();
    expect(lockFilesHeld()).toEqual([]);
  });

  it("indexProject cannot adopt an index lock this process holds, even with no barrier flagged", async () => {
    // The lock alone, as reclamation holds it before its flag is visible to this check.
    expect(await acquireIdentityLock(identity, "index")).toBe(true);
    const progress: string[] = [];

    const result = await indexProject(project, (message) => progress.push(message));

    expect(result).toEqual({ filesIndexed: 0, chunksCreated: 0, cancelled: false });
    expect(progress.join("\n")).toContain("Another process is already indexing");
    expect(storeWrites).not.toHaveBeenCalled();
    expect(holdsIdentityLock(identity, "index")).toBe(true);
    await releaseIdentityLock(identity, "index");
  });

  it("updateProjectIndex cannot adopt an index lock this process holds", async () => {
    expect(await acquireIdentityLock(identity, "index")).toBe(true);

    const result = await updateProjectIndex(project);

    expect(result).toEqual({ added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: false });
    const reported = await updateProjectIndex(project, undefined, undefined, undefined, true);
    expect(reported.skipped).toContain("Another process is already indexing");
    expect(storeWrites).not.toHaveBeenCalled();
    expect(holdsIdentityLock(identity, "index")).toBe(true);
    await releaseIdentityLock(identity, "index");
  });

  it("startWatching cannot adopt a watch lock this process holds", async () => {
    expect(await acquireIdentityLock(identity, "watch")).toBe(true);

    expect(await startWatching(project)).toBe(false);

    expect(holdsIdentityLock(identity, "watch")).toBe(true);
    await releaseIdentityLock(identity, "watch");
  });
});

describe("the writer holds its lock before reclamation asks", () => {
  it("indexProject keeps and releases its own lock; the barrier stands down and clears its flag", async () => {
    let barrierAnswer: unknown = "not asked";
    onStoreTouch = async () => {
      expect(holdsIdentityLock(identity, "index")).toBe(true);
      barrierAnswer = await acquireReclamationBarrier(identity);
      expect(isReclamationBarrierHeld(identity)).toBe(false);
      // The barrier took nothing and released nothing: the writer's lock is still the writer's.
      expect(holdsIdentityLock(identity, "index")).toBe(true);
      return new Error("store aborted by the test");
    };

    await expect(indexProject(project)).rejects.toThrow("store aborted by the test");

    expect(barrierAnswer).toBeNull();
    expect(storeWrites).not.toHaveBeenCalled();
    expect(lockFilesHeld()).toEqual([]);
  });

  it("updateProjectIndex reaches the full-index fallback under its one lock, then releases it", async () => {
    // The update's collection-state read answers "empty", so it falls back to the full index.
    collectionInfo.mockImplementationOnce(async () => null);
    const progress: string[] = [];
    let inside: { locksTaken: number; held: boolean; barrier: unknown } | null = null;
    onStoreTouch = async () => {
      // The update's own reads pass; the first read of the fallback is where the question is asked.
      if (!progress.some((message) => message.includes("performing full index"))) return null;
      inside = {
        locksTaken: vi.mocked(lockfile.lock).mock.calls.length,
        held: holdsIdentityLock(identity, "index"),
        barrier: await acquireReclamationBarrier(identity),
      };
      return new Error("store aborted by the test");
    };

    await expect(updateProjectIndex(project, (message) => progress.push(message))).rejects.toThrow("store aborted by the test");

    expect(progress.join("\n")).toContain("performing full index");
    // One lock for the update and none for the fallback: the full index ran on the private locked path.
    expect(inside).toEqual({ locksTaken: 1, held: true, barrier: null });
    expect(storeWrites).not.toHaveBeenCalled();
    expect(lockFilesHeld()).toEqual([]);
  });

  it("startWatching keeps its lock while the barrier is refused, and releases it on stop", async () => {
    expect(await startWatching(project)).toBe(true);
    expect(holdsIdentityLock(identity, "watch")).toBe(true);

    expect(await acquireReclamationBarrier(identity)).toBeNull();
    expect(isReclamationBarrierHeld(identity)).toBe(false);
    expect(holdsIdentityLock(identity, "watch")).toBe(true);

    await stopWatching(project);
    expect(lockFilesHeld()).toEqual([]);
  });
});
