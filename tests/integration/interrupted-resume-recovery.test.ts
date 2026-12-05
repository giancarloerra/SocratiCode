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
import { renameSync, unlinkSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:timers/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn(actual.setTimeout) };
});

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
const { ensureQdrantReady } = await import("../../src/services/docker.js");
const { getLastCompleted, hashContent, indexProject, isIndexingInProgress, requestCancellation, updateProjectIndex } = await import("../../src/services/indexer.js");
const { generateEmbeddings } = await import("../../src/services/embeddings.js");
const { getWatchedProjects, isWatching, startWatchingAutomatically, stopWatching, withRepairWatcher } = await import("../../src/services/watcher.js");
const { handleIndexTool } = await import("../../src/tools/index-tools.js");
const { gitRefreshTarget, readGitState } = await import("../../src/services/git-state.js");
const { git } = await import("../helpers/git.js");
const {
  deleteContextMetadata,
  deleteFileChunks,
  deleteGraphData,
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
    return { collection, points, current, kept };
  }

  it.each([indexProject, updateProjectIndex])("repairs mixed chunks with current metadata through %p", async (run) => {
    const project = path.join(root, "mixed");
    try {
      const { points, current, kept } = await seedMixedFile(project, "One current line.\n");
      expect(current).toHaveLength(1);
      const embed = vi.mocked(generateEmbeddings);
      embed.mockClear();
      await run(project);
      expect(await points("changed.txt")).toEqual(current);
      expect(await points("kept.txt")).toEqual(kept);
      expect(embed.mock.calls.flatMap(([texts]) => texts)).toHaveLength(1);
      expect(await updateProjectIndex(project)).toMatchObject({ added: 0, updated: 0, removed: 0, chunksCreated: 0 });
      expect(embed.mock.calls.flatMap(([texts]) => texts)).toHaveLength(1);
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each(["present", "removed"] as const)("recovers after a partial replacement when the file is %s", async (fileState) => {
    const project = path.join(root, "partial");
    try {
      const text = Array.from({ length: 110 }, (_, i) => `Current line ${i} contains replacement material.`).join("\n");
      const { collection, points, current, kept } = await seedMixedFile(project, text);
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
      expect(manifest?.get("changed.txt")).toBeTruthy();
      expect(manifest?.get("changed.txt")).not.toBe(hashContent(text));

      await writeFiles(project, { "changed.txt": text });
      expect(await updateProjectIndex(project)).toMatchObject({ updated: 1, chunksCreated: 1 });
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

  it("repairs a previously verified file when neither the point count nor the completed manifest changes", async () => {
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
      expect(await updateProjectIndex(project)).toMatchObject({ added: 0, updated: 1 });
      expect(await points()).toEqual(current);
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("repairs same-hash point IDs on a tracked file through %p and leaves healthy vectors untouched", async run => {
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
          payload: { ...correct.payload, startLine: 99, content: "superseded excerpt" },
        }] });
        expect((await points()).length).toBe(original.length);
        vi.mocked(generateEmbeddings).mockClear();
        await run(project);
        const inputs = vi.mocked(generateEmbeddings).mock.calls.flatMap(([texts]) => texts);
        expect(inputs).toEqual([expect.stringContaining("current source")]);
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

  it("keeps automatic file watching after an isolated repair failure and respects the other watcher modes", async () => {
    const project = path.join(await fsp.realpath(root), "watch-repair");
    try {
      const { collection } = await seedMixedFile(project, "recover this source");
      const marker = path.join("backend", "env", "pyvenv.cfg");
      const source = path.join("backend", "env", "main.py");
      await writeFiles(project, { [marker]: "home = /usr", [source]: "value = 1" });
      const originalError = new Error("indexing stopped before the scan");
      process.env.SOCRATICODE_WATCHER = "auto";
      await expect(withRepairWatcher(project, Promise.reject(originalError))).rejects.toBe(originalError);
      expect(isWatching(project)).toBe(false);

      const read = fsp.readFile.bind(fsp);
      const blocked = vi.spyOn(fsp, "readFile").mockImplementation((file, ...args) => {
        if (String(file) === path.join(project, "changed.txt")) return Promise.reject(new Error("repair source unreadable"));
        return read(file, ...args);
      });
      try {
        for (const mode of ["manual", "off", "git", "auto"]) {
          process.env.SOCRATICODE_WATCHER = mode;
          const update = mode === "auto"
            ? handleIndexTool("codebase_update", { projectPath: project })
            : withRepairWatcher(project, updateProjectIndex(project));
          await expect(update).rejects.toThrow(/repair source unreadable/);
          expect(isWatching(project)).toBe(mode === "auto");
          expect(await loadIndexingStatus(collection)).toBe("in-progress");
        }
        expect((await loadProjectHashes(collection))?.has(source)).toBe(false);
        // Removing the environment marker makes an existing source eligible.
        // Its next edit must also reach the index while the other file is unreadable.
        await fsp.unlink(path.join(project, marker));
        const expectIndexedWhilePending = (content: string) => vi.waitFor(async () => {
          expect((await loadProjectHashes(collection))?.get(source)).toBe(hashContent(content));
          expect(isIndexingInProgress(project)).toBe(false);
          expect(getLastCompleted(project)?.error).toContain("repair source unreadable");
        }, { interval: 250, timeout: 30_000 });
        await expectIndexedWhilePending("value = 1");
        await fsp.writeFile(path.join(project, source), "value = 2");
        await expectIndexedWhilePending("value = 2");
      } finally {
        blocked.mockRestore();
      }
      await fsp.writeFile(path.join(project, "changed.txt"), "restored file change");
      await vi.waitFor(async () => {
        expect((await loadProjectHashes(collection))?.get("changed.txt")).toBe(hashContent("restored file change"));
        expect(await loadIndexingStatus(collection)).toBe("completed");
      }, { interval: 250, timeout: 30_000 });
    } finally {
      await stopWatching(project);
      await cleanupTestCollections(project);
    }
  });

  it("propagates lost deletion ownership without removing any metadata points", async () => {
    const { ReclamationBarrierError } = await import("../../src/services/reclamation-barrier.js");
    const id = projectIdFromPath(root);
    const lost = new ReclamationBarrierError(id, "lost during removal");
    const assertOwned = () => { throw lost; };
    const deletion = vi.spyOn(getClient(), "delete");
    try {
      await expect(deleteProjectMetadata(collectionName(id), assertOwned)).rejects.toBe(lost);
      await expect(deleteGraphData(graphCollectionName(id), assertOwned)).rejects.toBe(lost);
      await expect(deleteContextMetadata(contextCollectionName(id), assertOwned)).rejects.toBe(lost);
      expect(deletion).not.toHaveBeenCalled();
    } finally {
      deletion.mockRestore();
    }
  });

  it("retains the manifest when Qdrant refuses the code collection drop and a retry finishes removal", async () => {
    const project = path.join(root, "refused-drop");
    await writeFiles(project, { "source.txt": "indexed source" });
    const collection = collectionName(projectIdFromPath(project));
    try {
      await indexProject(project);
      const failure = Object.assign(new Error("Storage backend not found"), { status: 503 });
      const drop = vi.spyOn(getClient(), "deleteCollection").mockRejectedValueOnce(failure);
      try {
        await expect(handleIndexTool("codebase_remove", { projectPath: project })).rejects.toThrow("Storage backend not found");
        expect(await getCollectionInfo(collection)).not.toBeNull();
        expect((await loadProjectHashes(collection))?.has("source.txt")).toBe(true);
      } finally {
        drop.mockRestore();
      }
      expect(await handleIndexTool("codebase_remove", { projectPath: project })).toContain("Removed index");
      expect(await getCollectionInfo(collection)).toBeNull();
      expect(await getProjectMetadata(collection)).toBeNull();
    } finally {
      await cleanupTestCollections(project);
    }
  });

  it.each([deleteProjectMetadata, deleteGraphData, deleteContextMetadata])("distinguishes a refused metadata delete from an absent resource under an exclusive removal lock", async remove => {
    const failure = Object.assign(new Error("Storage backend not found"), { status: 503 });
    const missing = Object.assign(new Error("Collection not found"), { status: 404 });
    const deletion = vi.spyOn(getClient(), "delete").mockRejectedValueOnce(failure).mockRejectedValueOnce(missing).mockRejectedValueOnce(failure);
    try {
      await expect(remove("synthetic", () => {})).rejects.toBe(failure);
      await expect(remove("synthetic", () => {})).resolves.toBeUndefined();
      await expect(remove("synthetic")).resolves.toBeUndefined();
      expect(deletion.mock.calls[0][1].wait).toBe(true);
    } finally {
      deletion.mockRestore();
    }
  });

  it.each(["lookup", "subscribe"] as const)("drains an automatic watcher paused at %s before removal", async stage => {
    const project = path.join(await fsp.realpath(root), "registering");
    await writeFiles(project, { "file.txt": "source" });
    await indexProject(project);
    process.env.SOCRATICODE_WATCHER = "auto";
    const projectId = projectIdFromPath(project);
    const collection = collectionName(projectId);
    const { isReclamationBarrierHeld } = await import("../../src/services/reclamation-barrier.js");
    const client = getClient();
    const getInfo = client.getCollection.bind(client);
    const native = (await import("@parcel/watcher")).default;
    const subscribe = native.subscribe.bind(native);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let paused = false;
    const probe = stage === "lookup"
      ? vi.spyOn(client, "getCollection").mockImplementation(async (...args) => {
        if (args[0] === collection && !paused) { paused = true; await gate; }
        return getInfo(...args);
      })
      : vi.spyOn(native, "subscribe").mockImplementation(async (...args) => {
        if (args[0] === project && !paused) { paused = true; await gate; }
        return subscribe(...args);
      });
    const pending: Promise<unknown>[] = [];
    try {
      const start = startWatchingAutomatically(project);
      pending.push(Promise.allSettled([start]));
      await vi.waitFor(() => expect(paused).toBe(true), { timeout: 10_000 });
      const remove = handleIndexTool("codebase_remove", { projectPath: project });
      pending.push(Promise.allSettled([remove]));
      await vi.waitFor(() => expect(isReclamationBarrierHeld(projectId)).toBe(true), { timeout: 10_000 });
      release();
      expect(await start).toBe(true);
      expect(await remove).toContain("Removed index");
      expect(await getCollectionInfo(collection)).toBeNull();
      expect(isWatching(project)).toBe(false);
    } finally {
      release();
      await Promise.all(pending);
      probe.mockRestore();
      await stopWatching(project);
      await cleanupTestCollections(project);
    }
  });

  it.each(["removed", "removed at the same path", "indexed"] as const)("hands a repair watcher to the new identity only if its index exists (%s)", async state => {
    const project = path.join(await fsp.realpath(root), "repair-identity");
    await writeFiles(project, { "file.txt": "original" });
    const first = projectIdFromPath(project);
    const second = `${first}-second`;
    const { PendingIndexRepairsError } = await import("../../src/services/indexer.js");
    const previousId = process.env.SOCRATICODE_PROJECT_ID;
    process.env.SOCRATICODE_WATCHER = "auto";
    try {
      process.env.SOCRATICODE_PROJECT_ID = first;
      await indexProject(project);
      const error = new PendingIndexRepairsError(["file.txt remains pending"], first);
      await expect(withRepairWatcher(project, Promise.reject(error))).rejects.toBe(error);
      expect(isWatching(project)).toBe(true);
      process.env.SOCRATICODE_PROJECT_ID = second;
      await indexProject(project);
      if (state !== "indexed") {
        const secondCheckout = state === "removed" ? path.join(root, "second-checkout") : project;
        if (secondCheckout !== project) await writeFiles(secondCheckout, { "file.txt": "same identity" });
        expect(await handleIndexTool("codebase_remove", { projectPath: secondCheckout })).toContain("Removed index");
      }
      await fsp.writeFile(path.join(project, "file.txt"), "now in the second identity");
      if (state !== "indexed") {
        expect(await startWatchingAutomatically(project, undefined, second)).toBe(false);
        expect(getWatchedProjects(first)).toContain(project);
        expect(getWatchedProjects(second)).not.toContain(project);
        expect(await getCollectionInfo(collectionName(second))).toBeNull();
        expect((await loadProjectHashes(collectionName(first)))?.get("file.txt")).toBe(hashContent("original"));
        process.env.SOCRATICODE_PROJECT_ID = first;
        await fsp.writeFile(path.join(project, "file.txt"), "back on the original index");
        await vi.waitFor(async () => {
          expect((await loadProjectHashes(collectionName(first)))?.get("file.txt")).toBe(hashContent("back on the original index"));
        }, { timeout: 12_000, interval: 150 });
        process.env.SOCRATICODE_PROJECT_ID = second;
      } else {
        await vi.waitFor(async () => {
          expect((await loadProjectHashes(collectionName(second)))?.get("file.txt")).toBe(hashContent("now in the second identity"));
        }, { timeout: 12_000, interval: 200 });
        expect(isWatching(project)).toBe(true);
        expect((await loadProjectHashes(collectionName(first)))?.get("file.txt")).toBe(hashContent("original"));
      }
      await stopWatching(project);

      // A late error for the first identity cannot attach a watcher to the second index.
      await indexProject(project);
      await expect(withRepairWatcher(project, Promise.reject(error))).rejects.toBe(error);
      expect(isWatching(project)).toBe(false);
      expect(await startWatchingAutomatically(project)).toBe(true);
    } finally {
      await stopWatching(project);
      for (const id of [first, second]) {
        process.env.SOCRATICODE_PROJECT_ID = id;
        await cleanupTestCollections(project);
      }
      if (previousId === undefined) delete process.env.SOCRATICODE_PROJECT_ID;
      else process.env.SOCRATICODE_PROJECT_ID = previousId;
    }
  });

  it.each(["native event", "other writer", "ordinary watcher transfer to a busy index"] as const)("retains a pending handoff edit during %s", async contention => {
    const project = path.join(await fsp.realpath(root), "handoff-edit");
    await writeFiles(project, { "first.txt": "initial" });
    const previousId = process.env.SOCRATICODE_PROJECT_ID;
    delete process.env.SOCRATICODE_PROJECT_ID;
    process.env.SOCRATICODE_BRANCH_AWARE = "true";
    git(project, "init", "-b", "original");
    git(project, "add", "first.txt");
    git(project, "commit", "-m", "Initial fixture");
    git(project, "branch", "replacement");
    const first = projectIdFromPath(project, "original");
    const second = projectIdFromPath(project, "replacement");
    const { PendingIndexRepairsError } = await import("../../src/services/indexer.js");
    const qdrant = await import("../../src/services/qdrant.js");
    const write = qdrant.upsertPreEmbeddedChunks;
    const lock = await import("../../src/services/lock.js");
    const progress = vi.spyOn((await import("../../src/services/logger.js")).logger, "info");
    let externalLock = false;
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held = vi.spyOn(qdrant, "upsertPreEmbeddedChunks").mockImplementation(async (name, batch, ...args) => {
      if (name === collectionName(second) && !entered && batch.some(p => p.payload.contentHash === hashContent("handoff catch-up"))) {
        entered = true;
        await gate;
      }
      return write(name, batch, ...args);
    });
    try {
      process.env.SOCRATICODE_WATCHER = "auto";
      git(project, "switch", "replacement");
      await indexProject(project);
      git(project, "switch", "original");
      await indexProject(project);
      if (contention === "ordinary watcher transfer to a busy index") {
        expect(await startWatchingAutomatically(project)).toBe(true);
        git(project, "switch", "replacement");
        const pending = new PendingIndexRepairsError(["first.txt pending"], second);
        await expect(withRepairWatcher(project, Promise.reject(pending))).rejects.toBe(pending);
      } else {
        const pending = new PendingIndexRepairsError(["first.txt pending"], first);
        await expect(withRepairWatcher(project, Promise.reject(pending))).rejects.toBe(pending);
        git(project, "switch", "replacement");
      }
      if (contention !== "native event") {
        externalLock = await lock.acquireIdentityLock(second, "index");
        expect(externalLock).toBe(true);
      }
      await fsp.writeFile(path.join(project, "first.txt"), "handoff catch-up");
      if (externalLock) {
        // The transferred subscription must retry this event even when its first
        // attempt finds another writer already holding the destination index lock.
        await vi.waitFor(() => expect(progress).toHaveBeenCalledWith("Another process is already indexing this project, skipping", {
          projectPath: project,
        }), { timeout: 12_000, interval: 100 });
        expect(entered).toBe(false);
        await lock.releaseIdentityLock(second, "index");
        externalLock = false;
      }
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 15_000, interval: 100 });
      await fsp.writeFile(path.join(project, "later.txt"), "edit during handoff");
      // Let the new subscription's native event pass its two-second debounce
      // while the first write still holds the non-reentrant index lock.
      await new Promise(resolve => setTimeout(resolve, 3_500));
      release();
      await vi.waitFor(async () => {
        const hashes = await loadProjectHashes(collectionName(second));
        expect(hashes?.get("first.txt")).toBe(hashContent("handoff catch-up"));
        expect(hashes?.get("later.txt")).toBe(hashContent("edit during handoff"));
        expect(isIndexingInProgress(project)).toBe(false);
      }, { timeout: 15_000, interval: 200 });
    } finally {
      release();
      if (externalLock) await lock.releaseIdentityLock(second, "index");
      await stopWatching(project);
      await vi.waitFor(() => expect(isIndexingInProgress(project)).toBe(false), { timeout: 15_000 });
      held.mockRestore();
      progress.mockRestore();
      for (const id of [first, second]) {
        process.env.SOCRATICODE_PROJECT_ID = id;
        await cleanupTestCollections(project);
      }
      if (previousId === undefined) delete process.env.SOCRATICODE_PROJECT_ID;
      else process.env.SOCRATICODE_PROJECT_ID = previousId;
    }
  });

  it.each(["resume", "stop", "shutdown", "return to original checkout", "checkout changed before the report"] as const)("handles a pending repair watch after a refused removal (%s)", async action => {
    const project = path.join(await fsp.realpath(root), "refused-removal-watch");
    await writeFiles(project, { "file.txt": "original" });
    await indexProject(project);
    process.env.SOCRATICODE_WATCHER = "auto";
    const id = projectIdFromPath(project);
    const lock = await import("../../src/services/lock.js");
    const { acquireReclamationBarrier } = await import("../../src/services/reclamation-barrier.js");
    const { PendingIndexRepairsError } = await import("../../src/services/indexer.js");
    const { stopAllWatchers } = await import("../../src/services/watcher.js");
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    expect(await lock.acquireIdentityLock(id, "graph")).toBe(true);
    const removing = acquireReclamationBarrier(id, async () => { entered = true; await gate; return true; });
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      const retryTimer = vi.mocked((await import("node:timers/promises")).setTimeout);
      const before = retryTimer.mock.calls.length;
      if (action === "checkout changed before the report") process.env.SOCRATICODE_PROJECT_ID = `${id}-elsewhere`;
      const pending = new PendingIndexRepairsError(["file.txt pending"], id);
      await expect(withRepairWatcher(project, Promise.reject(pending))).rejects.toBe(pending);
      expect(retryTimer.mock.calls.length).toBe(before + 1);
      const timer = retryTimer.mock.results[before].value;
      const signal = retryTimer.mock.calls[before][2]?.signal;
      await expect(withRepairWatcher(project, Promise.reject(pending))).rejects.toBe(pending);
      const oldIdentity = new PendingIndexRepairsError(["older checkout"], `${id}-previous`);
      await expect(withRepairWatcher(project, Promise.reject(oldIdentity))).rejects.toBe(oldIdentity);
      expect(isWatching(project)).toBe(false);
      if (action === "stop") await handleIndexTool("codebase_watch", { projectPath: project, action: "stop" });
      if (action === "shutdown") await stopAllWatchers();
      await fsp.writeFile(path.join(project, "file.txt"), "changed while removal held the lock");
      if (action === "return to original checkout") process.env.SOCRATICODE_PROJECT_ID = `${id}-elsewhere`;
      release();
      expect(await removing).toBeNull();
      if (action === "return to original checkout" || action === "checkout changed before the report") {
        await timer;
        await vi.waitFor(() => expect(retryTimer.mock.calls.length).toBeGreaterThan(before + 1), { timeout: 4_000 });
        expect(isWatching(project)).toBe(false);
        delete process.env.SOCRATICODE_PROJECT_ID;
      }
      if (action === "resume" || action === "return to original checkout" || action === "checkout changed before the report") {
        await vi.waitFor(async () => {
          expect(isWatching(project)).toBe(true);
          expect((await loadProjectHashes(collectionName(id)))?.get("file.txt")).toBe(hashContent("changed while removal held the lock"));
        }, { timeout: 15_000, interval: 200 });
      } else {
        expect(signal?.aborted).toBe(true);
        await expect(timer).rejects.toMatchObject({ name: "AbortError" });
        expect(retryTimer.mock.calls.length).toBe(before + 1);
        expect(isWatching(project)).toBe(false);
        expect((await loadProjectHashes(collectionName(id)))?.get("file.txt")).toBe(hashContent("original"));
      }
    } finally {
      delete process.env.SOCRATICODE_PROJECT_ID;
      release();
      const acquired = await removing;
      await acquired?.release();
      await lock.releaseIdentityLock(id, "graph");
      await stopWatching(project);
      await vi.waitFor(() => expect(isIndexingInProgress(project)).toBe(false));
      await cleanupTestCollections(project);
    }
  });

  it.each(["initial", "deferred"] as const)("keeps a repair from attaching during stop, including competing requests (%s)", async stage => {
    const project = path.join(await fsp.realpath(root), "stopping-repair");
    await writeFiles(project, { "file.txt": "original" });
    await indexProject(project);
    process.env.SOCRATICODE_WATCHER = "auto";
    const id = projectIdFromPath(project);
    const { acquireReclamationBarrier } = await import("../../src/services/reclamation-barrier.js");
    const { PendingIndexRepairsError } = await import("../../src/services/indexer.js");
    const { stopAllWatchers } = await import("../../src/services/watcher.js");
    const pending = new PendingIndexRepairsError(["file.txt requires repair"], id);
    const request = () => expect(withRepairWatcher(project, Promise.reject(pending))).rejects.toBe(pending);
    const client = getClient();
    const get = client.getCollection.bind(client);
    let releaseLookup!: () => void;
    const gate = new Promise<void>(resolve => { releaseLookup = resolve; });
    let entered = false;
    const lookup = vi.spyOn(client, "getCollection").mockImplementation(async (...args) => {
      if (args[0] === collectionName(id) && !entered) { entered = true; await gate; }
      return get(...args);
    });
    let endRefusal!: () => void;
    const refusal = new Promise<void>(resolve => { endRefusal = resolve; });
    const operations: Promise<unknown>[] = [];
    try {
      if (stage === "deferred") {
        const first = await acquireReclamationBarrier(id);
        expect(first).not.toBeNull();
        try { await request(); } finally { await first?.release(); }
      } else {
        operations.push(request());
      }
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 8_000 });
      const retryTimer = vi.mocked((await import("node:timers/promises")).setTimeout);
      const beforeStop = retryTimer.mock.calls.length;
      const stop = stage === "deferred" ? stopAllWatchers : () => stopWatching(project);
      let stopped = false;
      const stopping = stop().then(() => { stopped = true; });
      operations.push(stopping);
      let barrierEntered = false;
      const removing = acquireReclamationBarrier(id, async () => { barrierEntered = true; await refusal; return false; });
      operations.push(removing);
      await vi.waitFor(() => expect(barrierEntered).toBe(true));
      expect(stopped).toBe(false);
      await request();
      releaseLookup();
      await stopping;
      endRefusal();
      expect(await removing).toBeNull();
      expect(retryTimer.mock.calls.length).toBe(beforeStop);
      expect(await (await import("../../src/services/lock.js")).isProjectIdentityLocked(id, "watch")).toBe(false);
      expect(isWatching(project)).toBe(false);
      // A fresh request after stop has completed can register normally.
      const native = (await import("@parcel/watcher")).default;
      const fresh = vi.spyOn(native, "subscribe");
      try {
        await request();
        expect(fresh).toHaveBeenCalledOnce();
        expect(isWatching(project)).toBe(true);
      } finally {
        fresh.mockRestore();
      }
    } finally {
      releaseLookup();
      endRefusal();
      await Promise.allSettled(operations);
      lookup.mockRestore();
      await stopWatching(project);
      await cleanupTestCollections(project);
    }
  });

  it.each(["resume", "stop"] as const)("drains superseded registrations before reusing their identity (%s)", async action => {
    const project = path.join(await fsp.realpath(root), "superseded-registration");
    await writeFiles(project, { "file.txt": "initial" });
    const originalId = projectIdFromPath(project);
    const nextId = `${originalId}-other`;
    const previousId = process.env.SOCRATICODE_PROJECT_ID;
    const { isProjectIdentityLocked } = await import("../../src/services/lock.js");
    const client = getClient();
    const get = client.getCollection.bind(client);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const request = (id: string) => startWatchingAutomatically(project, undefined, id);
    const active: Promise<unknown>[] = [];
    let lookup: { mockRestore(): void } | undefined;
    try {
      for (const id of [nextId, originalId]) {
        process.env.SOCRATICODE_PROJECT_ID = id;
        await indexProject(project);
      }
      process.env.SOCRATICODE_WATCHER = "auto";
      lookup = vi.spyOn(client, "getCollection").mockImplementation(async (...args) => {
        if (!entered && args[0] === collectionName(originalId)) { entered = true; await gate; }
        return get(...args);
      });
      const first = request(originalId);
      active.push(first);
      await vi.waitFor(() => expect(entered).toBe(true));
      process.env.SOCRATICODE_PROJECT_ID = nextId;
      const middle = request(nextId);
      active.push(middle);
      process.env.SOCRATICODE_PROJECT_ID = originalId;
      const last = request(originalId);
      active.push(last);
      // The two new repairs report promptly even though the original registration
      // still owns the watch lock and is suspended inside a Qdrant request.
      expect(await Promise.all([middle, last])).toEqual([false, false]);
      expect(await isProjectIdentityLocked(originalId, "watch")).toBe(true);
      let stopped = false;
      const stop = action === "stop" ? stopWatching(project).then(() => { stopped = true; }) : undefined;
      if (stop) active.push(stop);
      await new Promise(resolve => setImmediate(resolve));
      expect(stopped).toBe(false);
      await fsp.writeFile(path.join(project, "file.txt"), "changed during the handovers");
      release();
      await first;
      if (stop) {
        await stop;
        expect(isWatching(project)).toBe(false);
        expect(await isProjectIdentityLocked(originalId, "watch")).toBe(false);
      } else {
        await vi.waitFor(async () => {
          expect(isWatching(project)).toBe(true);
          expect((await loadProjectHashes(collectionName(originalId)))?.get("file.txt")).toBe(hashContent("changed during the handovers"));
        }, { timeout: 12_000, interval: 150 });
      }
      expect(await isProjectIdentityLocked(nextId, "watch")).toBe(false);
    } finally {
      release();
      await Promise.allSettled(active);
      lookup?.mockRestore();
      await stopWatching(project);
      await vi.waitFor(() => expect(isIndexingInProgress(project)).toBe(false));
      for (const id of [originalId, nextId]) {
        process.env.SOCRATICODE_PROJECT_ID = id;
        await cleanupTestCollections(project);
      }
      if (previousId === undefined) delete process.env.SOCRATICODE_PROJECT_ID;
      else process.env.SOCRATICODE_PROJECT_ID = previousId;
    }
  });

  it("preserves a queued repair for another identity when removing a live watcher's index", async () => {
    const project = path.join(await fsp.realpath(root), "independent-repair");
    await writeFiles(project, { "file.txt": "initial" });
    const first = projectIdFromPath(project);
    const second = [first, "second"].join("-");
    const { PendingIndexRepairsError } = await import("../../src/services/indexer.js");
    const retryTimer = vi.mocked((await import("node:timers/promises")).setTimeout);
    process.env.SOCRATICODE_WATCHER = "auto";
    try {
      await indexProject(project);
      process.env.SOCRATICODE_PROJECT_ID = second;
      await indexProject(project);
      expect(await startWatchingAutomatically(project, undefined, second)).toBe(true);
      await new Promise(resolve => setImmediate(resolve));
      const before = retryTimer.mock.calls.length;
      const error = new PendingIndexRepairsError(["original index has pending work"], first);
      await expect(withRepairWatcher(project, Promise.reject(error))).rejects.toBe(error);
      expect(retryTimer.mock.calls.length).toBe(before + 1);
      expect(await handleIndexTool("codebase_remove", { projectPath: project })).toContain("Removed index");
      expect(retryTimer.mock.calls[before][2]?.signal?.aborted).toBe(false);
      expect(await getCollectionInfo(collectionName(second))).toBeNull();
      delete process.env.SOCRATICODE_PROJECT_ID;
      await fsp.writeFile(path.join(project, "file.txt"), "back on the retained index");
      await vi.waitFor(async () => {
        expect((await loadProjectHashes(collectionName(first)))?.get("file.txt")).toBe(hashContent("back on the retained index"));
      }, { timeout: 15_000, interval: 100 });
    } finally {
      await stopWatching(project);
      await vi.waitFor(() => expect(isIndexingInProgress(project)).toBe(false));
      for (const id of [first, second]) {
        process.env.SOCRATICODE_PROJECT_ID = id;
        await cleanupTestCollections(project);
      }
      delete process.env.SOCRATICODE_PROJECT_ID;
    }
  });

  it.each(["removal", "user", "removal then user", "user then removal"] as const)("retains only removal-cancelled watcher updates (%s)", async cause => {
    const project = path.join(await fsp.realpath(root), "cancelled-watch");
    await writeFiles(project, { "file.txt": "before cancellation" });
    await indexProject(project);
    process.env.SOCRATICODE_WATCHER = "auto";
    const coll = collectionName(projectIdFromPath(project));
    const db = await import("../../src/services/qdrant.js");
    const indexer = await import("../../src/services/indexer.js");
    const originalLookup = db.getCollectionInfo;
    const update = vi.spyOn(indexer, "updateProjectIndex");
    let entered!: () => void;
    let resume!: () => void;
    const atLookup = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { resume = r; });
    const probe = vi.spyOn(db, "getCollectionInfo").mockImplementation(async name => {
      if (name === coll && isIndexingInProgress(project)) { entered(); await gate; }
      return originalLookup(name);
    });
    try {
      expect(await startWatchingAutomatically(project)).toBe(true);
      await fsp.writeFile(path.join(project, "file.txt"), "one interrupted edit");
      await atLookup;
      if (cause.startsWith("user")) expect(requestCancellation(project)).toBe(true);
      if (cause.includes("removal")) expect(requestCancellation(project, "removal")).toBe(true);
      if (cause === "removal then user") expect(requestCancellation(project)).toBe(true);
      resume();
      const outcome = await update.mock.results[0].value;
      expect(outcome.cancelled).toBe(true);
      expect(Boolean(outcome.retryAfterRemoval)).toBe(cause === "removal");
      if (cause === "removal") {
        await vi.waitFor(async () => expect((await loadProjectHashes(coll))?.get("file.txt")).toBe(hashContent("one interrupted edit")), {
          timeout: 12_000, interval: 100,
        });
      } else {
        expect((await loadProjectHashes(coll))?.get("file.txt")).toBe(hashContent("before cancellation"));
      }
    } finally {
      resume();
      await stopWatching(project);
      await vi.waitFor(() => expect(isIndexingInProgress(project)).toBe(false));
      probe.mockRestore();
      update.mockRestore();
      await cleanupTestCollections(project);
    }
  });

  it("retries an ordinary watcher edit after a removal barrier refuses deletion", async () => {
    const project = path.join(await fsp.realpath(root), "ordinary-refusal");
    await writeFiles(project, { "file.txt": "initial" });
    await indexProject(project);
    process.env.SOCRATICODE_WATCHER = "auto";
    const id = projectIdFromPath(project);
    const { acquireReclamationBarrier } = await import("../../src/services/reclamation-barrier.js");
    const logger = (await import("../../src/services/logger.js")).logger;
    const messages = vi.spyOn(logger, "info");
    let entered!: () => void;
    let resume!: () => void;
    const atBarrier = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { resume = r; });
    let removal: Promise<unknown> | undefined;
    try {
      expect(await startWatchingAutomatically(project)).toBe(true);
      removal = acquireReclamationBarrier(id, async () => { entered(); await gate; return false; });
      await atBarrier;
      await fsp.writeFile(path.join(project, "file.txt"), "one edit");
      await vi.waitFor(() => expect(messages).toHaveBeenCalledWith(expect.stringContaining("Refusing to index:"), {
        projectPath: project,
      }), { timeout: 12_000, interval: 100 });
      resume();
      expect(await removal).toBeNull();
      await vi.waitFor(async () => expect((await loadProjectHashes(collectionName(id)))?.get("file.txt")).toBe(hashContent("one edit")), {
        timeout: 12_000, interval: 100,
      });
    } finally {
      resume();
      await removal;
      await stopWatching(project);
      await vi.waitFor(() => expect(isIndexingInProgress(project)).toBe(false));
      messages.mockRestore();
      await cleanupTestCollections(project);
    }
  });

  it.each(["graph", "context", "index"])("retains a live watcher when a busy %s lock refuses explicit removal", async operation => {
    const project = path.join(await fsp.realpath(root), "active-refused-removal");
    await writeFiles(project, { "file.txt": "before refusal" });
    await indexProject(project);
    process.env.SOCRATICODE_WATCHER = "auto";
    const id = projectIdFromPath(project);
    const locks = await import("../../src/services/lock.js");
    try {
      expect(await startWatchingAutomatically(project)).toBe(true);
      expect(await locks.acquireIdentityLock(id, operation)).toBe(true);
      try {
        expect(await handleIndexTool("codebase_remove", { projectPath: project })).toContain("Cannot remove index");
        expect(isWatching(project)).toBe(true);
      } finally {
        await locks.releaseIdentityLock(id, operation);
      }
      await fsp.writeFile(path.join(project, "file.txt"), "after refusal");
      await vi.waitFor(async () => {
        expect((await loadProjectHashes(collectionName(id)))?.get("file.txt")).toBe(hashContent("after refusal"));
      }, { timeout: 12_000, interval: 150 });
    } finally {
      await stopWatching(project);
      await vi.waitFor(() => expect(isIndexingInProgress(project)).toBe(false));
      await cleanupTestCollections(project);
    }
  });

  it("stops a watcher registered through a second checkout of the removed identity", async () => {
    const first = path.join(await fsp.realpath(root), "first");
    const second = path.join(await fsp.realpath(root), "second");
    process.env.SOCRATICODE_PROJECT_ID = projectIdFromPath(first);
    process.env.SOCRATICODE_WATCHER = "auto";
    const collection = collectionName(process.env.SOCRATICODE_PROJECT_ID);
    try {
      await writeFiles(first, { "shared.txt": "first checkout" });
      await writeFiles(second, { "shared.txt": "second checkout" });
      await handleIndexTool("codebase_update", { projectPath: first });
      expect(isWatching(first)).toBe(true);
      expect(await handleIndexTool("codebase_remove", { projectPath: second })).toContain("Removed index");
      expect(isWatching(first)).toBe(false);
      expect(await getCollectionInfo(collection)).toBeNull();
    } finally {
      await stopWatching(first);
      await cleanupTestCollections(second);
    }
  });

  it.each(["during", "after"])("keeps a removed index absent when the repair watcher tries to start %s deletion", async timing => {
    const project = path.join(await fsp.realpath(root), "remove-repair");
    const { collection } = await seedMixedFile(project, "tracked source");
    process.env.SOCRATICODE_WATCHER = "auto";
    const locks = await import("../../src/services/lock.js");
    const release = locks.releaseProjectLock;
    let resumeFailure!: () => void;
    const failureGate = new Promise<void>(resolve => { resumeFailure = resolve; });
    let indexReleased = false;
    const releasing = vi.spyOn(locks, "releaseProjectLock").mockImplementation(async (...args) => {
      await release(...args);
      if (args[0] === project && args[1] === "index" && !indexReleased) {
        indexReleased = true;
        await failureGate;
      }
    });
    let resumeDelete!: () => void;
    const deleteGate = new Promise<void>(resolve => { resumeDelete = resolve; });
    const client = getClient();
    const drop = client.deleteCollection.bind(client);
    let deleting = false;
    const deletion = vi.spyOn(client, "deleteCollection").mockImplementation(async (...args) => {
      if (args[0] === collection) {
        deleting = true;
        await deleteGate;
      }
      return drop(...args);
    });
    const read = fsp.readFile.bind(fsp);
    const blocked = vi.spyOn(fsp, "readFile").mockImplementation((file, ...args) => {
      if (String(file) === path.join(project, "changed.txt")) return Promise.reject(new Error("pending source unreadable"));
      return read(file, ...args);
    });
    const pending: Promise<unknown>[] = [];
    try {
      const update = expect(handleIndexTool("codebase_update", { projectPath: project })).rejects.toThrow(/pending source unreadable/);
      pending.push(Promise.allSettled([update]));
      await vi.waitFor(() => expect(indexReleased).toBe(true), { timeout: 10_000 });
      const removal = handleIndexTool("codebase_remove", { projectPath: project });
      pending.push(Promise.allSettled([removal]));
      await vi.waitFor(() => expect(deleting).toBe(true), { timeout: 10_000 });
      if (timing === "during") {
        resumeFailure();
        await update;
      }
      resumeDelete();
      expect(await removal).toContain("Removed index");
      resumeFailure();
      await update;
      blocked.mockRestore();
      await fsp.writeFile(path.join(project, "changed.txt"), "a change after removal");
      // Give the real native watcher time to debounce and process this edit.
      await new Promise(resolve => setTimeout(resolve, 3500));
      expect(await getCollectionInfo(collection)).toBeNull();
      expect(isWatching(project)).toBe(false);
    } finally {
      resumeFailure();
      resumeDelete();
      await Promise.all(pending);
      releasing.mockRestore();
      deletion.mockRestore();
      blocked.mockRestore();
      await stopWatching(project);
      await cleanupTestCollections(project);
    }
  });

  it.each([indexProject, updateProjectIndex])("stops repair pruning if Git switches branches during the replacement upsert through %p", async run => {
    const project = path.join(root, "switch-before-prune");
    await fsp.mkdir(project);
    git(project, "init", "-b", "main");
    git(project, "commit", "--allow-empty", "-m", "Fixture");
    try {
      const { collection, points, current } = await seedMixedFile(project, "current source");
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
      const { points } = await seedMixedFile(project, "current file");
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
