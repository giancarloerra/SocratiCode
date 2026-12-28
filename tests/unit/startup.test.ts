// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── Mocks ────────────────────────────────────────────────────────────────
// All external service dependencies are mocked so these tests run without Docker.

vi.mock("../../src/services/docker.js", () => ({
  isDockerAvailable: vi.fn(),
  isQdrantRunning: vi.fn(),
}));

vi.mock("../../src/services/git-refresh.js", () => ({
  resumeGitRefresh: vi.fn(async () => {}),
  stopAllGitRefreshes: vi.fn(),
}));

const graphCleanup = vi.hoisted(() => ({
  active: vi.fn(() => false),
  coordinate: vi.fn(async (_id: string, work: () => Promise<void>) => work()),
  load: vi.fn(),
  clean: vi.fn(),
}));
vi.mock("../../src/services/code-graph.js", () => ({ isGraphBuildInProgress: graphCleanup.active }));
vi.mock("../../src/services/symbol-graph-store.js", () => ({
  coordinateProject: graphCleanup.coordinate,
  loadSymbolGraphMeta: graphCleanup.load,
  cleanStaleGenerations: graphCleanup.clean,
}));

vi.mock("../../src/services/qdrant.js", () => ({
  listCodebaseCollections: vi.fn(),
  getProjectMetadata: vi.fn(),
}));

vi.mock("../../src/services/indexer.js", () => ({
  drainProjectRemovals: vi.fn().mockResolvedValue(undefined),
  getPersistedIndexingStatus: vi.fn(),
  indexProject: vi.fn(),
  updateProjectIndex: vi.fn(),
  getIndexingInProgressProjects: vi.fn().mockReturnValue([]),
  requestCancellation: vi.fn(),
}));

