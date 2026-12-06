// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited

/**
 * Losing the index lock mid-run must stop the run.
 *
 * The lock is keyed by project id and the collection it guards is shared, so a
 * compromised lock means another process may now be indexing what this run is
 * still writing to. `onCompromised` previously logged and dropped the lock from
 * the held map, and the run carried on writing — two writers on one collection,
 * which is the state the reconciliation on resume exists to survive rather than
 * one to enter deliberately.
 *
 * Cancellation returns before the terminal `completed` write, so the collection
 * is left `in-progress` and the next run reconciles it.
 */

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** proper-lockfile's compromise callback, captured at acquire time. */
let compromise: ((err: Error) => void) | null = null;
/** When set, the next metadata upsert fires the compromise once. */
let fireOnNextUpsert = false;
/** When set, the next embedding batch fires the compromise once. */
let fireOnNextEmbed = false;
/** When set, the compromise fires as the terminal `completed` write is issued. */
let fireOnCompletedUpsert = false;
/** Fires as the terminal write is issued, without losing the lock. */
let cancelDuringCompletedUpsert: (() => void) | null = null;
/**
 * Last metadata payload written, echoed back by `retrieve`, and a count of
 * stored chunk points. Without both, `updateProjectIndex` sees an empty
 * collection and delegates to `indexProject` — so a test aimed at its own
 * terminal write would never reach it.
 */
let lastMetadata: Record<string, unknown> | null = null;
const storedPoints = new Map<string, { id: string; payload?: Record<string, unknown> }>();
/** Every indexingStatus value written to the metadata collection. */
const savedStatuses: string[] = [];

vi.mock("../../src/services/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("proper-lockfile", () => ({
  default: {
    // The reclamation barrier inspects the prune lock before an index starts.
    check: vi.fn(async () => false),
    lock: vi.fn(async (_file: string, opts?: { onCompromised?: (err: Error) => void }) => {
      compromise = opts?.onCompromised ?? null;
      return async () => {};
    }),
  },
}));

vi.mock("../../src/services/qdrant-client-compat.js", () => ({
  ensureQdrantClientCompatibility: vi.fn(),
}));

vi.mock("@qdrant/js-client-rest", () => ({
  QdrantClient: class {
    async getCollections() {
      return { collections: [{ name: "socraticode_metadata" }] };
    }
    async getCollection() {
      return {
        points_count: storedPoints.size,
        status: "green",
        config: { params: { vectors: { dense: { size: 3, distance: "Cosine" } } } },
      };
    }
    async createCollection() {}
    async createPayloadIndex() {}
    async scroll(_name: string, options?: { filter?: { must: { key?: string; match?: { value: string } }[] } }) {
      const file = options?.filter?.must.find(condition => condition.key === "relativePath")?.match?.value;
      const points = [...storedPoints.values()].filter(point => !file || point.payload?.relativePath === file);
      return { points: points.sort((a, b) => a.id.localeCompare(b.id)), next_page_offset: null };
    }
    async delete(_name: string, options?: { filter?: { must: { key?: string; match?: { value: string }; has_id?: string[] }[] } }) {
      const criteria = options?.filter?.must ?? [];
      const file = criteria.find(condition => condition.key === "relativePath")?.match?.value;
      const ids = criteria.find(condition => condition.has_id)?.has_id;
      for (const [id, point] of storedPoints) {
        if (file === point.payload?.relativePath && (!ids || ids.includes(id))) storedPoints.delete(id);
      }
    }
    async retrieve() {
      return lastMetadata === null ? [] : [{ payload: lastMetadata }];
    }
    async upsert(_c: string, body: { points: Array<{ id: string; payload?: Record<string, unknown> }> }) {
      if (fireOnNextUpsert) {
        fireOnNextUpsert = false;
        compromise?.(new Error("ENOENT: lock file no longer exists"));
      }
      const isCompletedWrite = body.points.some(
        (pt) => pt.payload?.indexingStatus === "completed",
      );
      if (fireOnCompletedUpsert && isCompletedWrite) {
        fireOnCompletedUpsert = false;
        compromise?.(new Error("ENOENT: lock file no longer exists"));
      }
      if (cancelDuringCompletedUpsert && isCompletedWrite) {
        const cancel = cancelDuringCompletedUpsert;
        cancelDuringCompletedUpsert = null;
        cancel();
      }
      for (const p of body.points) {
        const status = p.payload?.indexingStatus;
        if (typeof status === "string") {
          savedStatuses.push(status);
          lastMetadata = p.payload ?? null;
        } else {
          storedPoints.set(String(p.id), p);
        }
      }
    }
  },
}));

