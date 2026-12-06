// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited

/**
 * Recovery from an interrupted update, in place, without a new collection.
 *
 * An interrupted run leaves the hash map and the stored points out of step: the
 * hashes are checkpointed as `in-progress`, chunks for files that went missing
 * are deleted, and the pruned hash map is written back only afterwards. Stop in
 * between and the collection holds hashes for points that no longer exist.
 *
 * Nothing recovered from that. The next run read the file, computed the same
 * content hash, matched the stale entry and skipped it — and `indexProject()`
 * took the same skip — so the chunks were never rebuilt and the only way back
 * was deleting the collection.
 *
 * Qdrant and the whole indexing/recovery path are real here. Only embedding
 * readiness and generation are stubbed, so the test needs no model service; the
 * vectors' values are irrelevant to what is being proven, their presence is not.
 */

import { execFileSync } from "node:child_process";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const DIMENSIONS = 3;

vi.mock("../../src/services/embedding-provider.js", () => ({
  getEmbeddingProvider: vi.fn(async () => ({
    ensureReady: vi.fn(async () => ({
      modelPulled: false,
      containerStarted: false,
      imagePulled: false,
    })),
  })),
}));

vi.mock("../../src/services/embeddings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/embeddings.js")>();
  return {
    ...actual,
    generateEmbeddings: vi.fn(async (texts: string[]) =>
      texts.map(() => Array.from({ length: DIMENSIONS }, () => 0.1)),
    ),
  };
});

const { collectionName, contextCollectionName, graphCollectionName, projectIdFromPath } = await import("../../src/config.js");
const { QDRANT_COLLECTION_PREFIX } = await import("../../src/constants.js");
const { ensureQdrantReady } = await import("../../src/services/docker.js");
const { chunkFileContent, getIndexingProgress, getLastCompleted, hashContent, indexProject, requestCancellation, updateProjectIndex } = await import("../../src/services/indexer.js");
const { generateEmbeddings } = await import("../../src/services/embeddings.js");
const { gitRefreshTarget, readGitState } = await import("../../src/services/git-state.js");
const { git } = await import("../helpers/git.js");
const {
  deleteFileChunks,
  deleteProjectMetadata,
  getClient,
  getCollectionInfo,
  getProjectMetadata,
  listIndexedFilePaths,
  loadContextMetadata,
  loadGraphData,
  loadIndexingStatus,
  loadProjectEffectiveProfile,
  loadProjectHashes,
  saveProjectMetadata,
} = await import("../../src/services/qdrant.js");
const { isDockerAvailable } = await import("../helpers/fixtures.js");
const { cleanupTestCollections, waitForQdrant } = await import("../helpers/setup.js");
type EffectiveIndexProfile = import("../../src/services/index-profile.js").EffectiveIndexProfile;

/**
 * Locally this skips without Docker. In CI it must not: a test that skips itself
 * is a silent no-op, and a silent no-op reads exactly like a passing boundary
 * check. REQUIRE_QDRANT=1 turns an unreachable backend into a failure.
 */
const requireQdrant = process.env.REQUIRE_QDRANT === "1";
const shouldRun = requireQdrant || isDockerAvailable();

const originalEnv = { ...process.env };
let root = "";

async function exists(p: string): Promise<boolean> {
  return fsp.access(p).then(
    () => true,
    () => false,
  );
}

async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, body);
  }
}

/**
 * Put the collection into the state an interruption leaves behind: the file's
 * chunks deleted, its hash still present, status `in-progress`. The file on disk
 * is untouched, which is what makes the stale hash match on the next run.
 */
async function simulateInterruptedRemoval(
  collection: string,
  projectPath: string,
  relativePath: string,
): Promise<void> {
  await deleteFileChunks(collection, relativePath);
  const staleHashes = await loadProjectHashes(collection);
  expect(staleHashes?.has(relativePath)).toBe(true);

  // Write back the profile the index actually established, not a freshly
  // requested one — only the stored profile is guaranteed to match, and if the
  // two ever diverged this would quietly exercise a profile change instead of
  // an interruption.
  const storedProfile = await loadProjectEffectiveProfile(collection);
  expect(storedProfile).not.toBeNull();
  await saveProjectMetadata(
    collection,
    projectPath,
    staleHashes?.size ?? 0,
    staleHashes?.size ?? 0,
    staleHashes ?? new Map(),
    "in-progress",
    storedProfile as EffectiveIndexProfile,
  );

  expect((await listIndexedFilePaths(collection)).has(relativePath)).toBe(false);
}