vi.mock("../../src/services/lock.js", () => ({
  holdsProjectLock: vi.fn(() => false),
  // The reclamation barrier every writer checks reads this; nothing is being reclaimed here.
  isProjectIdentityLocked: vi.fn(async () => false),
  acquireIdentityLock: vi.fn(async () => true),
  releaseIdentityLock: vi.fn(async () => {}),
  holdsIdentityLock: vi.fn(() => false),
  getLockHolderPid: vi.fn(),
  releaseAllLocks: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/services/watcher.js", () => ({
  isWatching: vi.fn().mockReturnValue(false),
  startWatchingAutomatically: vi.fn().mockResolvedValue(true),
  stopAllWatchers: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/services/logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock constants — default to "managed" mode
vi.mock("../../src/constants.js", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return { ...original, QDRANT_MODE: "managed" };
});

// Config uses real SHA-256 logic — don't mock
// vi.mock("../../src/config.js") is NOT mocked

import { collectionName, projectIdFromPath } from "../../src/config.js";
import { isDockerAvailable, isQdrantRunning } from "../../src/services/docker.js";
import { resumeGitRefresh, stopAllGitRefreshes } from "../../src/services/git-refresh.js";
import { drainProjectRemovals, getIndexingInProgressProjects, getPersistedIndexingStatus, indexProject, requestCancellation, updateProjectIndex } from "../../src/services/indexer.js";
import { getLockHolderPid, releaseAllLocks } from "../../src/services/lock.js";
import { logger } from "../../src/services/logger.js";
import { getProjectMetadata, listCodebaseCollections } from "../../src/services/qdrant.js";
import { autoResumeIndexedProjects, awaitActiveIndexing, gracefulShutdown } from "../../src/services/startup.js";
import { isWatching, startWatchingAutomatically, stopAllWatchers } from "../../src/services/watcher.js";

// Typed mock helpers
const mockIsDockerAvailable = vi.mocked(isDockerAvailable);
const mockIsQdrantRunning = vi.mocked(isQdrantRunning);
const mockListCollections = vi.mocked(listCodebaseCollections);
const mockGetProjectMetadata = vi.mocked(getProjectMetadata);
const mockGetPersistedStatus = vi.mocked(getPersistedIndexingStatus);
const mockIndexProject = vi.mocked(indexProject);
const mockUpdateProjectIndex = vi.mocked(updateProjectIndex);
const mockGetIndexingInProgress = vi.mocked(getIndexingInProgressProjects);
const mockRequestCancellation = vi.mocked(requestCancellation);
const mockGetLockHolderPid = vi.mocked(getLockHolderPid);
const mockIsWatching = vi.mocked(isWatching);
const mockStartWatchingAutomatically = vi.mocked(startWatchingAutomatically);
const mockStopAllWatchers = vi.mocked(stopAllWatchers);
const mockReleaseAllLocks = vi.mocked(releaseAllLocks);

// A plausible project path for tests
const TEST_PROJECT = "/tmp/test-project";
const catchUpArgs = [undefined, undefined, undefined, true] as const;

beforeEach(() => {
  vi.clearAllMocks();
  graphCleanup.load.mockReset().mockResolvedValue(null);
  // Default: Docker and Qdrant are running
  mockIsDockerAvailable.mockResolvedValue(true);
  mockIsQdrantRunning.mockResolvedValue(true);
  mockGetIndexingInProgress.mockReturnValue([]);
  // Auto-resume mode env vars must never leak between tests (or in from the
  // shell): default-mode tests below assume both are unset.
  delete process.env.SOCRATICODE_AUTO_RESUME;
  delete process.env.SOCRATICODE_AUTO_RESUME_PROJECTS;
});

// ── autoResumeIndexedProjects ────────────────────────────────────────────

describe("autoResumeIndexedProjects", () => {
  it("cleans stale generations using the identity captured by Git startup catch-up", async () => {
    vi.stubEnv("SOCRATICODE_WATCHER", "git");
    mockListCollections.mockResolvedValue([collectionName(projectIdFromPath(TEST_PROJECT))]);
    vi.mocked(resumeGitRefresh).mockResolvedValueOnce("captured-startup-identity");
    graphCleanup.load.mockResolvedValueOnce({ generation: "active-generation" });
    try {
      await autoResumeIndexedProjects(TEST_PROJECT);
      expect(graphCleanup.coordinate).toHaveBeenCalledWith("captured-startup-identity", expect.any(Function));
      expect(graphCleanup.load).toHaveBeenCalledWith("captured-startup-identity");
      expect(graphCleanup.clean).toHaveBeenCalledWith("captured-startup-identity", "active-generation");
      expect(graphCleanup.coordinate.mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(resumeGitRefresh).mock.invocationCallOrder[0]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("resumes Git monitoring only for existing indexes, and off still prevents startup work", async () => {
    vi.stubEnv("SOCRATICODE_WATCHER", "git");
    mockListCollections.mockResolvedValue([collectionName(projectIdFromPath(TEST_PROJECT))]);
    try {
      await autoResumeIndexedProjects(TEST_PROJECT);
      expect(resumeGitRefresh).toHaveBeenCalledExactlyOnceWith(TEST_PROJECT);
      expect(mockStartWatchingAutomatically).not.toHaveBeenCalled();
      vi.mocked(resumeGitRefresh).mockClear();
      mockListCollections.mockResolvedValue([]);
      await autoResumeIndexedProjects(TEST_PROJECT);
      expect(resumeGitRefresh).not.toHaveBeenCalled();
      process.env.SOCRATICODE_AUTO_RESUME = "off";
      mockListCollections.mockResolvedValue([collectionName(projectIdFromPath(TEST_PROJECT))]);
      await autoResumeIndexedProjects(TEST_PROJECT);
      expect(resumeGitRefresh).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("stops Git scheduling before shutdown drains writers", async () => {
    await gracefulShutdown("SIGTERM");
    expect(stopAllGitRefreshes).toHaveBeenCalledTimes(1);
    expect(vi.mocked(stopAllGitRefreshes).mock.invocationCallOrder[0]).toBeLessThan(mockReleaseAllLocks.mock.invocationCallOrder[0]);
  });

  it("SOCRATICODE_AUTO_RESUME=off exits before infrastructure access and overrides a project list", async () => {
    process.env.SOCRATICODE_AUTO_RESUME = " OFF ";
    process.env.SOCRATICODE_AUTO_RESUME_PROJECTS = TEST_PROJECT;

    await autoResumeIndexedProjects(TEST_PROJECT);

    expect(mockIsDockerAvailable).not.toHaveBeenCalled();
    expect(mockIsQdrantRunning).not.toHaveBeenCalled();
    expect(mockListCollections).not.toHaveBeenCalled();
    expect(mockGetPersistedStatus).not.toHaveBeenCalled();
    expect(mockIndexProject).not.toHaveBeenCalled();
    expect(mockUpdateProjectIndex).not.toHaveBeenCalled();
    expect(mockStartWatchingAutomatically).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "Auto-resume: disabled by SOCRATICODE_AUTO_RESUME=off",
    );
  });

  it("skips when Docker is not available (managed mode)", async () => {
    mockIsDockerAvailable.mockResolvedValue(false);

    await autoResumeIndexedProjects(TEST_PROJECT);

    expect(mockIsDockerAvailable).toHaveBeenCalled();
    expect(mockListCollections).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("Auto-resume: Docker not available, skipping");
  });

  it("skips when Qdrant is not running (managed mode)", async () => {
    mockIsQdrantRunning.mockResolvedValue(false);

    await autoResumeIndexedProjects(TEST_PROJECT);

    expect(mockIsQdrantRunning).toHaveBeenCalled();
    expect(mockListCollections).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("Auto-resume: Qdrant not running, skipping");
  });

  it("skips when projectPath is root (/)", async () => {
    await autoResumeIndexedProjects("/");

    expect(mockListCollections).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "Auto-resume: CWD is root/home, no specific project — skipping",
      expect.objectContaining({ projectPath: "/" }),
    );
  });

  it("skips when projectPath is HOME", async () => {
    const home = process.env.HOME ?? "/tmp";
    await autoResumeIndexedProjects(home);

    expect(mockListCollections).not.toHaveBeenCalled();
  });

  it("skips when project has no collection (not yet indexed)", async () => {
    mockListCollections.mockResolvedValue([]);

    await autoResumeIndexedProjects(TEST_PROJECT);

    expect(mockListCollections).toHaveBeenCalled();
    expect(mockGetPersistedStatus).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "Auto-resume: current project not yet indexed, skipping",
      expect.objectContaining({ projectPath: TEST_PROJECT }),
    );
  });

  it("skips incomplete index recovery when another process holds the lock", async () => {
    const pid = projectIdFromPath(TEST_PROJECT);
    const coll = collectionName(pid);
    mockListCollections.mockResolvedValue([coll]);
    mockGetPersistedStatus.mockResolvedValue("in-progress");
    mockGetLockHolderPid.mockResolvedValue(12345);

    await autoResumeIndexedProjects(TEST_PROJECT);

    expect(mockGetLockHolderPid).toHaveBeenCalledWith(TEST_PROJECT, "index");
    expect(mockIndexProject).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "Auto-resume: skipping — another process is still indexing this project",
      expect.objectContaining({ orphanPid: 12345 }),
    );
  });

  it.each(["completed", "in-progress"] as const)("does not report a refused %s index as resumed", async (status) => {
    mockListCollections.mockResolvedValue([collectionName(projectIdFromPath(TEST_PROJECT))]);
    mockGetPersistedStatus.mockResolvedValue(status);
    mockGetLockHolderPid.mockResolvedValue(null);
    mockIsWatching.mockReturnValue(false);
    const skipped = "Refusing to index: project is being reclaimed";
    if (status === "completed") {
      mockUpdateProjectIndex.mockResolvedValueOnce({ added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: false, skipped });
    } else {
      mockIndexProject.mockResolvedValueOnce({ filesIndexed: 0, chunksCreated: 0, cancelled: false, skipped });
    }
    await autoResumeIndexedProjects(TEST_PROJECT);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("skipped"), expect.objectContaining({ reason: skipped }));
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringMatching(/up to date|recovery completed/), expect.anything());
    if (status === "in-progress") expect(mockStartWatchingAutomatically).not.toHaveBeenCalled();
  });

  it("resumes incomplete index when no lock holder exists", async () => {
    const pid = projectIdFromPath(TEST_PROJECT);
    const coll = collectionName(pid);
    mockListCollections.mockResolvedValue([coll]);
    mockGetPersistedStatus.mockResolvedValue("in-progress");
    mockGetLockHolderPid.mockResolvedValue(null);

    const indexResult = { filesIndexed: 8, chunksCreated: 100, cancelled: false };
    mockIndexProject.mockResolvedValue(indexResult);

    await autoResumeIndexedProjects(TEST_PROJECT);

    expect(mockIndexProject).toHaveBeenCalledWith(TEST_PROJECT, expect.any(Function), undefined, undefined, true);
    expect(logger.info).toHaveBeenCalledWith(
      "Auto-resume: detected incomplete index, resuming indexing",
      expect.objectContaining({ projectPath: TEST_PROJECT }),
    );

    // Wait a tick for the .then() chain to resolve
    await vi.waitFor(() => {
      expect(logger.info).toHaveBeenCalledWith(
        "Auto-resume: incomplete index recovery completed",
        expect.objectContaining({
          filesIndexed: 8,
          chunksCreated: 100,
          cancelled: false,
        }),
      );
    });
  });

  it("starts watcher after successful incomplete index recovery", async () => {
    const pid = projectIdFromPath(TEST_PROJECT);
    const coll = collectionName(pid);
    mockListCollections.mockResolvedValue([coll]);
    mockGetPersistedStatus.mockResolvedValue("in-progress");
    mockGetLockHolderPid.mockResolvedValue(null);
    mockIsWatching.mockReturnValue(false);
    mockIndexProject.mockResolvedValue({ filesIndexed: 1, chunksCreated: 10, cancelled: false });

    await autoResumeIndexedProjects(TEST_PROJECT);

    await vi.waitFor(() => {
      expect(mockStartWatchingAutomatically).toHaveBeenCalledWith(TEST_PROJECT);
    });
  });

  it("does not start watcher after cancelled recovery", async () => {
    const pid = projectIdFromPath(TEST_PROJECT);
    const coll = collectionName(pid);
    mockListCollections.mockResolvedValue([coll]);
    mockGetPersistedStatus.mockResolvedValue("in-progress");
    mockGetLockHolderPid.mockResolvedValue(null);
    mockIndexProject.mockResolvedValue({ filesIndexed: 1, chunksCreated: 10, cancelled: true });

    await autoResumeIndexedProjects(TEST_PROJECT);

    // Give the .then() time to fire
    await new Promise((r) => setTimeout(r, 50));
    expect(mockStartWatchingAutomatically).not.toHaveBeenCalled();
  });

  it("starts watcher and runs incremental update for completed index", async () => {
    const pid = projectIdFromPath(TEST_PROJECT);
    const coll = collectionName(pid);
    mockListCollections.mockResolvedValue([coll]);
    mockGetPersistedStatus.mockResolvedValue("completed");
    mockIsWatching.mockReturnValue(false);
    mockUpdateProjectIndex.mockResolvedValue({ added: 3, updated: 1, removed: 0, chunksCreated: 40, cancelled: false });

    await autoResumeIndexedProjects(TEST_PROJECT);

    expect(mockStartWatchingAutomatically).toHaveBeenCalledWith(TEST_PROJECT);
    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(TEST_PROJECT, ...catchUpArgs);

    await vi.waitFor(() => {
      expect(logger.info).toHaveBeenCalledWith(
        "Auto-resume: incremental update completed",
        expect.objectContaining({ filesChanged: 4 }),
      );
    });
  });

  it("logs 'up to date' when incremental update finds no changes", async () => {
    const pid = projectIdFromPath(TEST_PROJECT);
    const coll = collectionName(pid);
    mockListCollections.mockResolvedValue([coll]);
    mockGetPersistedStatus.mockResolvedValue("completed");
    mockIsWatching.mockReturnValue(false);
    mockUpdateProjectIndex.mockResolvedValue({ added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: false });

    await autoResumeIndexedProjects(TEST_PROJECT);

    await vi.waitFor(() => {
      expect(logger.info).toHaveBeenCalledWith(
        "Auto-resume: index is up to date",
        expect.objectContaining({ projectPath: TEST_PROJECT }),
      );
    });
  });

  it("does not re-start watcher if already watching", async () => {
    const pid = projectIdFromPath(TEST_PROJECT);
    const coll = collectionName(pid);
    mockListCollections.mockResolvedValue([coll]);
    mockGetPersistedStatus.mockResolvedValue("completed");
    mockIsWatching.mockReturnValue(true); // already watching
    mockUpdateProjectIndex.mockResolvedValue({ added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: false });

    await autoResumeIndexedProjects(TEST_PROJECT);

    expect(mockStartWatchingAutomatically).not.toHaveBeenCalled();
  });

  it("handles updateProjectIndex failure gracefully for completed index", async () => {
    const pid = projectIdFromPath(TEST_PROJECT);
    const coll = collectionName(pid);
    mockListCollections.mockResolvedValue([coll]);
    mockGetPersistedStatus.mockResolvedValue("completed");
    mockIsWatching.mockReturnValue(false);
    mockUpdateProjectIndex.mockRejectedValue(new Error("Qdrant unavailable"));

    await autoResumeIndexedProjects(TEST_PROJECT);

    await vi.waitFor(() => {
      expect(logger.warn).toHaveBeenCalledWith(
        "Auto-resume: incremental update failed (non-fatal)",
        expect.objectContaining({ error: "Qdrant unavailable" }),
      );
    });
  });

  it("handles indexProject failure gracefully for in-progress index", async () => {
    const pid = projectIdFromPath(TEST_PROJECT);
    const coll = collectionName(pid);
    mockListCollections.mockResolvedValue([coll]);
    mockGetPersistedStatus.mockResolvedValue("in-progress");
    mockGetLockHolderPid.mockResolvedValue(null);
    mockIndexProject.mockRejectedValue(new Error("Crash during resume"));

    await autoResumeIndexedProjects(TEST_PROJECT);

    await vi.waitFor(() => {
      expect(logger.warn).toHaveBeenCalledWith(
        "Auto-resume: incomplete index recovery failed (non-fatal)",
        expect.objectContaining({ error: "Crash during resume" }),
      );
    });
  });

  it("catches top-level errors and logs a warning", async () => {
    mockIsDockerAvailable.mockRejectedValue(new Error("Docker daemon gone"));

    await autoResumeIndexedProjects(TEST_PROJECT);

    expect(logger.warn).toHaveBeenCalledWith(
      "Auto-resume failed (non-fatal)",
      expect.objectContaining({ error: "Docker daemon gone" }),
    );
  });
});

// ── autoResumeIndexedProjects: multi-project modes (issue #70) ───────────

describe("autoResumeIndexedProjects (multi-project modes)", () => {
  // Real directories: the multi-project modes check fs.existsSync before
  // resuming, so mocked paths are not enough.
  let dirA: string;
  let dirB: string;
  let collA: string;
  let collB: string;

  const noChanges = { added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: false };

  /** Minimal valid metadata for a collection whose project lives at `projectPath`. */
  const metadataFor = (projectPath: string) => ({
    projectPath,
    lastIndexedAt: "2026-01-01T00:00:00.000Z",
    filesTotal: 1,
    filesIndexed: 1,
    indexingStatus: "completed" as const,
  });

  beforeEach(() => {
    dirA = fs.mkdtempSync(path.join(os.tmpdir(), "socraticode-resume-a-"));
    dirB = fs.mkdtempSync(path.join(os.tmpdir(), "socraticode-resume-b-"));
    collA = collectionName(projectIdFromPath(dirA));
    collB = collectionName(projectIdFromPath(dirB));

    mockListCollections.mockResolvedValue([collA, collB]);
    mockGetPersistedStatus.mockResolvedValue("completed");
    mockIsWatching.mockReturnValue(false);
    mockStartWatchingAutomatically.mockResolvedValue(true);
    mockUpdateProjectIndex.mockResolvedValue(noChanges);
  });

  afterEach(() => {
    for (const dir of [dirA, dirB]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });

  // ── SOCRATICODE_AUTO_RESUME_PROJECTS (explicit list) ───────────────────

  it("resumes each listed project strictly sequentially (no embedding stampede)", async () => {
    process.env.SOCRATICODE_AUTO_RESUME_PROJECTS = `${dirA},${dirB}`;

    // Project A's catch-up is held open: B must not start until it resolves.
    let resolveA!: (v: typeof noChanges) => void;
    const deferredA = new Promise<typeof noChanges>((res) => {
      resolveA = res;
    });
    mockUpdateProjectIndex.mockImplementation((p) =>
      p === dirA ? deferredA : Promise.resolve(noChanges),
    );

    const run = autoResumeIndexedProjects();

    await vi.waitFor(() => {
      expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirA, ...catchUpArgs);
    });
    // The whole point of sequential resume: B has not been touched while A's
    // update is still in flight.
    expect(mockUpdateProjectIndex).not.toHaveBeenCalledWith(dirB, ...catchUpArgs);
    expect(mockStartWatchingAutomatically).not.toHaveBeenCalledWith(dirB);

    resolveA(noChanges);
    await run;

    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirB, ...catchUpArgs);
    expect(mockStartWatchingAutomatically).toHaveBeenCalledWith(dirA);
    expect(mockStartWatchingAutomatically).toHaveBeenCalledWith(dirB);
  });

  it("skips list entries whose directory does not exist, with a warning, and resumes the rest", async () => {
    const missing = path.join(os.tmpdir(), "socraticode-resume-missing-does-not-exist");
    process.env.SOCRATICODE_AUTO_RESUME_PROJECTS = `${missing},${dirB}`;

    await autoResumeIndexedProjects();

    expect(logger.warn).toHaveBeenCalledWith(
      "Auto-resume: listed project directory does not exist, skipping",
      expect.objectContaining({ projectPath: missing }),
    );
    expect(mockUpdateProjectIndex).not.toHaveBeenCalledWith(missing, ...catchUpArgs);
    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirB, ...catchUpArgs);
  });

  it("warns (not info) when an explicitly listed project is not indexed", async () => {
    process.env.SOCRATICODE_AUTO_RESUME_PROJECTS = dirA;
    mockListCollections.mockResolvedValue([]); // nothing indexed

    await autoResumeIndexedProjects();

    // An unindexed cwd is normal (info), but an unindexed explicit entry is a
    // misconfiguration the user asked for: it must be visible at warn level.
    expect(logger.warn).toHaveBeenCalledWith(
      "Auto-resume: project not yet indexed, skipping",
      expect.objectContaining({ projectPath: dirA }),
    );
    expect(mockUpdateProjectIndex).not.toHaveBeenCalled();
  });

  it("deduplicates repeated list entries", async () => {
    process.env.SOCRATICODE_AUTO_RESUME_PROJECTS = `${dirA},${dirA}, ${dirA}`;

    await autoResumeIndexedProjects();

    const callsForA = mockUpdateProjectIndex.mock.calls.filter(([p]) => p === dirA);
    expect(callsForA).toHaveLength(1);
  });

  it("warns when the list contains no usable paths", async () => {
    process.env.SOCRATICODE_AUTO_RESUME_PROJECTS = " , ,";

    await autoResumeIndexedProjects();

    expect(logger.warn).toHaveBeenCalledWith(
      "Auto-resume: SOCRATICODE_AUTO_RESUME_PROJECTS is set but contains no paths",
    );
    expect(mockListCollections).not.toHaveBeenCalled();
  });

  it("explicit list takes precedence over SOCRATICODE_AUTO_RESUME=all", async () => {
    process.env.SOCRATICODE_AUTO_RESUME = "all";
    process.env.SOCRATICODE_AUTO_RESUME_PROJECTS = dirA;

    await autoResumeIndexedProjects();

    // =all mode would have read per-collection metadata; the explicit list
    // must win, so metadata is never consulted.
    expect(mockGetProjectMetadata).not.toHaveBeenCalled();
    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirA, ...catchUpArgs);
    expect(mockUpdateProjectIndex).not.toHaveBeenCalledWith(dirB, ...catchUpArgs);
  });

  // ── SOCRATICODE_AUTO_RESUME=all ─────────────────────────────────────────

  it("=all resumes every indexed project with a stored path, sequentially", async () => {
    process.env.SOCRATICODE_AUTO_RESUME = "all";
    mockGetProjectMetadata.mockImplementation(async (coll) =>
      coll === collA ? metadataFor(dirA) : metadataFor(dirB),
    );

    await autoResumeIndexedProjects();

    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirA, ...catchUpArgs);
    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirB, ...catchUpArgs);
    // Sequential: A's update was invoked before B's.
    const orderA = mockUpdateProjectIndex.mock.invocationCallOrder[
      mockUpdateProjectIndex.mock.calls.findIndex(([p]) => p === dirA)
    ];
    const orderB = mockUpdateProjectIndex.mock.invocationCallOrder[
      mockUpdateProjectIndex.mock.calls.findIndex(([p]) => p === dirB)
    ];
    expect(orderA).toBeLessThan(orderB);
  });

  it("=all warns and skips collections without a stored path (indexed before path tracking)", async () => {
    process.env.SOCRATICODE_AUTO_RESUME = "all";
    mockGetProjectMetadata.mockImplementation(async (coll) =>
      coll === collA ? null : metadataFor(dirB),
    );

    await autoResumeIndexedProjects();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("no stored path"),
      expect.objectContaining({ collection: collA }),
    );
    expect(mockUpdateProjectIndex).not.toHaveBeenCalledWith(dirA, ...catchUpArgs);
    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirB, ...catchUpArgs);
  });

  it("=all warns and skips stored paths that no longer exist on disk", async () => {
    process.env.SOCRATICODE_AUTO_RESUME = "all";
    const gone = path.join(os.tmpdir(), "socraticode-resume-gone-does-not-exist");
    mockGetProjectMetadata.mockImplementation(async (coll) =>
      coll === collA ? metadataFor(gone) : metadataFor(dirB),
    );

    await autoResumeIndexedProjects();

    expect(logger.warn).toHaveBeenCalledWith(
      "Auto-resume: indexed project directory no longer exists, skipping",
      expect.objectContaining({ projectPath: gone }),
    );
    expect(mockUpdateProjectIndex).not.toHaveBeenCalledWith(gone, ...catchUpArgs);
    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirB, ...catchUpArgs);
  });

  it("=all continues with remaining projects when one resume fails", async () => {
    process.env.SOCRATICODE_AUTO_RESUME = "all";
    mockGetProjectMetadata.mockImplementation(async (coll) =>
      coll === collA ? metadataFor(dirA) : metadataFor(dirB),
    );
    // A failure outside resumeProject's internal non-fatal handling: the
    // status lookup itself blows up for A.
    mockGetPersistedStatus.mockImplementation(async (p) => {
      if (p === dirA) throw new Error("Qdrant hiccup");
      return "completed";
    });

    await autoResumeIndexedProjects();

    expect(logger.warn).toHaveBeenCalledWith(
      "Auto-resume: project resume failed, continuing with remaining projects",
      expect.objectContaining({ projectPath: dirA, error: "Qdrant hiccup" }),
    );
    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirB, ...catchUpArgs);
  });

  it("=all logs and does nothing when no projects are indexed", async () => {
    process.env.SOCRATICODE_AUTO_RESUME = "all";
    mockListCollections.mockResolvedValue([]);

    await autoResumeIndexedProjects();

    expect(logger.info).toHaveBeenCalledWith(
      "Auto-resume: no indexed projects found, nothing to resume",
    );
    expect(mockGetProjectMetadata).not.toHaveBeenCalled();
    expect(mockUpdateProjectIndex).not.toHaveBeenCalled();
  });

  it("still runs the incremental catch-up when watcher startup throws", async () => {
    process.env.SOCRATICODE_AUTO_RESUME_PROJECTS = dirA;
    mockStartWatchingAutomatically.mockRejectedValue(new Error("inotify limit reached"));

    await autoResumeIndexedProjects();

    // A project without a live watcher is degraded; a project with a stale
    // index is broken for search. The catch-up must survive watcher failure.
    expect(logger.warn).toHaveBeenCalledWith(
      "Auto-resume: failed to start watcher, continuing with incremental catch-up",
      expect.objectContaining({ projectPath: dirA, error: "inotify limit reached" }),
    );
    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirA, ...catchUpArgs);
  });

  it("unrecognized SOCRATICODE_AUTO_RESUME value warns and falls back to default cwd behavior", async () => {
    process.env.SOCRATICODE_AUTO_RESUME = "yes";
    mockListCollections.mockResolvedValue([collA]);

    await autoResumeIndexedProjects(dirA);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("unrecognized SOCRATICODE_AUTO_RESUME value"),
      expect.objectContaining({ value: "yes" }),
    );
    // Default behavior still runs for the provided (cwd) project.
    expect(mockStartWatchingAutomatically).toHaveBeenCalledWith(dirA);
    expect(mockUpdateProjectIndex).toHaveBeenCalledWith(dirA, ...catchUpArgs);
  });
});