vi.mock("../../src/services/embedding-provider.js", () => ({
  getEmbeddingProvider: vi.fn(async () => ({
    ensureReady: vi.fn(async () => ({
      modelPulled: false,
      containerStarted: false,
      imagePulled: false,
    })),
  })),
}));

vi.mock("../../src/services/embeddings.js", () => ({
  prepareDocumentText: vi.fn((content: string) => content),
  generateEmbeddings: vi.fn(async (texts: string[]) => {
    // Opt-in per test: a run used only as setup must not lose its lock.
    if (fireOnNextEmbed) {
      fireOnNextEmbed = false;
      compromise?.(new Error("ENOENT: lock file no longer exists"));
    }
    return texts.map(() => [0.1, 0.1, 0.1]);
  }),
}));

/** When set, the lock is lost while the graph rebuild is in flight. */
let fireDuringGraphRebuild = false;

vi.mock("../../src/services/code-graph.js", () => ({
  ensureDynamicLanguages: vi.fn(),
  getAstGrepLang: vi.fn(() => null),
  shouldRebuildGraph: vi.fn(async () => ({ rebuild: true, graphExists: true, reason: "graph input changed" })),
  rebuildGraph: vi.fn(async () => {
    if (fireDuringGraphRebuild) {
      fireDuringGraphRebuild = false;
      compromise?.(new Error("ENOENT: lock file no longer exists"));
    }
    return { nodes: [], edges: [] };
  }),
  removeGraph: vi.fn(async () => undefined),
}));

/** When set, the lock is lost while the artifact config read is pending. */
let fireDuringLoadConfig = false;
/** When set, the lock is lost while artifact indexing is in flight. */
let fireDuringArtifacts = false;

vi.mock("../../src/services/context-artifacts.js", () => ({
  loadConfig: vi.fn(async () => {
    if (fireDuringLoadConfig) {
      fireDuringLoadConfig = false;
      // Resolve a turn first, so the compromise genuinely lands while the
      // caller is awaiting rather than before the call.
      await Promise.resolve();
      compromise?.(new Error("ENOENT: lock file no longer exists"));
    }
    return { artifacts: [{ name: "docs" }] };
  }),
  ensureArtifactsIndexed: vi.fn(async () => {
    if (fireDuringArtifacts) {
      fireDuringArtifacts = false;
      await Promise.resolve();
      compromise?.(new Error("ENOENT: lock file no longer exists"));
    }
    return { reindexed: [], upToDate: [] };
  }),
  removeAllArtifacts: vi.fn(async () => undefined),
}));

vi.mock("../../src/services/elixir-templates.js", () => ({
  analyzeElixirTemplate: vi.fn(() => null),
  ensureElixirTemplateParsers: vi.fn(async () => undefined),
  isElixirTemplateExtension: vi.fn(() => false),
}));

vi.mock("../../src/services/symbol-graph-incremental.js", () => ({
  updateChangedFilesSymbolGraph: vi.fn(async () => ({ updated: 0, removed: 0 })),
}));

vi.mock("../../src/services/symbol-graph-store.js", () => ({
  loadSymbolGraphMeta: vi.fn(async () => null),
}));

const originalEnv = { ...process.env };
let tmp = "";