describe.skipIf(!shouldRun)("recovery from an interrupted update", () => {
  beforeAll(async () => {
    if (!requireQdrant) await ensureQdrantReady();
    const ready = await waitForQdrant(60_000);
    if (!ready) {
      throw new Error(
        requireQdrant
          ? "REQUIRE_QDRANT=1 but Qdrant is not reachable — this regression must fail rather than skip."
          : "Qdrant did not become ready",
      );
    }
  }, 180_000);

  beforeEach(async () => {
    process.env = { ...originalEnv, EMBEDDING_DIMENSIONS: String(DIMENSIONS) };
    delete process.env.SOCRATICODE_PROJECT_ID;
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "socraticode-interrupted-"));
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    await fsp.rm(root, { recursive: true, force: true });
  });

  afterAll(() => {
    vi.clearAllMocks();
  });

  // Startup drives recovery through indexProject(); a git hook drives it through
  // updateProjectIndex(). Both must restore the file, so both are exercised.
  for (const entry of ["updateProjectIndex", "indexProject"] as const) {
    it(`restores a file whose chunks were removed, via ${entry}(), in the same collection`, async () => {
      const project = path.join(root, `repo-${entry}`);
      await fsp.mkdir(project, { recursive: true });
      await writeFiles(project, {
        "kept.ts": "export const kept = 1;\n",
        "lost.ts": "export const lost = 2;\n",
      });

      try {
        await indexProject(project);
        const collection = collectionName(projectIdFromPath(path.resolve(project)));
        const pointsWhenHealthy = (await getCollectionInfo(collection))?.pointsCount ?? 0;
        expect((await listIndexedFilePaths(collection)).has("lost.ts")).toBe(true);

        await simulateInterruptedRemoval(collection, path.resolve(project), "lost.ts");

        if (entry === "updateProjectIndex") await updateProjectIndex(project);
        else await indexProject(project);

        const recovered = await listIndexedFilePaths(collection);
        expect(recovered.has("lost.ts")).toBe(true);
        expect(recovered.has("kept.ts")).toBe(true);
        expect((await getCollectionInfo(collection))?.pointsCount).toBe(pointsWhenHealthy);
      } finally {
        await cleanupTestCollections(project).catch(() => undefined);
      }
    }, 180_000);
  }

  it("recovers from the original checkout when two worktrees share a project id", async () => {
    // The originally reported shape. A pinned projectId makes both checkouts
    // resolve to one collection, so a run from the linked checkout — where the
    // file genuinely does not exist — removes content belonging to the main
    // one; interrupt that and the main checkout could never restore it.
    //
    // The linked checkout has to materially participate or this collapses into
    // the synthetic case above with unused setup: the differing source tree and
    // the persisted project path both come from `linked`, and only the removal
    // of the points is simulated, because the interruption window itself cannot
    // be hit deterministically.
    const main = path.join(root, "shared");
    await fsp.mkdir(main, { recursive: true });
    execFileSync("git", ["init", "-b", "main", main], { stdio: ["pipe", "pipe", "pipe"] });
    execFileSync("git", ["config", "user.name", "test"], { cwd: main });
    execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: main });
    await writeFiles(main, {
      ".socraticode.json": JSON.stringify({ projectId: "shared_worktree_recovery" }),
      "shared.ts": "export const shared = 1;\n",
      "only-in-main.ts": "export const onlyMain = 2;\n",
    });
    execFileSync("git", ["add", "-A"], { cwd: main });
    execFileSync("git", ["commit", "-m", "init"], { cwd: main });

    // A branch that does not carry the file. This is what makes an index run
    // from the linked checkout delete its chunks in the first place.
    const linked = path.join(root, "shared-worktree");
    execFileSync("git", ["worktree", "add", "-b", "feature", linked], { cwd: main });
    execFileSync("git", ["rm", "-q", "only-in-main.ts"], { cwd: linked });
    execFileSync("git", ["commit", "-m", "drop only-in-main"], { cwd: linked });

    try {
      // Without a shared id the two checkouts never touch one collection and
      // none of what follows is about worktrees.
      expect(projectIdFromPath(linked)).toBe(projectIdFromPath(main));
      expect(await exists(path.join(main, "only-in-main.ts"))).toBe(true);
      expect(await exists(path.join(linked, "only-in-main.ts"))).toBe(false);

      await indexProject(main);
      const collection = collectionName(projectIdFromPath(path.resolve(main)));
      const pointsWhenHealthy = (await getCollectionInfo(collection))?.pointsCount ?? 0;
      expect((await listIndexedFilePaths(collection)).has("only-in-main.ts")).toBe(true);

      // The linked checkout's update: the file is absent there, so its chunks
      // go — and the pruned hashes are never written, because it is
      // interrupted. The project path recorded in metadata is the linked one.
      await simulateInterruptedRemoval(collection, path.resolve(linked), "only-in-main.ts");

      // Startup's entry point, from the checkout that still has the file.
      await indexProject(main);

      const recovered = await listIndexedFilePaths(collection);
      expect(recovered.has("only-in-main.ts")).toBe(true);
      expect(recovered.has("shared.ts")).toBe(true);
      expect((await getCollectionInfo(collection))?.pointsCount).toBe(pointsWhenHealthy);
    } finally {
      await cleanupTestCollections(main).catch(() => undefined);
    }
  }, 180_000);

  async function seedMixedFile(project: string, currentText: string) {
    const collection = collectionName(projectIdFromPath(project));
    const client = getClient();
    const points = async (file: string) => (await client.scroll(collection, {
      filter: { must: [{ key: "relativePath", match: { value: file } }] },
      with_payload: true, with_vector: true, limit: 100,
    })).points;
    const oldText = Array.from({ length: 250 }, (_, i) => `Old line ${i} contains material from the previous version.`).join("\n");
    // The old hash is still correct for the second file.
    await writeFiles(project, { "changed.txt": oldText, "kept.txt": oldText });
    await indexProject(project);
    const old = await points("changed.txt");
    const kept = await points("kept.txt");
    await writeFiles(project, { "changed.txt": currentText });
    await updateProjectIndex(project);
    const current = await points("changed.txt");
    const stale = old.find(point => !current.some(({ id }) => id === point.id));
    if (!stale?.vector) throw new Error("Expected a tail chunk from the original file");

    // Restore an actual old chunk alongside the current points and manifest.
    await client.upsert(collection, { wait: true, points: [{ id: stale.id, vector: stale.vector, payload: stale.payload }] });
    expect(await points("changed.txt")).toHaveLength(current.length + 1);
    expect((await loadProjectHashes(collection))?.get("changed.txt")).toBe(hashContent(currentText));
    const restorePreviousCheckpoint = async () => {
      const hashes = await loadProjectHashes(collection);
      const profile = await loadProjectEffectiveProfile(collection);
      if (!hashes || !profile) throw new Error("Fixture checkpoint missing");
      // A replacement interrupted before its checkpoint still has the older source hash.
      hashes.set("changed.txt", hashContent(oldText));
      await saveProjectMetadata(collection, project, hashes.size, hashes.size, hashes, "in-progress", profile);
    };
    return { collection, points, current, kept, restorePreviousCheckpoint };
  }

  it.each([indexProject, updateProjectIndex])("prunes mixed chunks with current metadata without rewriting points through %p", async (run) => {
    const project = path.join(root, "mixed");
    try {
      const { collection, points, current, kept } = await seedMixedFile(project, "One current line.\n");
      expect(current).toHaveLength(1);
      const embed = vi.mocked(generateEmbeddings);
      embed.mockClear();
      const upsert = vi.spyOn(getClient(), "upsert");
      try {
        await run(project);
        expect(await points("changed.txt")).toEqual(current);
        expect(await points("kept.txt")).toEqual(kept);
        expect(await updateProjectIndex(project)).toMatchObject({ added: 0, updated: 0, removed: 0, chunksCreated: 0 });
        expect(upsert).not.toHaveBeenCalledWith(collection, expect.anything());
        expect(embed).not.toHaveBeenCalled();
      } finally {
        upsert.mockRestore();
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([
    [indexProject, false], [updateProjectIndex, false], [indexProject, true], [updateProjectIndex, true],
  ] as const)("reports missing current chunks without writing data through %p, obsolete points present %s", async (run, keepObsolete) => {
    const project = path.join(root, "missing-current");
    const source = "current source";
    try {
      const { collection, points, current, kept } = await seedMixedFile(project, source);
      expect(current).toHaveLength(1);
      const client = getClient();
      if (keepObsolete) await client.delete(collection, { points: current.map(point => point.id), wait: true });
      else await deleteFileChunks(collection, "changed.txt", true);
      const before = await points("changed.txt");
      expect(before).toHaveLength(keepObsolete ? 1 : 0);
      const upsert = vi.spyOn(client, "upsert");
      const deletion = vi.spyOn(client, "delete");
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(run(project)).rejects.toThrow(/changed\.txt.+missing.*current chunks/);
          expect((await loadProjectHashes(collection))?.get("changed.txt")).toBe(hashContent(source));
          expect(await loadIndexingStatus(collection)).toBe("in-progress");
          expect(await points("changed.txt")).toEqual(before);
          expect(await points("kept.txt")).toEqual(kept);
        }
        expect(upsert).not.toHaveBeenCalledWith(collection, expect.anything());
        expect(deletion).not.toHaveBeenCalledWith(collection, expect.anything());
      } finally {
        upsert.mockRestore();
        deletion.mockRestore();
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("updates other files while reporting a file with no current points through %p", async run => {
    const project = path.join(root, "maintain-unrelated");
    const file = "changed.txt";
    const source = "current source";
    await writeFiles(project, { "other.txt": "old independent source", "removed.txt": "will be removed" });
    const { collection, points, kept } = await seedMixedFile(project, source);
    try {
      await deleteFileChunks(collection, file, true);
      await fsp.unlink(path.join(project, "removed.txt"));
      await writeFiles(project, { "other.txt": "edited independent source" });
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(run(project)).rejects.toThrow(/changed\.txt.+missing current chunks/);
        expect(await points(file)).toEqual([]);
        expect((await points("other.txt")).map(point => point.payload?.content)).toEqual(["edited independent source"]);
        expect(await points("removed.txt")).toEqual([]);
        expect(await points("kept.txt")).toEqual(kept);
        const checkpoint = await loadProjectHashes(collection);
        expect(checkpoint?.get(file)).toBe(hashContent(source));
        expect(checkpoint?.get("other.txt")).toBe(hashContent("edited independent source"));
        expect(checkpoint?.has("removed.txt")).toBe(false);
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("recovers when source is restored after an interrupted replacement through %p", async run => {
    const project = path.join(root, "restored-during-write");
    const file = "tracked.txt";
    const original = "original source on disk";
    const newer = "replacement source";
    const collection = collectionName(projectIdFromPath(project));
    const points = async () => (await getClient().scroll(collection, { with_payload: true, limit: 10 })).points;
    try {
      await writeFiles(project, { [file]: original });
      await indexProject(project);
      await writeFiles(project, { [file]: newer });
      const qdrant = await import("../../src/services/qdrant.js");
      const upsert = qdrant.upsertPreEmbeddedChunks;
      const checkpoint = vi.spyOn(getClient(), "upsert");
      const interrupted = vi.spyOn(qdrant, "upsertPreEmbeddedChunks").mockImplementationOnce(async (...args) => {
        await upsert(...args);
        throw new Error("stopped before the replacement was checkpointed");
      });
      try {
        await expect(run(project)).rejects.toThrow(/stopped before the replacement was checkpointed/);
        expect(interrupted).toHaveBeenCalledTimes(1);
        const metadataWrite = checkpoint.mock.calls.find(([name]) => name === `${QDRANT_COLLECTION_PREFIX}socraticode_metadata`);
        expect(metadataWrite?.[1].wait).toBe(true);
      } finally {
        interrupted.mockRestore();
        checkpoint.mockRestore();
      }
      expect((await points()).map(point => point.payload?.content)).toEqual([newer]);
      await writeFiles(project, { [file]: original });
      await run(project);
      expect((await points()).map(point => point.payload?.content)).toEqual([original]);
      expect((await loadProjectHashes(collection))?.get(file)).toBe(hashContent(original));
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("recovers a tracked file restored after its deletion was interrupted through %p", async run => {
    const project = path.join(root, "interrupted-tracked-deletion");
    const file = "returning.txt";
    const content = "same source restored";
    const collection = collectionName(projectIdFromPath(project));
    try {
      await writeFiles(project, { [file]: content, "control.txt": "stay indexed" });
      await indexProject(project);
      await fsp.unlink(path.join(project, file));
      const qdrant = await import("../../src/services/qdrant.js");
      const deleteChunks = qdrant.deleteFileChunks;
      const interrupted = vi.spyOn(qdrant, "deleteFileChunks").mockImplementationOnce(async (name, relative, _wait, canDelete, verify) => {
        expect(name).toBe(collection);
        expect(relative).toBe(file);
        expect(await deleteChunks(name, relative, true, canDelete, verify)).toBe(true);
        throw new Error("stopped after deleting the file's points");
      });
      try {
        await expect(run(project)).rejects.toThrow(/stopped after deleting the file/);
        expect(interrupted).toHaveBeenCalledTimes(1);
      } finally {
        interrupted.mockRestore();
      }
      expect(await listIndexedFilePaths(collection)).toEqual(new Set(["control.txt"]));
      expect(await loadIndexingStatus(collection)).toBe("in-progress");
      await writeFiles(project, { [file]: content });
      await run(project);
      expect(await listIndexedFilePaths(collection)).toEqual(new Set(["control.txt", file]));
      expect((await loadProjectHashes(collection))?.get(file)).toBe(hashContent(content));
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each(["all missing", "partly missing", "legacy without a layout"] as const)("reports an incomplete saved file with %s after reopening metadata", async state => {
    const project = path.join(root, "old-layout-record");
    const file = "tracked.txt";
    const content = Array.from({ length: 190 }, (_, i) => `Current line ${i}.`).join("\n");
    const collection = collectionName(projectIdFromPath(project));
    const metadata = `${QDRANT_COLLECTION_PREFIX}socraticode_metadata`;
    const client = getClient();
    const points = async () => (await client.scroll(collection, {
      filter: { must: [{ key: "relativePath", match: { value: file } }] }, with_payload: true, with_vector: true, limit: 10,
    })).points;
    try {
      await writeFiles(project, { [file]: content, "control.txt": "other current source" });
      await indexProject(project);
      const initially = await points();
      expect(initially.length).toBeGreaterThan(1);
      await client.delete(collection, {
        points: (state === "all missing" ? initially : initially.slice(1)).map(point => point.id), wait: true,
      });
      const before = await points();
      if (state === "legacy without a layout") {
        const hashes = await loadProjectHashes(collection);
        const profile = await loadProjectEffectiveProfile(collection);
        if (!hashes || !profile) throw new Error("Expected the original index checkpoint");
        await saveProjectMetadata(collection, project, 2, 2, hashes, "completed", profile);
      } else {
        await expect(updateProjectIndex(project)).rejects.toThrow(/tracked\.txt.+missing current chunks/);
        const { points: [record] } = await client.scroll(metadata, {
          limit: 1, with_payload: true,
          filter: { must: [{ key: "collectionName", match: { value: collection } }] },
        });
        if (typeof record?.payload?.chunkLayouts !== "string") throw new Error("Expected an incomplete file's layout record");
        const old = JSON.parse(record.payload.chunkLayouts);
        await client.setPayload(metadata, { wait: true, points: [record.id],
          payload: { chunkLayouts: JSON.stringify({ ...old, version: `${old.version}-previous` }) } });
        if (state === "all missing") {
          const read = fsp.readFile.bind(fsp);
          const unavailable = vi.spyOn(fsp, "readFile").mockImplementation((name, ...args) => {
            if (name === path.join(project, file)) return Promise.reject(new Error("tracked source temporarily unreadable"));
            return read(name, ...args);
          });
          try {
            await expect(updateProjectIndex(project)).rejects.toThrow(/tracked source temporarily unreadable/);
          } finally {
            unavailable.mockRestore();
          }
          const verifiedLayouts = new Map<string, string>();
          const priorLayouts = new Map<string, string>();
          await loadIndexingStatus(collection, verifiedLayouts, priorLayouts);
          expect(verifiedLayouts.has(file)).toBe(false);
          expect(priorLayouts.get(file)).toBe(old.files[file]);
        }
      }
      await expect(updateProjectIndex(project)).rejects.toThrow(/tracked\.txt.+missing current chunks/);
      expect(await points()).toEqual(before);
      expect((await loadProjectHashes(collection))?.get(file)).toBe(hashContent(content));
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each(["present", "removed"] as const)("recovers after a partial replacement when the file is %s", async (fileState) => {
    const project = path.join(root, "partial");
    try {
      const text = Array.from({ length: 110 }, (_, i) => `Current line ${i} contains replacement material.`).join("\n");
      const { collection, points, current, kept, restorePreviousCheckpoint } = await seedMixedFile(project, text);
      await restorePreviousCheckpoint();
      expect(current.length).toBeGreaterThan(1);
      const qdrant = await import("../../src/services/qdrant.js");
      const write = qdrant.upsertPreEmbeddedChunks;
      const beforePartial = await points("changed.txt");
      let firstReplacement = "";
      const partialWrite = vi.spyOn(qdrant, "upsertPreEmbeddedChunks").mockImplementationOnce(async (name, batch) => {
        firstReplacement = batch[0].id;
        await write(name, batch.slice(0, 1));
        throw new Error("Interrupted after the first replacement point");
      });
      try {
        await expect(updateProjectIndex(project)).rejects.toThrow("Interrupted after the first replacement point");
      } finally {
        partialWrite.mockRestore();
      }
      // The new writer preserves prior points during a partial replacement.
      expect(await points("changed.txt")).toEqual(beforePartial);
      // Also resume the historical delete-before-upsert state, in which only
      // the first confirmed replacement remains.
      await getClient().delete(collection, { wait: true, points: beforePartial.filter(p => p.id !== firstReplacement).map(p => p.id) });
      expect(await points("changed.txt")).toHaveLength(1);
      // Released writers use key presence to find deleted files and a truthy,
      // nonmatching hash to replace all points for a file still on disk.
      const pending = (await loadProjectHashes(collection))?.get("changed.txt");
      expect(pending).toBeTruthy();
      expect(pending).not.toBe(hashContent(text));

      if (fileState === "removed") {
        await fsp.unlink(path.join(project, "changed.txt"));
        expect(await updateProjectIndex(project)).toMatchObject({ removed: 1, chunksCreated: 0 });
        expect(await points("changed.txt")).toEqual([]);
      } else {
        expect(await updateProjectIndex(project)).toMatchObject({ updated: 1, chunksCreated: current.length });
        expect(await points("changed.txt")).toEqual(current);
      }
      expect(await points("kept.txt")).toEqual(kept);
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([
    ["completed", indexProject], ["completed", updateProjectIndex],
    ["absent", indexProject], ["absent", updateProjectIndex],
  ] as const)("removes orphaned points with %s metadata through %p", async (metadata, run) => {
    const project = path.join(root, "orphan");
    const collection = collectionName(projectIdFromPath(project));
    try {
      await writeFiles(project, { "kept.txt": "keep me", "gone.txt": "obsolete content" });
      await indexProject(project);
      if (metadata === "absent") {
        await deleteProjectMetadata(collection);
        expect(await loadIndexingStatus(collection)).toBeNull();
      } else {
        const hashes = await loadProjectHashes(collection);
        const profile = await loadProjectEffectiveProfile(collection);
        if (!hashes || !profile) throw new Error("Fixture metadata missing");
        hashes.delete("gone.txt");
        await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", profile);
      }
      await fsp.unlink(path.join(project, "gone.txt"));
      expect(await listIndexedFilePaths(collection)).toContain("gone.txt");
      await run(project);
      expect(await listIndexedFilePaths(collection)).toEqual(new Set(["kept.txt"]));
      expect(await loadProjectHashes(collection)).toEqual(new Map([["kept.txt", hashContent("keep me")]]));
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each(["before indexing", "before file discovery"])("preserves orphaned points if the root goes offline %s, then cleans a genuinely empty root", async (when) => {
    const project = path.join(root, "offline");
    const collection = collectionName(projectIdFromPath(project));
    try {
      await writeFiles(project, { "gone.txt": "stored content" });
      await indexProject(project);
      await deleteProjectMetadata(collection);
      const detach = () => renameSync(project, path.join(root, "detached"));
      if (when === "before indexing") detach();
      await expect(updateProjectIndex(project, message => {
        if (when === "before file discovery" && message.startsWith("Existing index found")) detach();
      })).rejects.toThrow(/ENOENT/);
      expect(await listIndexedFilePaths(collection)).toContain("gone.txt");
      expect(await loadProjectHashes(collection)).toBeNull();

      await fsp.mkdir(project);
      await updateProjectIndex(project);
      expect(await listIndexedFilePaths(collection)).toEqual(new Set());
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("refuses removal from a checkout replaced during discovery through %p", async run => {
    const project = path.join(root, "checkout");
    const replacement = path.join(root, "replacement");
    const collection = collectionName(projectIdFromPath(project));
    try {
      await writeFiles(project, { "kept.txt": "source in the replacement" });
      await indexProject(project);
      await fsp.unlink(path.join(project, "kept.txt"));
      await writeFiles(replacement, { "kept.txt": "source in the replacement" });
      const read = fsp.readdir.bind(fsp);
      let swapped = false;
      const walk = vi.spyOn(fsp, "readdir").mockImplementation(async (dir, ...args) => {
        const entries = await read(dir, ...args);
        if (!swapped && String(dir) === project) {
          swapped = true;
          renameSync(project, path.join(root, "old-checkout"));
          renameSync(replacement, project);
        }
        return entries;
      });
      try {
        await expect(run(project)).rejects.toThrow(/changed during discovery/);
        expect(swapped).toBe(true);
      } finally {
        walk.mockRestore();
      }
      expect(await listIndexedFilePaths(collection)).toContain("kept.txt");
      expect((await loadProjectHashes(collection))?.get("kept.txt")).toBe(hashContent("source in the replacement"));
      await run(project);
      expect(await listIndexedFilePaths(collection)).toContain("kept.txt");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("rechecks the checkout before removing files absent from the earlier census through %p", async run => {
    const project = path.join(root, "checkout");
    const replacement = path.join(root, "replacement");
    const collection = collectionName(projectIdFromPath(project));
    try {
      await writeFiles(project, { "kept.txt": "preserve this point" });
      await indexProject(project);
      await fsp.unlink(path.join(project, "kept.txt"));
      await writeFiles(replacement, { "kept.txt": "preserve this point" });
      let swapped = false;
      await expect(run(project, message => {
        if (!swapped && /^Found \d+ indexable files/.test(message)) {
          swapped = true;
          renameSync(project, path.join(root, "old-checkout"));
          renameSync(replacement, project);
        }
      })).rejects.toThrow(/changed/);
      expect(swapped).toBe(true);
      expect(await listIndexedFilePaths(collection)).toContain("kept.txt");
      expect((await loadProjectHashes(collection))?.has("kept.txt")).toBe(true);
      await run(project);
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("cleans unrelated deletions when a repair file cannot be read through %p", async (run) => {
    const project = path.join(root, "unreadable");
    try {
      await writeFiles(project, { "removed.txt": "remove these chunks" });
      const text = "current source";
      const { collection, points, kept } = await seedMixedFile(project, text);
      await fsp.unlink(path.join(project, "removed.txt"));
      // Lose the repair file after discovery, before its stat/read. The OS
      // returns an actual read error regardless of test user or platform.
      await expect(run(project, message => {
        if (/^Found \d+ indexable files/.test(message)) unlinkSync(path.join(project, "changed.txt"));
      })).rejects.toThrow(/changed\.txt/);
      expect(await points("removed.txt")).toHaveLength(0);
      expect(await points("kept.txt")).toEqual(kept);
      expect(await loadIndexingStatus(collection)).toBe("in-progress");
      expect((await getProjectMetadata(collection))?.filesIndexed).toBe(1);
      const manifest = await loadProjectHashes(collection);
      expect(manifest?.has("removed.txt")).toBe(false);
      expect(manifest?.get("changed.txt")).toBe(hashContent(text));

      await writeFiles(project, { "changed.txt": text });
      expect(await updateProjectIndex(project)).toMatchObject({ updated: 1, chunksCreated: 0 });
      expect(await points("changed.txt")).toHaveLength(1);
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("maintains graphs and context while a separate chunk repair stays unreadable through %p", async (run) => {
    const project = path.join(root, "independent-maintenance");
    const projectId = projectIdFromPath(project);
    const { loadFilePayload } = await import("../../src/services/symbol-graph-store.js");
    const graphFiles = async () => (await loadGraphData(graphCollectionName(projectId)))?.nodes.map(node => node.relativePath);
    const artifactHash = async () => (await loadContextMetadata(contextCollectionName(projectId)))?.find(item => item.name === "notes")?.contentHash;
    try {
      const config = { artifacts: [{ name: "notes", path: "./notes.md", description: "Project notes" }] };
      await writeFiles(project, {
        ".socraticodecontextartifacts.json": JSON.stringify(config), "notes.md": "First notes.",
        "gone.ts": "export function obsoleteFeature() { return 1; }", "keep.ts": "export const keep = 1;",
      });
      await seedMixedFile(project, "current text");
      expect(await graphFiles()).toContain("gone.ts");
      expect(await loadFilePayload(projectId, "gone.ts")).not.toBeNull();
      expect(await artifactHash()).toBe(hashContent("First notes."));
      await fsp.unlink(path.join(project, "gone.ts"));
      const read = fsp.readFile.bind(fsp);
      const unavailable = vi.spyOn(fsp, "readFile").mockImplementation((file, ...args) => {
        if (String(file) === path.join(project, "changed.txt")) return Promise.reject(new Error("repair read failed"));
        return read(file, ...args);
      });
      try {
        for (const text of ["Second notes.", "Third revision of the notes."]) {
          await fsp.writeFile(path.join(project, "notes.md"), text);
          await expect(run(project)).rejects.toThrow(/repair read failed/);
          expect(await graphFiles()).not.toContain("gone.ts");
          expect(await loadFilePayload(projectId, "gone.ts")).toBeNull();
          expect(await artifactHash()).toBe(hashContent(text));
          expect(await loadIndexingStatus(collectionName(projectId))).toBe("in-progress");
        }
      } finally {
        unavailable.mockRestore();
      }
      await run(project);
      expect(await loadIndexingStatus(collectionName(projectId))).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("preserves stored-only chunks until replacement points have landed through %p", async run => {
    const project = path.join(root, "replace-stored-only");
    try {
      const text = "short replacement";
      const { collection, points, kept } = await seedMixedFile(project, text);
      const hashes = await loadProjectHashes(collection);
      const profile = await loadProjectEffectiveProfile(collection);
      if (!hashes || !profile) throw new Error("Fixture metadata missing");
      hashes.delete("changed.txt");
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", profile);
      const original = await points("changed.txt");
      vi.mocked(generateEmbeddings).mockRejectedValueOnce(new Error("embedding unavailable"));
      await expect(run(project)).rejects.toThrow(/embedding unavailable/);
      expect(await points("changed.txt")).toEqual(original);
      expect((await loadProjectHashes(collection))?.has("changed.txt")).toBe(false);
      expect(await loadIndexingStatus(collection)).toBe("in-progress");

      const read = fsp.readFile.bind(fsp);
      const unavailable = vi.spyOn(fsp, "readFile").mockImplementation((file, ...args) => {
        if (String(file) === path.join(project, "changed.txt")) return Promise.reject(new Error("next read failed"));
        return read(file, ...args);
      });
      try {
        await expect(run(project)).rejects.toThrow(/next read failed/);
      } finally {
        unavailable.mockRestore();
      }
      expect(await points("changed.txt")).toEqual(original);
      expect(await loadIndexingStatus(collection)).toBe("in-progress");
      await run(project);
      const restored = await points("changed.txt");
      expect(restored).toHaveLength(1);
      expect(restored[0].payload?.contentHash).toBe(hashContent(text));
      expect(await points("kept.txt")).toEqual(kept);
      expect((await loadProjectHashes(collection))?.get("changed.txt")).toBe(hashContent(text));
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("resumes a stored-only replacement after an applied write and prunes obsolete IDs across pages", async () => {
    const project = path.join(root, "paged-replacement");
    const file = "changed.txt";
    const text = "replacement";
    try {
      const { collection, points, current, kept } = await seedMixedFile(project, text);
      const hashes = await loadProjectHashes(collection);
      const profile = await loadProjectEffectiveProfile(collection);
      const vector = current[0].vector;
      if (!hashes || !profile || !vector) throw new Error("Fixture point or metadata missing");
      hashes.delete(file);
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", profile);
      const client = getClient();
      // The old IDs include points carrying the current file hash. A hash-only
      // delete would retain them, and a single scroll page would miss the tail.
      const extras = Array.from({ length: 1001 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        vector, payload: { relativePath: file, contentHash: hashContent(text) },
      }));
      for (let i = 0; i < extras.length; i += 100) {
        await client.upsert(collection, { wait: true, points: extras.slice(i, i + 100) });
      }
      const apply = client.upsert.bind(client);
      const write = vi.spyOn(client, "upsert").mockImplementation(async (name, request) => {
        const result = await apply(name, request);
        if (name === collection) expect(requestCancellation(project)).toBe(true);
        return result;
      });
      try {
        expect((await updateProjectIndex(project)).cancelled).toBe(true);
      } finally {
        write.mockRestore();
      }
      const count = async () => (await client.count(collection, {
        filter: { must: [{ key: "relativePath", match: { value: file } }] }, exact: true,
      })).count;
      expect(await count()).toBeGreaterThan(1001);
      expect((await loadProjectHashes(collection))?.has(file)).toBe(false);
      await updateProjectIndex(project);
      expect(await count()).toBe(1);
      expect(await points(file)).toEqual(current);
      expect(await points("kept.txt")).toEqual(kept);

      // An empty source legitimately has no replacement chunks to upsert.
      const after = await loadProjectHashes(collection);
      if (!after) throw new Error("Repaired file metadata missing");
      after.delete(file);
      await saveProjectMetadata(collection, project, 1, 1, after, "completed", profile);
      await fsp.writeFile(path.join(project, file), "");
      await indexProject(project);
      expect(await count()).toBe(0);
      expect((await loadProjectHashes(collection))?.get(file)).toBe(hashContent(""));
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("retains files restored under the same root after discovery through %p", async run => {
    const project = path.join(root, "restore-subtree");
    const item = path.join("moved", "orphan.txt");
    const tracked = path.join("moved", "tracked.txt");
    const other = path.join(root, "elsewhere");
    const collection = collectionName(projectIdFromPath(project));
    try {
      await writeFiles(project, { [item]: "stored only", [tracked]: "tracked", "removed.txt": "really removed" });
      await indexProject(project);
      const hashes = await loadProjectHashes(collection);
      const profile = await loadProjectEffectiveProfile(collection);
      if (!hashes || !profile) throw new Error("Fixture metadata missing");
      hashes.delete(item);
      await saveProjectMetadata(collection, project, 2, 2, hashes, "completed", profile);
      await fsp.unlink(path.join(project, "removed.txt"));
      await fsp.rename(path.join(project, "moved"), other);
      let restored = false;
      await expect(run(project, message => {
        if (!restored && /^Found \d+ indexable files/.test(message)) {
          restored = true;
          renameSync(other, path.join(project, "moved"));
        }
      })).rejects.toThrow(/indexable again|returned after discovery/);
      expect(restored).toBe(true);
      expect(await listIndexedFilePaths(collection)).toEqual(new Set([item, tracked]));
      expect((await loadProjectHashes(collection))?.has(item)).toBe(false);
      expect(await loadIndexingStatus(collection)).toBe("in-progress");
      await run(project);
      expect((await loadProjectHashes(collection))?.get(item)).toBe(hashContent("stored only"));
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("still removes excluded descendants when a directory is replaced by a directory symlink", async () => {
    const project = path.join(root, "link-checkout");
    const collection = collectionName(projectIdFromPath(project));
    const relative = path.join("nested", "runner");
    const moved = path.join(root, "outside");
    try {
      await writeFiles(project, { [relative]: "#!/usr/bin/env bash\necho ready\n" });
      await indexProject(project);
      expect(await listIndexedFilePaths(collection)).toContain(relative);
      await fsp.rename(path.join(project, "nested"), moved);
      await fsp.symlink(moved, path.join(project, "nested"), "junction");
      const opened = vi.spyOn(fsp, "open");
      try {
        await updateProjectIndex(project);
        expect(opened.mock.calls.some(([file]) => String(file) === path.join(project, relative))).toBe(false);
      } finally {
        opened.mockRestore();
      }
      expect(await listIndexedFilePaths(collection)).not.toContain(relative);
      expect((await loadProjectHashes(collection))?.has(relative)).toBe(false);
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("keeps tracked and stored-only files when discovery loses access through %p", async (run) => {
    const project = path.join(root, "partial-discovery");
    const collection = collectionName(projectIdFromPath(project));
    const script = "#!/usr/bin/env bash\necho ready\n";
    const tracked = path.join("dir", "tracked.txt");
    const orphan = path.join("dir", "nested", "orphan.txt");
    const excluded = path.join("dir", "excluded.txt");
    try {
      await writeFiles(project, { [tracked]: "tracked", [orphan]: "orphan", [excluded]: "exclude on update", runner: script, "dir-other.txt": "gone", neutral: script });
      await indexProject(project);
      const hashes = await loadProjectHashes(collection);
      const profile = await loadProjectEffectiveProfile(collection);
      if (!hashes || !profile) throw new Error("Fixture metadata missing");
      expect(hashes.size).toBe(6);
      hashes.delete(orphan);
      hashes.delete("runner");
      await saveProjectMetadata(collection, project, 4, 4, hashes, "completed", profile);
      await fsp.writeFile(path.join(project, ".gitignore"), "dir/excluded.txt\n");
      await fsp.unlink(path.join(project, "dir-other.txt"));
      await fsp.writeFile(path.join(project, "neutral"), "plain text\n");

      const denied = () => Object.assign(new Error("permission denied"), { code: "EACCES" });
      const readdir = fsp.readdir.bind(fsp);
      const open = fsp.open.bind(fsp);
      const dirRead = vi.spyOn(fsp, "readdir").mockImplementation((dir, ...args) => {
        if (String(dir) === path.join(project, "dir")) return Promise.reject(denied());
        return readdir(dir, ...args);
      });
      const fileOpen = vi.spyOn(fsp, "open").mockImplementation((file, ...args) => {
        if (String(file) === path.join(project, "runner")) return Promise.reject(denied());
        return open(file, ...args);
      });
      try {
        await expect(run(project)).rejects.toThrow(/permission denied/i);
      } finally {
        fileOpen.mockRestore();
        dirRead.mockRestore();
      }
      expect(await listIndexedFilePaths(collection)).toEqual(new Set([tracked, orphan, "runner"]));
      const pendingHashes = await loadProjectHashes(collection);
      expect(pendingHashes?.get(tracked)).toBe(hashContent("tracked"));
      // A released writer treats an undiscoverable manifest key as deleted.
      // These stored-only paths must remain outside its removal list.
      expect(pendingHashes?.has(orphan)).toBe(false);
      expect(pendingHashes?.has("runner")).toBe(false);
      expect((await loadProjectHashes(collection, true))?.get("runner")).toBe("stored-only-chunk-repair");
      expect(await loadIndexingStatus(collection)).toBe("in-progress");
      await run(project);
      expect(await loadProjectHashes(collection)).toEqual(new Map([
        [tracked, hashContent("tracked")], [orphan, hashContent("orphan")], ["runner", hashContent(script)],
      ]));
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("remembers a stored-only file across a failed repair followed by a discovery failure", async () => {
    const project = path.join(root, "unclassified-after-retry");
    const collection = collectionName(projectIdFromPath(project));
    const runner = path.join(project, "runner");
    const script = "#!/usr/bin/env bash\necho ready\n";
    try {
      await writeFiles(project, { runner: script, "keep.txt": "control" });
      await indexProject(project);
      const hashes = await loadProjectHashes(collection);
      const profile = await loadProjectEffectiveProfile(collection);
      if (!hashes || !profile) throw new Error("Fixture metadata missing");
      hashes.delete("runner");
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", profile);

      const read = fsp.readFile.bind(fsp);
      const failedRepair = vi.spyOn(fsp, "readFile").mockImplementation((file, ...args) => {
        if (String(file) === runner) return Promise.reject(new Error("repair read failed"));
        return read(file, ...args);
      });
      try {
        await expect(updateProjectIndex(project)).rejects.toThrow(/repair read failed/);
      } finally {
        failedRepair.mockRestore();
      }
      expect((await loadProjectHashes(collection))?.has("runner")).toBe(false);

      const open = fsp.open.bind(fsp);
      const failedDiscovery = vi.spyOn(fsp, "open").mockImplementation((file, ...args) => {
        if (String(file) === runner) return Promise.reject(Object.assign(new Error("head read failed"), { code: "EACCES" }));
        return open(file, ...args);
      });
      try {
        await expect(indexProject(project)).rejects.toThrow(/head read failed/);
      } finally {
        failedDiscovery.mockRestore();
      }
      expect((await loadProjectHashes(collection))?.has("runner")).toBe(false);
      expect(await listIndexedFilePaths(collection)).toContain("runner");
      await updateProjectIndex(project);
      expect((await loadProjectHashes(collection))?.get("runner")).toBe(hashContent(script));
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("retains a stored path when the directory entry gives no type and its stat fails", async () => {
    const project = path.join(root, "unknown-entry");
    const file = "item.txt";
    const collection = collectionName(projectIdFromPath(project));
    try {
      await writeFiles(project, { [file]: "retained" });
      await indexProject(project);
      const read = fsp.readdir.bind(fsp);
      const stat = fsp.lstat.bind(fsp);
      const readdir = vi.spyOn(fsp, "readdir").mockImplementation(async (dir, ...args) => {
        const entries = await read(dir, ...args);
        if (String(dir) === project) {
          for (const entry of entries) {
            if (entry.name === file) entry.isFile = () => false;
          }
        }
        return entries;
      });
      const lstat = vi.spyOn(fsp, "lstat").mockImplementation((entry, ...args) => {
        if (String(entry) === path.join(project, file)) throw Object.assign(new Error("stat failed"), { code: "EIO" });
        return stat(entry, ...args);
      });
      try {
        await expect(updateProjectIndex(project)).rejects.toThrow(/stat failed/);
      } finally {
        readdir.mockRestore();
        lstat.mockRestore();
      }
      expect(await listIndexedFilePaths(collection)).toEqual(new Set([file]));
      expect(await loadIndexingStatus(collection)).toBe("in-progress");
      await updateProjectIndex(project);
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("keeps a successor's real Qdrant checkpoint after ownership changes during %p", async run => {
    const project = path.join(root, "successor");
    const projectId = projectIdFromPath(project);
    const collection = collectionName(projectId);
    const lock = await import("../../src/services/lock.js");
    try {
      await writeFiles(project, { "tracked.ts": "export const first = 1;" });
      await indexProject(project);
      await writeFiles(project, { "tracked.ts": "export const first = 2;" });

      const acquire = lock.acquireProjectLock;
      let notifyLoss: ((error: Error) => void | Promise<void>) | undefined;
      const acquisition = vi.spyOn(lock, "acquireProjectLock").mockImplementation((p, operation, callback, options) => {
        if (operation === "index") notifyLoss = callback;
        return acquire(p, operation, callback, options);
      });
      const client = getClient();
      const apply = client.upsert.bind(client);
      let handoff = true;
      const write = vi.spyOn(client, "upsert").mockImplementation(async (name, request) => {
        const result = await apply(name, request);
        if (name === collection && handoff) {
          handoff = false;
          if (!notifyLoss) throw new Error("Index writer did not register its lock callback");
          // Deliver the notification after the submitted write has landed.
          // The successor acquires the actual lock and checkpoints to Qdrant.
          expect(requestCancellation(project)).toBe(true);
          await lock.releaseProjectLock(project, "index", projectId);
          await notifyLoss(new Error("index ownership changed"));
          await writeFiles(project, { "successor.ts": "export const next = 3;" });
          expect((await updateProjectIndex(project)).cancelled).toBe(false);
        }
        return result;
      });
      try {
        expect((await run(project)).cancelled).toBe(true);
        expect(handoff).toBe(false);
      } finally {
        write.mockRestore();
        acquisition.mockRestore();
      }
      expect(getLastCompleted(project)).toMatchObject({ type: "incremental-update" });
      expect(getLastCompleted(project)?.error).toBeUndefined();
      expect((await loadProjectHashes(collection))?.get("successor.ts")).toBe(hashContent("export const next = 3;"));
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("leaves other stored paths untouched after an applied Qdrant deletion is cancelled through %p", async (run) => {
    const project = path.join(root, "cancel-removal");
    const collection = collectionName(projectIdFromPath(project));
    try {
      await writeFiles(project, { "a.txt": "first", "b.txt": "second", "kept.txt": "keep" });
      await indexProject(project);
      const hashes = await loadProjectHashes(collection);
      const profile = await loadProjectEffectiveProfile(collection);
      if (!hashes || !profile) throw new Error("Fixture metadata missing");
      for (const file of ["a.txt", "b.txt"]) {
        hashes.delete(file);
        await fsp.unlink(path.join(project, file));
      }
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", profile);
      const client = getClient();
      const deletePoints = client.delete.bind(client);
      const deletion = vi.spyOn(client, "delete").mockImplementationOnce(async (name, request) => {
        const applied = await deletePoints(name, request);
        expect(applied.status).toBe("completed");
        expect(requestCancellation(project)).toBe(true);
        return applied;
      });
      try {
        expect((await run(project)).cancelled).toBe(true);
        expect(deletion).toHaveBeenCalledTimes(1);
      } finally {
        deletion.mockRestore();
      }
      const remaining = await listIndexedFilePaths(collection);
      expect(remaining.size).toBe(2);
      expect(remaining.has("kept.txt")).toBe(true);
      expect(await loadIndexingStatus(collection)).toBe("in-progress");
      await run(project);
      expect(await listIndexedFilePaths(collection)).toEqual(new Set(["kept.txt"]));
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("reports a stale point at a current ID even if the count and completed manifest are unchanged", async () => {
    const project = path.join(root, "same-count");
    const collection = collectionName(projectIdFromPath(project));
    const file = "tracked.txt";
    const text = (word: string) => Array.from({ length: 250 }, (_, i) => `${word} content for source line ${i}.`).join("\n");
    const points = async () => (await getClient().scroll(collection, { limit: 100, with_payload: true, with_vector: true })).points;
    try {
      await writeFiles(project, { [file]: text("older") });
      await indexProject(project);
      const older = await points();
      await writeFiles(project, { [file]: text("newer") });
      await updateProjectIndex(project);
      await updateProjectIndex(project);
      const current = await points();
      const old = older.find(point => current.some(p => p.id === point.id));
      if (!old?.vector || current.length < 2) throw new Error("Expected multiple chunks with an overlapping point ID");
      const before = await getProjectMetadata(collection);
      const hashes = await loadProjectHashes(collection);
      await getClient().upsert(collection, { wait: true, points: [{ id: old.id, vector: old.vector, payload: old.payload }] });
      expect((await points()).length).toBe(current.length);
      expect(await getProjectMetadata(collection)).toEqual(before);
      expect(await loadProjectHashes(collection)).toEqual(hashes);
      const inconsistent = await points();
      await expect(updateProjectIndex(project)).rejects.toThrow(/tracked\.txt.+missing current chunks/);
      expect(await points()).toEqual(inconsistent);
      expect(await loadProjectHashes(collection)).toEqual(hashes);
      expect(await loadIndexingStatus(collection)).toBe("in-progress");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("preserves a legacy layout and reports a mismatch if it also contains an obsolete revision", async () => {
    const project = path.join(root, "partial-current-excerpt");
    const relativePath = "tracked.ts";
    const source = ["function probe() {", ...Array.from({ length: 100 }, (_, i) => `  const a${i} = ${i};`), "}"].join("\n");
    const collection = collectionName(projectIdFromPath(project));
    const client = getClient();
    const points = async () => (await client.scroll(collection, { with_payload: true, with_vector: true, limit: 10 })).points;
    try {
      await writeFiles(project, { [relativePath]: source });
      await indexProject(project);
      const current = await points();
      const point = current[0];
      if (current.length !== 1 || !point?.vector || !point.payload) throw new Error("Expected one AST chunk");
      const vector = point.vector;
      const profile = await loadProjectEffectiveProfile(collection);
      const hashes = await loadProjectHashes(collection);
      if (!profile || !hashes) throw new Error("Expected the saved profile and file hash");
      // The line-based fallback can share the AST chunk's ID but cover fewer lines.
      const previousLayout = chunkFileContent("fallback.txt", relativePath, source);
      expect(previousLayout).toHaveLength(2);
      expect(previousLayout[0].id).toBe(point.id);
      expect(previousLayout[0].content).not.toBe(point.payload.content);
      await client.upsert(collection, { wait: true, points: previousLayout.map(chunk => ({
        id: chunk.id, vector, payload: { ...point.payload, content: chunk.content, startLine: chunk.startLine, endLine: chunk.endLine },
      })) });
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", profile);
      const compatible = await points();
      expect(await updateProjectIndex(project)).toMatchObject({ updated: 0, chunksCreated: 0 });
      expect(await points()).toEqual(compatible);

      const olderSource = Array.from({ length: 210 }, (_, i) => `Older line ${i}.`).join("\n");
      const obsolete = chunkFileContent("fallback.txt", relativePath, olderSource).at(-1);
      if (!obsolete || compatible.some(p => p.id === obsolete.id)) throw new Error("Expected an obsolete tail chunk");
      await client.upsert(collection, { wait: true, points: [{
        id: obsolete.id, vector, payload: { ...point.payload, content: obsolete.content, startLine: obsolete.startLine,
          endLine: obsolete.endLine },
      }] });
      await expect(updateProjectIndex(project)).rejects.toThrow(/tracked\.ts.+missing current chunks/);
      await client.delete(collection, { points: [obsolete.id], wait: true });
      expect(await updateProjectIndex(project)).toMatchObject({ updated: 0, chunksCreated: 0 });
      expect(await points()).toEqual(compatible);

      await client.upsert(collection, { wait: true, points: [{
        id: obsolete.id, vector, payload: { ...point.payload, content: obsolete.content, startLine: obsolete.startLine,
          endLine: obsolete.endLine, contentHash: hashContent(olderSource) },
      }] });
      const before = await points();
      await expect(updateProjectIndex(project)).rejects.toThrow(/tracked\.ts.+missing current chunks/);
      expect(await points()).toEqual(before);

      // Once the retained excerpt is complete, the remaining fallback chunk is
      // redundant even though it has the same hash and the old index has no layout.
      await client.delete(collection, { points: [obsolete.id], wait: true });
      await client.upsert(collection, { wait: true, points: [{ id: point.id, vector, payload: point.payload }] });
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", profile);
      expect(await points()).toHaveLength(2);
      expect(await updateProjectIndex(project)).toMatchObject({ updated: 1, chunksCreated: 0 });
      expect(await points()).toEqual(current);
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("verifies current point IDs before pruning surplus through %p", async run => {
    const project = path.join(root, "wrong-layout");
    const collection = collectionName(projectIdFromPath(project));
    try {
      await writeFiles(project, { "normal.ts": "export const healthy = 1;", "tracked.txt": "current source" });
      await indexProject(project);
      const client = getClient();
      const points = async () => (await client.scroll(collection, { limit: 100, with_payload: true, with_vector: true })).points;
      const original = await points();
      const correct = original.find(point => point.payload?.relativePath === "tracked.txt");
      if (!correct?.vector) throw new Error("Fixture chunk missing");
      for (const legacy of [false, true]) {
        if (legacy) {
          const hashes = await loadProjectHashes(collection);
          const profile = await loadProjectEffectiveProfile(collection);
          if (!hashes || !profile) throw new Error("Fixture metadata missing");
          await saveProjectMetadata(collection, project, 2, 2, hashes, "completed", profile);
          const legacyProofs = new Map<string, string>();
          await loadIndexingStatus(collection, legacyProofs);
          expect(legacyProofs.size).toBe(0);
        }
        // The count and both file hashes stay current, but the stored start
        // position is not one the active chunker emits for this file.
        await client.delete(collection, { wait: true, points: [correct.id] });
        await client.upsert(collection, { wait: true, points: [{
          id: "00000000-0000-4000-8000-000000000099", vector: correct.vector,
          payload: { ...correct.payload, startLine: 99, content: "superseded excerpt",
            ...(legacy ? { contentHash: hashContent("superseded excerpt") } : {}) },
        }] });
        const inconsistent = await points();
        expect(inconsistent).toHaveLength(original.length);
        vi.mocked(generateEmbeddings).mockClear();
        await expect(run(project)).rejects.toThrow(/tracked\.txt.+missing current chunks/);
        expect(await points()).toEqual(inconsistent);
        await client.upsert(collection, { wait: true, points: [{ id: correct.id, vector: correct.vector, payload: correct.payload }] });
        await run(project);
        expect(generateEmbeddings).not.toHaveBeenCalled();
        expect(await points()).toEqual(original);
        const proofs = new Map<string, string>();
        await loadIndexingStatus(collection, proofs);
        expect(proofs.get("tracked.txt")).toMatch(/^[0-9a-f]{16}:[0-9a-f]{64}$/);
        vi.mocked(generateEmbeddings).mockClear();
        await run(project);
        expect(generateEmbeddings).not.toHaveBeenCalled();
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("keeps an unreadable legacy manifest entry with missing points pending through %p", async run => {
    const project = path.join(root, "missing-points");
    const lost = "lost.txt";
    const collection = collectionName(projectIdFromPath(project));
    try {
      for (const withControl of [true, false]) {
        await writeFiles(project, { [lost]: "recover this source", "kept.txt": "keep this source" });
        await indexProject(project);
        if (!withControl) {
          await fsp.unlink(path.join(project, "kept.txt"));
          await updateProjectIndex(project);
        }
        await simulateInterruptedRemoval(collection, project, lost);
        const read = fsp.readFile.bind(fsp);
        const blocked = vi.spyOn(fsp, "readFile").mockImplementation((file, ...args) => {
          if (String(file) === path.join(project, lost)) return Promise.reject(new Error("tracked source remains unreadable"));
          return read(file, ...args);
        });
        try {
          await expect(run(project)).rejects.toThrow(/tracked source remains unreadable/);
          expect((await loadProjectHashes(collection))?.get(lost)).toBe("pending-chunk-repair");
          expect(await loadIndexingStatus(collection)).toBe("in-progress");
        } finally {
          blocked.mockRestore();
        }
        await run(project);
        expect(await listIndexedFilePaths(collection)).toContain(lost);
        expect(await loadIndexingStatus(collection)).toBe("completed");
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("keeps stored chunks when the repair checkout is replaced during embedding through %p", async run => {
    const project = path.join(root, "repair-checkout");
    const moved = path.join(root, "original-checkout");
    const { points } = await seedMixedFile(project, "first current version");
    const before = await points("changed.txt");
    await fsp.writeFile(path.join(project, "changed.txt"), "another revision");
    vi.mocked(generateEmbeddings).mockImplementationOnce(async texts => {
      await fsp.rename(project, moved);
      await writeFiles(project, { "changed.txt": "replacement checkout" });
      return texts.map(() => Array.from({ length: DIMENSIONS }, () => 0.2));
    });
    try {
      await expect(run(project)).rejects.toThrow(/changed during discovery or indexing/);
      expect(await points("changed.txt")).toEqual(before);
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("recomputes an empty layout when a recreated collection uses a different chunking profile", async () => {
    const project = path.join(root, "recreated-index");
    await writeFiles(project, { "keep.txt": "keep" });
    const collection = collectionName(projectIdFromPath(project));
    try {
      await indexProject(project);
      const profile = await loadProjectEffectiveProfile(collection);
      const hashes = await loadProjectHashes(collection);
      if (!profile || !hashes) throw new Error("Missing fixture metadata");
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", {
        ...profile, indexFormatVersion: 1, maxChunkChars: 16,
      });
      // The old truncating profile sees only spaces. The new profile retains the text.
      await writeFiles(project, { "indented.txt": `${" ".repeat(32)}visible text` });
      await updateProjectIndex(project);
      expect(await listIndexedFilePaths(collection)).toEqual(new Set(["keep.txt"]));
      expect((await loadProjectHashes(collection))?.has("indented.txt")).toBe(true);
      await getClient().deleteCollection(collection);
      await updateProjectIndex(project);
      expect(await listIndexedFilePaths(collection)).toEqual(new Set(["keep.txt", "indented.txt"]));
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("prunes an obsolete format-1 chunk when a minified boundary splits a surrogate pair", async () => {
    const project = path.join(root, "legacy-surrogate-boundary");
    const file = "bundle.js";
    // One long line with no boundary character: the legacy chunker cuts at the
    // 600-char cap, between the halves of the emoji, and Qdrant stores U+FFFD.
    const current = `${"a".repeat(599)}😀${"b".repeat(1000)}`;
    const older = `${current}${"c".repeat(1200)}`;
    const collection = collectionName(projectIdFromPath(project));
    const client = getClient();
    const points = async () => (await client.scroll(collection, {
      filter: { must: [{ key: "relativePath", match: { value: file } }] },
      with_payload: true, with_vector: true, limit: 100,
    })).points;
    try {
      await writeFiles(project, { "keep.txt": "keep" });
      await indexProject(project);
      const profile = await loadProjectEffectiveProfile(collection);
      const hashes = await loadProjectHashes(collection);
      if (!profile || !hashes) throw new Error("Missing fixture metadata");
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", {
        ...profile, indexFormatVersion: 1, maxChunkChars: 600,
      });
      await writeFiles(project, { [file]: older });
      await updateProjectIndex(project);
      const old = await points();
      await writeFiles(project, { [file]: current });
      await updateProjectIndex(project);
      const stored = await points();
      expect(stored.length).toBeGreaterThan(1);
      const texts = stored.map(point => String(point.payload?.content));
      expect(texts.some(text => text.endsWith("�"))).toBe(true);
      expect(texts.some(text => text.startsWith("�"))).toBe(true);
      const obsolete = old.find(point => !stored.some(({ id }) => id === point.id));
      if (!obsolete?.vector) throw new Error("Expected an obsolete tail chunk");

      // The obsolete revision returns beside the current points and manifest.
      await client.upsert(collection, { wait: true, points: [{ id: obsolete.id, vector: obsolete.vector, payload: obsolete.payload }] });
      expect(await points()).toHaveLength(stored.length + 1);
      expect((await loadProjectHashes(collection))?.get(file)).toBe(hashContent(current));

      await updateProjectIndex(project);
      expect(await points()).toEqual(stored);
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("leaves a healthy HEEx file alone when template regions share a stored point ID", async () => {
    const project = path.join(root, "same-line-regions");
    const file = "view.heex";
    const lines = Array.from({ length: 125 }, (_, i) => `<p>${i}</p>`).join("\n");
    const source = `<section>one</section><section>\n${lines}\n</section>`;
    const { ensureElixirTemplateParsers } = await import("../../src/services/elixir-templates.js");
    expect(await ensureElixirTemplateParsers()).toBe(true);
    const chunks = chunkFileContent(path.join(project, file), file, source);
    expect(new Set(chunks.map(c => c.id)).size).toBeLessThan(chunks.length);
    await writeFiles(project, { [file]: source });
    try {
      await indexProject(project);
      vi.mocked(generateEmbeddings).mockClear();
      expect((await updateProjectIndex(project)).updated).toBe(0);
      expect(generateEmbeddings).not.toHaveBeenCalled();
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each(["branch", "colliding branch", "directory"] as const)("preserves the selected index if the %s changes during its audit", async change => {
    process.env.SOCRATICODE_BRANCH_AWARE = String(change !== "directory");
    const project = path.join(root, "selected-branch");
    const original = path.join(root, "original-directory");
    const firstBranch = change === "colliding branch" ? "topic/one" : "main";
    const nextBranch = change === "colliding branch" ? "topic_one" : "other";
    await writeFiles(project, { "main.txt": "only on main", "both.txt": "both branches" });
    git(project, "init", "-b", firstBranch);
    git(project, "add", ".");
    git(project, "commit", "-m", "Initial files");
    git(project, "checkout", "-b", nextBranch);
    git(project, "rm", "main.txt");
    git(project, "commit", "-m", "Remove main file on other branch");
    git(project, "checkout", firstBranch);
    const collection = collectionName(projectIdFromPath(project));
    try {
      await indexProject(project);
      const profile = await loadProjectEffectiveProfile(collection);
      const hashes = await loadProjectHashes(collection);
      if (!profile || !hashes) throw new Error("Missing fixture metadata");
      hashes.delete("main.txt");
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", profile);
      const client = getClient();
      const scroll = client.scroll.bind(client);
      let switched = false;
      const audit = vi.spyOn(client, "scroll").mockImplementation(async (name, request) => {
        const result = await scroll(name, request);
        if (name === collection && !switched) {
          switched = true;
          if (change !== "directory") {
            git(project, "checkout", nextBranch);
          } else {
            await fsp.rename(project, original);
            await writeFiles(project, { "both.txt": "replacement directory" });
          }
        }
        return result;
      });
      try {
        await expect(updateProjectIndex(project)).rejects.toThrow(/checkout changed|index identity changed|changed during discovery/i);
        expect(switched).toBe(true);
        expect(await listIndexedFilePaths(collection)).toContain("main.txt");
      } finally {
        audit.mockRestore();
      }
    } finally {
      if (await exists(original)) {
        await fsp.rename(project, path.join(root, "replacement-directory"));
        await fsp.rename(original, project);
      } else {
        git(project, "checkout", firstBranch);
      }
      await cleanupTestCollections(project);
    }
  });

  it("preserves a file restored during the final root check before deleting its points", async () => {
    const project = path.join(root, "restored-before-delete");
    const collection = collectionName(projectIdFromPath(project));
    const file = path.join(project, "tracked.txt");
    await writeFiles(project, { "tracked.txt": "original" });
    try {
      await indexProject(project);
      await fsp.unlink(file);
      const access = fsp.access.bind(fsp);
      let restored = false;
      const check = vi.spyOn(fsp, "access").mockImplementation(async (target, mode) => {
        await access(target, mode);
        if (!restored && target === project && getIndexingProgress(project)?.phase === "removing deleted files") {
          restored = true;
          await fsp.writeFile(file, "original");
        }
      });
      try {
        await expect(updateProjectIndex(project)).rejects.toThrow(/indexable again/);
        expect(restored).toBe(true);
        expect(await listIndexedFilePaths(collection)).toContain("tracked.txt");
      } finally {
        check.mockRestore();
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("keeps a point rewritten by a successor before a previously submitted repair delete is applied", async () => {
    const project = path.join(root, "late-repair-delete");
    const { collection, points, current } = await seedMixedFile(project, "short replacement");
    const old = (await points("changed.txt")).find(point => !current.some(p => p.id === point.id));
    if (!old?.vector) throw new Error("Expected an obsolete point");
    const restored = { id: old.id, vector: old.vector, payload: old.payload };
    const client = getClient();
    const remove = client.delete.bind(client);
    let owned = true;
    const delayed = vi.spyOn(client, "delete").mockImplementationOnce(async (name, request) => {
      // The successor restores the earlier revision, including the same ID, hash and text.
      owned = false;
      await client.upsert(name, { wait: true, points: [restored] });
      return remove(name, request);
    });
    try {
      const { pruneSupersededFileChunks } = await import("../../src/services/qdrant.js");
      expect(await pruneSupersededFileChunks(collection, "changed.txt", new Set(current.map(p => String(p.id))), () => owned, async () => {})).toBe(false);
      expect(delayed).toHaveBeenCalledTimes(1);
      expect((await points("changed.txt")).find(p => p.id === old.id)).toEqual(old);
    } finally {
      delayed.mockRestore();
      await cleanupTestCollections(project);
    }
  });

  it("keeps the previous checkpoint when a delayed mark prevents an obsolete point from being deleted", async () => {
    const project = path.join(root, "late-repair-mark");
    const { collection, points, current } = await seedMixedFile(project, "current file");
    const old = (await points("changed.txt")).find(point => !current.some(p => p.id === point.id));
    if (!old) throw new Error("Expected an obsolete point");
    const client = getClient();
    const remove = client.delete.bind(client);
    const checkpoint = await getProjectMetadata(collection);
    const overlap = vi.spyOn(client, "delete").mockImplementationOnce(async (name, request) => {
      // A mark submitted by the old owner arrives after the current owner's mark.
      await client.setPayload(name, {
        wait: true, points: [old.id], payload: { socraticodePruneToken: "prior-writer" },
      });
      return remove(name, request);
    });
    try {
      await expect(updateProjectIndex(project)).rejects.toThrow(/obsolete chunks remain/);
      expect(overlap).toHaveBeenCalledTimes(1);
      expect(await getProjectMetadata(collection)).toEqual(checkpoint);
      expect((await points("changed.txt")).map(p => p.id)).toContain(old.id);
      await updateProjectIndex(project);
      expect(await points("changed.txt")).toEqual(current);
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      overlap.mockRestore();
      await cleanupTestCollections(project);
    }
  });

  it("repairs an existing collection that requires indexed filters for updates", async () => {
    const project = path.join(root, "strict-repair");
    const { collection, points, current } = await seedMixedFile(project, "current file");
    const client = getClient();
    try {
      await client.updateCollection(collection, { strict_mode_config: { enabled: true, unindexed_filtering_update: false } });
      expect((await client.getCollection(collection)).payload_schema?.socraticodePruneToken).toBeUndefined();
      await updateProjectIndex(project);
      expect(await points("changed.txt")).toEqual(current);
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("keeps the original points when an empty repair gains content before pruning", async () => {
    const project = path.join(root, "empty-repair-changed");
    const { collection, points } = await seedMixedFile(project, "");
    const before = await points("changed.txt");
    const checkpoint = await getProjectMetadata(collection);
    const db = await import("../../src/services/qdrant.js");
    const prune = db.pruneSupersededFileChunks;
    const intercepted = vi.spyOn(db, "pruneSupersededFileChunks").mockImplementationOnce(async (...args) => {
      await fsp.writeFile(path.join(project, "changed.txt"), "restored before pruning");
      return prune(...args);
    });
    try {
      await expect(updateProjectIndex(project)).rejects.toThrow(/changed during repair/);
      expect(await points("changed.txt")).toEqual(before);
      expect(await getProjectMetadata(collection)).toEqual(checkpoint);
      await updateProjectIndex(project);
      expect((await loadProjectHashes(collection))?.get("changed.txt")).toBe(hashContent("restored before pruning"));
      expect((await points("changed.txt")).map(p => p.payload?.content)).toEqual(["restored before pruning"]);
    } finally {
      intercepted.mockRestore();
      await cleanupTestCollections(project);
    }
  });

  it("rechecks an absent file after confirming the identity of its root", async () => {
    const project = path.join(root, "late-restore");
    const file = path.join(project, "tracked.txt");
    await writeFiles(project, { "tracked.txt": "restored" });
    const collection = collectionName(projectIdFromPath(project));
    try {
      await indexProject(project);
      await fsp.unlink(file);
      const config = await import("../../src/config.js");
      const lookup = config.projectIdFromPath;
      const deletion = vi.spyOn(getClient(), "delete");
      let checks = 0;
      const identity = vi.spyOn(config, "projectIdFromPath").mockImplementation((dir, branch) => {
        const result = lookup(dir, branch);
        if (dir === project && getIndexingProgress(project)?.phase === "removing deleted files" && ++checks === 2) {
          writeFileSync(file, "restored");
        }
        return result;
      });
      try {
        await expect(updateProjectIndex(project)).rejects.toThrow(/indexable again/);
        expect(deletion).not.toHaveBeenCalledWith(collection, expect.anything());
        expect(await listIndexedFilePaths(collection)).toContain("tracked.txt");
      } finally {
        identity.mockRestore();
        deletion.mockRestore();
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("binds the final extensionless read to the file whose points would be deleted", async () => {
    const project = path.join(root, "extensionless-parent");
    const live = path.join(project, "tasks");
    const saved = path.join(root, "saved-tasks");
    const other = path.join(root, "plain-tasks");
    const file = path.join(live, "run-task");
    await writeFiles(live, { "run-task": "#!/usr/bin/env bash\necho ready\n" });
    await writeFiles(other, { "run-task": "plain text" });
    const collection = collectionName(projectIdFromPath(project));
    try {
      await indexProject(project);
      await fsp.rename(live, saved);
      const open = fsp.open.bind(fsp);
      const deletion = vi.spyOn(getClient(), "delete");
      let restored = false;
      let switched = false;
      const probe = vi.spyOn(fsp, "open").mockImplementation(async (candidate, ...args) => {
        if (candidate !== file || !restored || switched) return open(candidate, ...args);
        switched = true;
        renameSync(live, saved);
        renameSync(other, live);
        try {
          return await open(candidate, ...args);
        } finally {
          renameSync(live, other);
          renameSync(saved, live);
        }
      });
      try {
        await expect(updateProjectIndex(project, msg => {
          if (!restored && /^Found \d+ indexable files/.test(msg)) {
            renameSync(saved, live);
            restored = true;
          }
        })).rejects.toThrow(/eligibility check/);
        expect(switched).toBe(true);
        expect(deletion).not.toHaveBeenCalledWith(collection, expect.anything());
        expect(await listIndexedFilePaths(collection)).toContain("tasks/run-task");
      } finally {
        probe.mockRestore();
        deletion.mockRestore();
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("uses distinct storage identities for separate test directories", () => {
    expect(projectIdFromPath(path.join(root, "first"))).not.toBe(projectIdFromPath(path.join(root, "second")));
  });

  it("keeps a Git target's stored file if the checkout changes during the final extensionless probe", async () => {
    const project = path.join(root, "extensionless-checkout");
    const file = path.join(project, "run-task");
    await writeFiles(project, { "run-task": "#!/usr/bin/env bash\necho ready\n" });
    git(project, "init", "-b", "main");
    git(project, "add", "run-task");
    git(project, "commit", "-m", "Add script");
    git(project, "branch", "other");
    const collection = collectionName(projectIdFromPath(project));
    try {
      await indexProject(project);
      expect(await listIndexedFilePaths(collection)).toContain("run-task");
      await fsp.writeFile(file, "plain text");
      git(project, "add", "run-task");
      git(project, "commit", "-m", "Retire script");
      const target = gitRefreshTarget(project, await readGitState(project), false);
      const detector = await import("../../src/services/extensionless.js");
      const readHead = detector.readOpenFileHead;
      let switched = false;
      const probe = vi.spyOn(detector, "readOpenFileHead").mockImplementation(async (...args) => {
        const result = await readHead(...args);
        if (!switched && getIndexingProgress(project)?.phase === "removing deleted files") {
          switched = true;
          git(project, "checkout", "other");
        }
        return result;
      });
      try {
        await expect(updateProjectIndex(project, undefined, undefined, target)).rejects.toThrow(/Git checkout changed/);
        expect(switched).toBe(true);
        expect(await listIndexedFilePaths(collection)).toContain("run-task");
      } finally {
        probe.mockRestore();
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("does not submit a completed checkpoint after a stop at write admission through %p", async run => {
    const project = path.join(root, "stop-before-completion");
    await writeFiles(project, { "file.txt": "source" });
    try {
      await indexProject(project);
      const db = await import("../../src/services/qdrant.js");
      const save = db.saveProjectMetadata;
      let stopped = false;
      const metadata = vi.spyOn(db, "saveProjectMetadata").mockImplementation(async (...args) => {
        if (args[5] === "completed") stopped = requestCancellation(project);
        return save(...args);
      });
      const client = getClient();
      const writes = vi.spyOn(client, "upsert");
      try {
        expect((await run(project)).cancelled).toBe(true);
        expect(stopped).toBe(true);
        const completed = writes.mock.calls.some(([, body]) =>
          "points" in body && body.points.some(point => point.payload?.indexingStatus === "completed"));
        expect(completed).toBe(false);
      } finally {
        writes.mockRestore();
        metadata.mockRestore();
      }
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("keeps an accepted stop with its writer when another branch starts at the same path", async () => {
    process.env.SOCRATICODE_BRANCH_AWARE = "true";
    const project = path.join(root, "overlapping-branches");
    await writeFiles(project, { "changed.txt": "before the edit" });
    git(project, "init", "-b", "main");
    git(project, "add", "changed.txt");
    git(project, "commit", "-m", "Initial file");
    const firstCollection = collectionName(projectIdFromPath(project));
    await indexProject(project);
    const before = await loadProjectHashes(firstCollection);
    await fsp.writeFile(path.join(project, "changed.txt"), "after the edit");

    const db = await import("../../src/services/qdrant.js");
    const lookup = db.getCollectionInfo;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let entered!: () => void;
    const atLookup = new Promise<void>(resolve => { entered = resolve; });
    const probe = vi.spyOn(db, "getCollectionInfo").mockImplementationOnce(async name => {
      entered();
      await gate;
      return lookup(name);
    });
    const first = updateProjectIndex(project);
    try {
      await Promise.race([atLookup, first.then(() => { throw new Error("First update ended before the collection lookup"); })]);
      expect(requestCancellation(project)).toBe(true);
      git(project, "checkout", "-b", "other");
      expect(collectionName(projectIdFromPath(project))).not.toBe(firstCollection);
      expect((await updateProjectIndex(project)).cancelled).toBe(false);
      resume();
      expect((await first).cancelled).toBe(true);
      expect(await loadProjectHashes(firstCollection)).toEqual(before);
    } finally {
      resume();
      probe.mockRestore();
      await first;
      await cleanupTestCollections(project);
      git(project, "checkout", "main");
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("stops repair pruning if Git switches branches during the replacement upsert through %p", async run => {
    const project = path.join(root, "switch-before-prune");
    await fsp.mkdir(project);
    git(project, "init", "-b", "main");
    git(project, "commit", "--allow-empty", "-m", "Fixture");
    try {
      const { collection, points, current, restorePreviousCheckpoint } = await seedMixedFile(project, "current source");
      await restorePreviousCheckpoint();
      const before = await points("changed.txt");
      const target = gitRefreshTarget(project, await readGitState(project), false);
      const client = getClient();
      const apply = client.upsert.bind(client);
      let switched = false;
      const write = vi.spyOn(client, "upsert").mockImplementation(async (name, request) => {
        const result = await apply(name, request);
        if (name === collection && !switched) {
          git(project, "checkout", "-b", "other");
          switched = true;
        }
        return result;
      });
      try {
        await expect(run(project, undefined, undefined, target)).rejects.toThrow(/Git checkout changed/);
        expect(switched).toBe(true);
        expect(await points("changed.txt")).toEqual(before);
        expect(await loadIndexingStatus(collection)).toBe("in-progress");
      } finally {
        write.mockRestore();
      }
      git(project, "checkout", "main");
      await run(project, undefined, undefined, target);
      expect(await points("changed.txt")).toEqual(current);
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("keeps a tracked repair through empty-collection retries using %p", async run => {
    const project = path.join(root, "last-chunk");
    const collection = collectionName(projectIdFromPath(project));
    const file = "changed.txt";
    try {
      const { points, restorePreviousCheckpoint } = await seedMixedFile(project, "current file");
      await restorePreviousCheckpoint();
      await fsp.unlink(path.join(project, "kept.txt"));
      await deleteFileChunks(collection, "kept.txt", true);
      const before = await points(file);
      vi.mocked(generateEmbeddings).mockRejectedValueOnce(new Error("embedding interrupted"));
      await expect(run(project)).rejects.toThrow(/embedding interrupted/);
      expect(await points(file)).toEqual(before);
      // Reproduce a checkpoint left by a writer that had already deleted its
      // last points before its embedding request failed.
      await deleteFileChunks(collection, file, true);
      expect(await points(file)).toHaveLength(0);
      expect((await loadProjectHashes(collection))?.get(file)).toBe("pending-chunk-repair");
      const read = fsp.readFile.bind(fsp);
      const blocked = vi.spyOn(fsp, "readFile").mockImplementation((source, ...args) => {
        if (String(source) === path.join(project, file)) return Promise.reject(new Error("file remains unreadable"));
        return read(source, ...args);
      });
      try {
        for (let retry = 0; retry < 2; retry++) {
          await expect(run(project)).rejects.toThrow(/file remains unreadable/);
          expect((await loadProjectHashes(collection))?.get(file)).toBe("pending-chunk-repair");
          expect(await loadIndexingStatus(collection)).toBe("in-progress");
        }
      } finally {
        blocked.mockRestore();
      }
      await run(project);
      expect(await points(file)).toHaveLength(1);
      expect(await loadIndexingStatus(collection)).toBe("completed");
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("recovers the durable unclaimed-path checkpoint when a process stops after its last point was deleted", async () => {
    const project = path.join(root, "empty-unclaimed");
    const collection = collectionName(projectIdFromPath(project));
    const file = "pending.txt";
    try {
      await writeFiles(project, { [file]: "live source" });
      await indexProject(project);
      const profile = await loadProjectEffectiveProfile(collection);
      if (!profile) throw new Error("Fixture profile missing");
      await saveProjectMetadata(collection, project, 1, 0, new Map([[file, "stored-only-chunk-repair"]]), "in-progress", profile);
      expect((await loadProjectHashes(collection))?.has(file)).toBe(false);
      await deleteFileChunks(collection, file, true);
      const read = fsp.readFile.bind(fsp);
      const blocked = vi.spyOn(fsp, "readFile").mockImplementation((source, ...args) => {
        if (String(source) === path.join(project, file)) return Promise.reject(new Error("pending source unreadable"));
        return read(source, ...args);
      });
      try {
        await expect(updateProjectIndex(project)).rejects.toThrow(/pending source unreadable/);
        expect((await loadProjectHashes(collection))?.get(file)).toBe("pending-chunk-repair");
        expect(await loadIndexingStatus(collection)).toBe("in-progress");
      } finally {
        blocked.mockRestore();
      }
      await updateProjectIndex(project);
      expect((await loadProjectHashes(collection))?.get(file)).toBe(hashContent("live source"));
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([
    [indexProject, false], [updateProjectIndex, false], [indexProject, true], [updateProjectIndex, true],
  ] as const)("recovers a file after Qdrant applied its deletion through %p, lost response %s", async (run, lostResponse) => {
    const project = path.join(root, "after-removal");
    const collection = collectionName(projectIdFromPath(project));
    const file = "returning.txt";
    const absolute = path.join(project, file);
    try {
      await writeFiles(project, { [file]: "previous source", "keep.txt": "control" });
      await indexProject(project);
      const hashes = await loadProjectHashes(collection);
      const profile = await loadProjectEffectiveProfile(collection);
      if (!hashes || !profile) throw new Error("Fixture metadata missing");
      hashes.delete(file);
      await saveProjectMetadata(collection, project, 1, 1, hashes, "completed", profile);
      await fsp.unlink(absolute);
      const client = getClient();
      const apply = client.delete.bind(client);
      const removal = vi.spyOn(client, "delete").mockImplementationOnce(async (name, args) => {
        const result = await apply(name, args);
        expect(result.status).toBe("completed");
        await fsp.writeFile(absolute, "returned source");
        if (lostResponse) throw new Error("delete acknowledgement lost");
        return result;
      });
      try {
        await expect(run(project)).rejects.toThrow(/indexable again/);
      } finally {
        removal.mockRestore();
      }
      expect(await listIndexedFilePaths(collection)).not.toContain(file);
      expect((await loadProjectHashes(collection))?.get(file)).toBe("pending-chunk-repair");
      const read = fsp.readFile.bind(fsp);
      const blocked = vi.spyOn(fsp, "readFile").mockImplementation((source, ...args) => {
        if (String(source) === absolute) return Promise.reject(new Error("returned file unavailable"));
        return read(source, ...args);
      });
      try {
        for (let retry = 0; retry < 2; retry++) {
          await expect(run(project)).rejects.toThrow(/returned file unavailable/);
          expect(await loadIndexingStatus(collection)).toBe("in-progress");
        }
      } finally {
        blocked.mockRestore();
      }
      await run(project);
      expect(await listIndexedFilePaths(collection)).toContain(file);
      expect((await loadProjectHashes(collection))?.get(file)).toBe(hashContent("returned source"));
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it("leaves a healthy completed index alone", async () => {
    // The reconciliation must not become a reason to re-embed a clean index:
    // records and chunks that agree with the file require no new embeddings.
    const project = path.join(root, "healthy");
    await fsp.mkdir(project, { recursive: true });
    await writeFiles(project, { "a.ts": "export const a = 1;\n" });

    try {
      await indexProject(project);
      const collection = collectionName(projectIdFromPath(path.resolve(project)));
      const before = await loadProjectHashes(collection);

      const result = await updateProjectIndex(project);

      expect(result).toMatchObject({ added: 0, updated: 0, chunksCreated: 0 });
      expect((await loadProjectHashes(collection))?.size).toBe(before?.size);
    } finally {
      await cleanupTestCollections(project).catch(() => undefined);
    }
  }, 180_000);
});