// ── awaitActiveIndexing ──────────────────────────────────────────────────

describe("awaitActiveIndexing", () => {
  it("returns immediately when no indexing is in progress", async () => {
    mockGetIndexingInProgress.mockReturnValue([]);

    const start = Date.now();
    await awaitActiveIndexing(5000);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(200);
  });

  it("waits until indexing completes", async () => {
    // First call returns active, subsequent calls return empty
    let calls = 0;
    mockGetIndexingInProgress.mockImplementation(() => {
      calls++;
      return calls <= 2 ? ["/tmp/proj"] : [];
    });

    await awaitActiveIndexing(10_000);

    expect(calls).toBeGreaterThan(2);
  });

  it("times out and logs a warning when indexing persists", async () => {
    mockGetIndexingInProgress.mockReturnValue(["/tmp/stuck-project"]);

    await awaitActiveIndexing(1000); // 1 second timeout

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Forcing shutdown"),
      expect.objectContaining({ projects: ["/tmp/stuck-project"] }),
    );
  });

  it("logs active projects at the start", async () => {
    mockGetIndexingInProgress
      .mockReturnValueOnce(["/proj-a", "/proj-b"]) // first call — reported
      .mockReturnValue([]); // subsequent — done

    await awaitActiveIndexing(5000);

    expect(logger.info).toHaveBeenCalledWith(
      "Waiting for active indexing to complete before shutdown",
      expect.objectContaining({ projects: ["/proj-a", "/proj-b"] }),
    );
  });
});