beforeEach(async () => {
  vi.resetModules();
  compromise = null;
  fireOnNextUpsert = false;
  fireOnNextEmbed = false;
  fireOnCompletedUpsert = false;
  fireDuringGraphRebuild = false;
  fireDuringLoadConfig = false;
  fireDuringArtifacts = false;
  cancelDuringCompletedUpsert = null;
  lastMetadata = null;
  storedPoints.clear();
  savedStatuses.length = 0;
  process.env = {
    ...originalEnv,
    QDRANT_MODE: "external",
    EMBEDDING_PROVIDER: "openai",
    EMBEDDING_MODEL: "test-model",
    EMBEDDING_DIMENSIONS: "3",
    EMBEDDING_DOCUMENT_INCLUDE_PATH: "false",
  };
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "socraticode-lock-"));
});

afterEach(async () => {
  process.env = { ...originalEnv };
  await fsp.rm(tmp, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("acquireProjectLock", () => {
  it("hands a compromise on to the caller", async () => {
    const { acquireProjectLock } = await import("../../src/services/lock.js");
    const seen: Error[] = [];

    expect(await acquireProjectLock(tmp, "index", (err) => seen.push(err))).toBe(true);
    expect(compromise).not.toBeNull();

    compromise?.(new Error("reclaimed"));
    expect(seen.map((e) => e.message)).toEqual(["reclaimed"]);
  });

  it("swallows a throwing handler — it runs from a timer with nowhere to throw", async () => {
    const { acquireProjectLock } = await import("../../src/services/lock.js");
    await acquireProjectLock(tmp, "index", () => {
      throw new Error("handler blew up");
    });

    expect(() => compromise?.(new Error("reclaimed"))).not.toThrow();
  });

  it("swallows a handler that rejects, not just one that throws", async () => {
    // The callback runs from proper-lockfile's timer with nothing awaiting it,
    // so a rejected promise would surface as an unhandled rejection rather than
    // being caught by the try/catch around the synchronous call.
    const { logger } = await import("../../src/services/logger.js");
    const { acquireProjectLock } = await import("../../src/services/lock.js");
    await acquireProjectLock(tmp, "index", async () => {
      throw new Error("async handler blew up");
    });

    compromise?.(new Error("reclaimed"));
    await Promise.resolve();
    await Promise.resolve();

    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      "Lock compromise handler failed",
      expect.objectContaining({ error: "async handler blew up" }),
    );
  });
});

describe("indexProject when the lock is lost mid-run", () => {
  it.each(["indexProject", "updateProjectIndex"] as const)("%s starts no writes after losing the lock during chunk reconciliation", async (entry) => {
    const indexer = await import("../../src/services/indexer.js");
    const { getClient } = await import("../../src/services/qdrant.js");
    await fsp.writeFile(path.join(tmp, "a.ts"), "export const a = 1;\n");
    await indexer.indexProject(tmp);
    savedStatuses.length = 0;
    vi.spyOn(getClient(), "scroll").mockImplementationOnce(async () => {
      compromise?.(new Error("lock lost during the point scan"));
      return { points: [], next_page_offset: null };
    });

    expect((await indexer[entry](tmp)).cancelled).toBe(true);
    expect(savedStatuses).toEqual([]);
  });

  it.each([
    ["indexProject", "replace"], ["indexProject", "remove"],
    ["updateProjectIndex", "replace"], ["updateProjectIndex", "remove"],
  ] as const)("%s starts no second %s deletion after the lock is lost", async (entry, action) => {
    const indexer = await import("../../src/services/indexer.js");
    const { getClient } = await import("../../src/services/qdrant.js");
    const files = ["a.ts", "b.ts"].map((name) => path.join(tmp, name));
    for (const file of files) await fsp.writeFile(file, "export const value = 1;");
    await indexer.indexProject(tmp);
    for (const file of files) {
      if (action === "remove") await fsp.unlink(file);
      else await fsp.writeFile(file, "export const value = 2;");
    }
    savedStatuses.length = 0;
    const first = vi.spyOn(getClient(), "delete").mockImplementationOnce(async () => {
      compromise?.(new Error("lock lost during deletion"));
      return { status: "completed", operation_id: 1 };
    });
    expect((await indexer[entry](tmp)).cancelled).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(savedStatuses).toEqual(["in-progress"]);
  });

  it.each(["indexProject", "updateProjectIndex"] as const)("%s preserves the successor's checkpoint after an in-flight chunk upsert", async entry => {
    const indexer = await import("../../src/services/indexer.js");
    const { acquireProjectLock, holdsProjectLock, releaseProjectLock } = await import("../../src/services/lock.js");
    const { getClient } = await import("../../src/services/qdrant.js");
    const file = path.join(tmp, "a.ts");
    await fsp.writeFile(file, "export const a = 1;");
    await indexer.indexProject(tmp);
    await fsp.writeFile(file, "export const a = 2;");
    const client = getClient();
    const apply = client.upsert.bind(client);
    savedStatuses.length = 0;
    vi.spyOn(client, "upsert").mockImplementation(async (name, request) => {
      const result = await apply(name, request);
      if (request.points.some(point => point.payload?.relativePath === "a.ts")) {
        compromise?.(new Error("lock lost during chunk upsert"));
        expect(await acquireProjectLock(tmp, "index", undefined, { reentrant: false })).toBe(true);
        lastMetadata = { ...lastMetadata, lastIndexedAt: "successor checkpoint" };
      }
      return result;
    });
    expect((await indexer[entry](tmp)).cancelled).toBe(true);
    expect(lastMetadata?.lastIndexedAt).toBe("successor checkpoint");
    expect(savedStatuses).toEqual(["in-progress"]);
    try {
      expect(holdsProjectLock(tmp, "index")).toBe(true);
    } finally {
      await releaseProjectLock(tmp, "index");
    }
  });

  it("honours a user stop requested while the full-index tool was preparing infrastructure", async () => {
    const indexer = await import("../../src/services/indexer.js");
    indexer.setIndexingProgress(tmp, { type: "full-index", phase: "preparing infrastructure", startedAt: Date.now(), filesTotal: 0, filesProcessed: 0 });
    expect(indexer.requestCancellation(tmp)).toBe(true);
    indexer.setIndexingProgress(tmp, null);
    expect((await indexer.indexProject(tmp)).cancelled).toBe(true);
    expect(savedStatuses).toEqual([]);
    expect((await indexer.indexProject(tmp)).cancelled).toBe(false);
  });

  it("stops, and leaves the collection short of completed", async () => {
    const indexer = await import("../../src/services/indexer.js");
    const project = await fsp.mkdtemp(path.join(tmp, "project-"));

    // Cancellation is checked at the top of each batch, so a single-batch
    // project would finish before the flag was ever read and would pass whether
    // or not the handler is wired. Derived from the constant rather than
    // hard-coded, so a change to the batch size cannot quietly reduce this to
    // one batch.
    const { INDEX_BATCH_SIZE } = await import("../../src/constants.js");
    for (let i = 0; i < INDEX_BATCH_SIZE + 10; i++) {
      await fsp.writeFile(path.join(project, `f${i}.ts`), `export const v${i} = ${i};\n`);
    }

    fireOnNextEmbed = true;
    const result = await indexer.indexProject(project);

    expect(result.cancelled).toBe(true);
    // The damage this prevents: a run that kept writing alongside the new lock
    // holder and then declared the collection healthy.
    expect(savedStatuses).not.toContain("completed");
    expect(savedStatuses).toContain("in-progress");
  });

  it("does not complete when the compromise lands during the final batch", async () => {
    // The batch loop checks at the top of each batch, so a compromise inside
    // the last one is never seen there. A single-batch project makes that the
    // only case: without a terminal gate the run marks the collection healthy
    // while another process may have been writing to it.
    const indexer = await import("../../src/services/indexer.js");
    const { INDEX_BATCH_SIZE } = await import("../../src/constants.js");
    const project = await fsp.mkdtemp(path.join(tmp, "single-batch-"));
    for (let i = 0; i < Math.max(1, INDEX_BATCH_SIZE - 10); i++) {
      await fsp.writeFile(path.join(project, `f${i}.ts`), `export const v${i} = ${i};\n`);
    }

    fireOnNextEmbed = true;
    const result = await indexer.indexProject(project);

    expect(result.cancelled).toBe(true);
    expect(savedStatuses).not.toContain("completed");
  });

  it("does not complete when nothing changed and the compromise lands anyway", async () => {
    // An update with no changed files skips the batch loop entirely, so there
    // is no in-loop check to reach. It still deletes chunks for missing files
    // and still writes the terminal status.
    const indexer = await import("../../src/services/indexer.js");
    const project = await fsp.mkdtemp(path.join(tmp, "no-change-"));
    await fsp.writeFile(path.join(project, "a.ts"), "export const a = 1;\n");

    await indexer.indexProject(project);
    expect(savedStatuses).toContain("completed");

    savedStatuses.length = 0;
    fireOnNextUpsert = true;
    const result = await indexer.updateProjectIndex(project);

    // Nothing was re-indexed, so this genuinely took the incremental path
    // rather than delegating to a full index.
    expect(result.added).toBe(0);
    expect(result.chunksCreated).toBe(0);
    expect(result.cancelled).toBe(true);
    expect(savedStatuses).not.toContain("completed");
  });

  it("starts no further metadata write once the lock is known to be lost", async () => {
    // The gate before the write cannot see this: saveProjectMetadata is
    // asynchronous and the compromise arrives from a timer, so cancellation can
    // land after the check and before the write does.
    //
    // Repairing it back to `in-progress` would be wrong here. The lock is gone,
    // so another process may already have written its own status and hashes,
    // and a correction from this run would overwrite theirs. Qdrant has no
    // conditional upsert to tell the two apart after the fact, so the decision
    // is made before writing: once ownership is lost, stop.
    const indexer = await import("../../src/services/indexer.js");
    const project = await fsp.mkdtemp(path.join(tmp, "late-"));
    await fsp.writeFile(path.join(project, "a.ts"), "export const a = 1;\n");

    fireOnCompletedUpsert = true;
    const result = await indexer.indexProject(project);

    expect(result.cancelled).toBe(true);
    // The write really did land — otherwise this would be asserting that the
    // earlier gate caught it, which is a different case.
    expect(savedStatuses).toContain("completed");
    // And nothing was written afterwards.
    expect(savedStatuses.at(-1)).toBe("completed");
  });

  it("does repair the status when cancelled while the lock is still held", async () => {
    // The other branch: a user-requested stop leaves this process owning the
    // lock, so putting the status back is safe and is what lets the next run
    // reconcile rather than trust a `completed` it should not.
    const indexer = await import("../../src/services/indexer.js");
    const project = await fsp.mkdtemp(path.join(tmp, "userstop-"));
    await fsp.writeFile(path.join(project, "a.ts"), "export const a = 1;\n");

    cancelDuringCompletedUpsert = () => indexer.requestCancellation(project);
    const result = await indexer.indexProject(project);

    expect(result.cancelled).toBe(true);
    expect(savedStatuses.at(-1)).toBe("in-progress");
  });

  it.each(["graph decision", "symbol metadata"] as const)("starts no graph rebuild after losing ownership during the %s read", async phase => {
    const indexer = await import("../../src/services/indexer.js");
    const { projectIdFromPath } = await import("../../src/config.js");
    const { rebuildGraph, shouldRebuildGraph } = await import("../../src/services/code-graph.js");
    const { loadSymbolGraphMeta } = await import("../../src/services/symbol-graph-store.js");
    await fsp.writeFile(path.join(tmp, "a.ts"), "export const a = 1;");
    await indexer.indexProject(tmp);
    vi.mocked(rebuildGraph).mockClear();
    const decision = { rebuild: phase === "graph decision", graphExists: true, reason: "graph input" };
    vi.mocked(shouldRebuildGraph).mockImplementationOnce(async () => {
      if (phase === "graph decision") compromise?.(new Error("lost ownership during graph decision"));
      return decision;
    });
    if (phase === "symbol metadata") {
      vi.mocked(loadSymbolGraphMeta).mockImplementationOnce(async () => {
        compromise?.(new Error("lost ownership during symbol metadata read"));
        return null;
      });
    }
    const target = { projectId: projectIdFromPath(tmp), allowCreate: false, assertCurrent: async () => {} };
    const result = await indexer.updateProjectIndex(tmp, undefined, undefined, target);
    expect(result.cancelled).toBe(true);
    expect(rebuildGraph).not.toHaveBeenCalled();
  });

  it("stops at the phase boundary when the lock is lost during the graph rebuild", async () => {
    // Post-terminal phases write to the graph, symbol-graph and context
    // collections, none of which the reconciliation covers. Losing the lock in
    // one of them used to carry on through every remaining phase and then
    // report success.
    const indexer = await import("../../src/services/indexer.js");
    const { ensureArtifactsIndexed } = await import("../../src/services/context-artifacts.js");
    const project = await fsp.mkdtemp(path.join(tmp, "graphphase-"));
    await fsp.writeFile(path.join(project, "a.ts"), "export const a = 1;\n");

    fireDuringGraphRebuild = true;
    const result = await indexer.indexProject(project);

    expect(result.cancelled).toBe(true);
    // The next phase never started.
    expect(vi.mocked(ensureArtifactsIndexed)).not.toHaveBeenCalled();
    // And nothing was written to metadata after the terminal status.
    expect(savedStatuses.at(-1)).toBe("completed");
  });

  it("does not start artifact indexing when the lock is lost during the config read", async () => {
    // The gate before this phase runs before `loadConfig` is awaited, so a
    // compromise arriving while that read is pending is invisible to it. Left
    // unchecked, the run would go straight on to write to the context
    // collection for a project it no longer owns.
    const indexer = await import("../../src/services/indexer.js");
    const { ensureArtifactsIndexed } = await import("../../src/services/context-artifacts.js");
    const project = await fsp.mkdtemp(path.join(tmp, "loadconfig-"));
    await fsp.writeFile(path.join(project, "a.ts"), "export const a = 1;\n");

    fireDuringLoadConfig = true;
    const result = await indexer.indexProject(project);

    expect(result.cancelled).toBe(true);
    expect(vi.mocked(ensureArtifactsIndexed)).not.toHaveBeenCalled();
    expect(savedStatuses.at(-1)).toBe("completed");
  });

  it("does not announce completion on an incremental run that was cancelled", async () => {
    // The success message used to be emitted before the final check, so a
    // cancelled run told the caller it had completed and then returned
    // cancelled. The full-index path checked first, so the two flows also
    // disagreed with each other.
    const indexer = await import("../../src/services/indexer.js");
    const project = await fsp.mkdtemp(path.join(tmp, "announce-"));
    await fsp.writeFile(path.join(project, "a.ts"), "export const a = 1;\n");
    await indexer.indexProject(project);

    await fsp.writeFile(path.join(project, "a.ts"), "export const a = 2;\n");
    // The lock must be lost in the *final* phase: cancelling any earlier stops
    // the run before the completion message is reached at all, which would make
    // this pass whichever order the two lines are in.
    const messages: string[] = [];
    fireDuringArtifacts = true;
    const result = await indexer.updateProjectIndex(project, (m) => messages.push(m));

    expect(result.cancelled).toBe(true);
    expect(messages.some((m) => m.startsWith("Update complete"))).toBe(false);
    expect(messages.some((m) => m.includes("cancelled"))).toBe(true);
  });
});