// ── gracefulShutdown ─────────────────────────────────────────────────────

describe("gracefulShutdown", () => {
  it("waits for direct deletion before releasing its writer locks", async () => {
    let finish!: () => void;
    vi.mocked(drainProjectRemovals).mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const shutdown = gracefulShutdown("SIGTERM");
    await vi.waitFor(() => expect(drainProjectRemovals).toHaveBeenCalledOnce());
    expect(mockReleaseAllLocks).not.toHaveBeenCalled();
    finish();
    await shutdown;
    expect(mockReleaseAllLocks).toHaveBeenCalledOnce();
  });

  it("requests cancellation for all in-progress projects", async () => {
    mockGetIndexingInProgress
      .mockReturnValueOnce(["/proj-a", "/proj-b"]) // for cancellation loop
      .mockReturnValue([]); // for awaitActiveIndexing

    await gracefulShutdown("SIGTERM");

    expect(mockRequestCancellation).toHaveBeenCalledWith("/proj-a");
    expect(mockRequestCancellation).toHaveBeenCalledWith("/proj-b");
  });

  it("stops all watchers and releases all locks", async () => {
    await gracefulShutdown("SIGINT");

    expect(mockStopAllWatchers).toHaveBeenCalled();
    expect(mockReleaseAllLocks).toHaveBeenCalled();
  });

  it("calls the closeServer callback if provided", async () => {
    const closeFn = vi.fn().mockResolvedValue(undefined);

    await gracefulShutdown("SIGTERM", closeFn);

    expect(closeFn).toHaveBeenCalledOnce();
  });

  it("works without a closeServer callback", async () => {
    // Should not throw
    await gracefulShutdown("stdin EOF");
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("stdin EOF"));
  });

  it("logs the signal name", async () => {
    await gracefulShutdown("SIGTERM");

    expect(logger.info).toHaveBeenCalledWith("Received SIGTERM, shutting down gracefully...");
  });

  it("logs completion at the end", async () => {
    await gracefulShutdown("SIGTERM");

    expect(logger.info).toHaveBeenCalledWith("Graceful shutdown complete");
  });
});
