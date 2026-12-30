// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited

import { createHash, type Hash } from "node:crypto";
import { type BigIntStats, constants as fsConstants, lstatSync, statSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { callbackify } from "node:util";
import { type Lang, parse } from "@ast-grep/napi";
import { glob } from "glob";
import { collectionName, projectIdFromPath } from "../config.js";
import {
  CHUNK_OVERLAP,
  CHUNK_SIZE,
  EXTENSION_LANGUAGE_MAP,
  EXTRA_EXTENSIONS,
  getLanguageFromExtension,
  hashContent,
  INDEX_BATCH_SIZE,
  indexExtensionlessEnabled,
  MAX_AVG_LINE_LENGTH,
  MAX_CHUNK_CHARS,
  PENDING_CHUNK_REPAIR,
  SPECIAL_FILES,
  STORED_ONLY_CHUNK_REPAIR,
  SUPPORTED_EXTENSIONS
} from "../constants.js";
import type { FileChunk } from "../types.js";
import {
  continuationId,
  SPLITTING_INDEX_FORMAT_VERSION,
  splitTextToCharCap,
  toWellFormedText,
  truncateToCharCap,
  uuidFromSeed,
} from "./chunk-split.js";
import { ensureDynamicLanguages, gdscriptParserAvailable, getAstGrepLang, rebuildGraph, removeGraph, shouldRebuildGraph } from "./code-graph.js";
import { ensureArtifactsIndexed, loadConfig, removeAllArtifacts } from "./context-artifacts.js";
import { analyzeElixirTemplate, ensureElixirTemplateParsers, isElixirTemplateExtension } from "./elixir-templates.js";
import { generateEmbeddings, prepareDocumentText } from "./embeddings.js";
import { detectExtensionFromSource, readOpenFileHead, resolveExtensionlessExtensionStrict } from "./extensionless.js";
import { type GitRefreshTarget, gitRefreshTarget, readGitState } from "./git-state.js";
import { createIgnoreFilter, shouldIgnore } from "./ignore.js";
import {
  CURRENT_INDEX_FORMAT_VERSION,
  documentTextProfile,
  type EffectiveIndexProfile,
  ensureEffectiveEmbeddingReady,
  profileExtensionLanguageMap,
  resolveEffectiveIndexProfile,
  withEffectiveEmbedding,
} from "./index-profile.js";
import { acquireProjectLock, releaseProjectLock } from "./lock.js";
import { logger } from "./logger.js";
import {
  type CollectionInfo,
  deleteCollection,
  deleteFileChunks,
  deleteProjectMetadata,
  ensureCollection,
  getCollectionInfo,
  getProjectMetadata,
  hasFileChunks,
  listIndexedFilePaths,
  loadIndexingStatus,
  loadProjectEffectiveProfile,
  loadProjectHashes,
  MissingRetainedChunks,
  matchesFileChunkLayout,
  pruneSupersededFileChunks,
  saveProjectMetadata,
  upsertPreEmbeddedChunks,
} from "./qdrant.js";
import { acquireReclamationBarrier, assertNoReclamationBarrier, ReclamationBarrierError } from "./reclamation-barrier.js";

export const FILE_SCAN_BATCH = 50; // Number of files to scan/chunk in parallel (I/O only, no network)


/** A full-index fallback can reuse the hashes loaded under the same project lock. */
const projectHashes = new Map<string, Map<string, string>>();
const projectHashesLoaded = new Set<string>();

/** Progress details for an in-flight indexing operation */
export interface IndexingProgress {
  type: "full-index" | "incremental-update";
  startedAt: number;  // Date.now()
  filesTotal: number;
  filesProcessed: number;
  chunksTotal?: number;
  chunksProcessed?: number;
  /** Total number of file batches (each up to INDEX_BATCH_SIZE files) */
  batchesTotal?: number;
  /** Number of file batches fully processed and checkpointed */
  batchesProcessed?: number;
  phase: string;
  error?: string;
}

/** Summary of a completed indexing operation */
export interface IndexingCompleted {
  type: "full-index" | "incremental-update";
  completedAt: number;  // Date.now()
  durationMs: number;
  filesProcessed: number;
  chunksCreated: number;
  error?: string;
}

/** Track which projects currently have an indexing operation in flight */
const indexingInProgress = new Map<string, IndexingProgress>();

/** Track the last completed indexing operation per project */
const lastCompleted = new Map<string, IndexingCompleted>();

function recordCompletion(projectPath: string, progress: IndexingProgress, result: IndexingCompleted): void {
  // Only the registered run may publish its result. A completed successor
  // removes its own entry, so a late predecessor still cannot overwrite it.
  if (indexingInProgress.get(projectPath) === progress) lastCompleted.set(projectPath, result);
}

/** The current writer receives new stop requests. Each writer retains its own signal. */
const cancellationControllers = new Map<string, AbortController>();

/** Check if a project is currently being indexed (full index or incremental update) */
export function isIndexingInProgress(projectPath: string): boolean {
  return indexingInProgress.has(path.resolve(projectPath));
}

/** Get progress details for a project currently being indexed */
export function getIndexingProgress(projectPath: string): IndexingProgress | null {
  return indexingInProgress.get(path.resolve(projectPath)) ?? null;
}

/** Set or clear progress for a project (used by index-tools during infrastructure setup) */
export function setIndexingProgress(projectPath: string, progress: IndexingProgress | null): void {
  const resolved = path.resolve(projectPath);
  if (progress) {
    indexingInProgress.set(resolved, progress);
  } else {
    indexingInProgress.delete(resolved);
  }
}

/** Get the last completed indexing operation for a project */
export function getLastCompleted(projectPath: string): IndexingCompleted | null {
  return lastCompleted.get(path.resolve(projectPath)) ?? null;
}

/** Get all projects currently being indexed */
export function getIndexingInProgressProjects(): string[] {
  return Array.from(indexingInProgress.keys());
}

/** Check if a project's index is complete by querying persisted metadata in Qdrant.
 *  Returns "completed", "in-progress", or "unknown" (no metadata found). */
export async function getPersistedIndexingStatus(projectPath: string): Promise<"completed" | "in-progress" | "unknown"> {
  const resolvedPath = path.resolve(projectPath);
  const projectId = projectIdFromPath(resolvedPath);
  const collection = collectionName(projectId);
  const metadata = await getProjectMetadata(collection);
  if (!metadata) return "unknown";
  return metadata.indexingStatus;
}

/** Request graceful cancellation of an in-flight indexing operation.
 *  The operation will stop after the current batch finishes and checkpoint. */
export function requestCancellation(projectPath: string): boolean {
  const resolved = path.resolve(projectPath);
  if (!indexingInProgress.has(resolved)) return false;
  const controller = cancellationControllers.get(resolved) ?? new AbortController();
  controller.abort();
  cancellationControllers.set(resolved, controller);
  logger.info("Cancellation requested — will stop after current batch", { projectPath: resolved });
  return true;
}

function beginIndexCancellation(projectPath: string): AbortSignal {
  // MCP clears setup progress before launching its writer. Carry a stop
  // accepted during setup into that run. An overlapping writer has its own signal.
  const setup = indexingInProgress.has(projectPath) ? undefined : cancellationControllers.get(projectPath);
  const controller = setup ?? new AbortController();
  cancellationControllers.set(projectPath, controller);
  return controller.signal;
}

/** Keep ownership scoped to this acquisition, even if another local run takes the same lock. */
function indexLockOwnership(projectPath: string) {
  let held = true;
  return {
    ownsLock: () => held,
    onCompromised: () => {
      held = false;
      logger.warn("Index lock lost while indexing — cancelling to avoid racing the new holder", { projectPath });
    },
  };
}

/**
 * Checkpoint the result after processing the readable files. Failed repairs stay
 * in progress. Undo a completed transition only while this process owns the lock.
 *
 * The gate before the call cannot close the window on its own:
 * `saveProjectMetadata` is asynchronous and a compromise arrives from
 * proper-lockfile's timer, so cancellation can land after the check and before
 * the write does.
 *
 * The repair is therefore conditional on ownership rather than on cancellation
 * alone. A user-requested stop leaves the lock held, so the status can safely be
 * put back. A lost lock means another process may already have written its own
 * status and hashes, and correcting ours would overwrite theirs — so once
 * ownership is known to be gone, no further write is started at all. Qdrant
 * offers no conditional upsert to distinguish the two after the fact, which is
 * exactly why the decision is made before writing rather than after.
 *
 * Returns whether indexing can continue with its post-checkpoint work.
 */
async function persistIndexResult(
  collection: string,
  resolvedPath: string,
  filesTotal: number,
  filesIndexed: number,
  hashes: Map<string, string>,
  effectiveProfile: EffectiveIndexProfile,
  ownsLock: () => boolean,
  signal: AbortSignal,
  pendingRepairs: boolean,
  layouts: ReadonlyMap<string, string>,
  previousLayouts: ReadonlyMap<string, string>,
): Promise<boolean> {
  if (!ownsLock() || signal.aborted) return false;
  await saveProjectMetadata(
    collection,
    resolvedPath,
    filesTotal,
    filesIndexed,
    hashes,
    pendingRepairs ? "in-progress" : "completed",
    effectiveProfile,
    pendingRepairs ? ownsLock : () => ownsLock() && !signal.aborted,
    layouts,
    previousLayouts,
  );

  if (!ownsLock()) {
    logger.warn(
      "Cancelled while completing and the lock is no longer held — leaving metadata alone rather than overwriting the new holder",
      { projectPath: resolvedPath, collection },
    );
    return false;
  }

  if (!signal.aborted) return true;
  if (pendingRepairs) return false;

  logger.warn("Cancelled while the completed status was being written — reverting to in-progress", {
    projectPath: resolvedPath,
    collection,
  });
  await saveProjectMetadata(
    collection,
    resolvedPath,
    filesTotal,
    filesIndexed,
    hashes,
    "in-progress",
    effectiveProfile,
    ownsLock,
    layouts,
    previousLayouts,
  );
  return false;
}

async function getProjectHashes(projectId: string, collection: string, resolvedProjectPath?: string): Promise<Map<string, string>> {
  if (!projectHashes.has(projectId)) {
    // Try to load from Qdrant (persistent storage).
    // loadProjectHashes now throws on transient errors (instead of returning null),
    // so a Qdrant blip will propagate up rather than silently returning empty hashes
    // (which could cascade into a destructive clean-start).
    if (!projectHashesLoaded.has(projectId)) {
      projectHashesLoaded.add(projectId);
      const stored = await loadProjectHashes(collection, true);
      if (stored) {
        // Migrate absolute-path keys to relative paths (one-time, transparent).
        // Indexes built before the relative-path fix stored absolute paths as hash keys.
        const migrated = migrateAbsolutePathKeys(stored, resolvedProjectPath);
        logger.info("Loaded file hashes from Qdrant", { projectId, count: migrated.size, wasMigrated: migrated !== stored });
        projectHashes.set(projectId, migrated);
        return migrated;
      }
    }
    projectHashes.set(projectId, new Map());
  }
  return projectHashes.get(projectId) as Map<string, string>;
}

interface ChunkAudit {
  pending: Set<string>;
  observed: Map<string, string>;
  layouts: Map<string, string>;
  previousLayouts: Map<string, string>;
}

interface PreparedFile {
  relativePath: string;
  absolutePath: string;
  contentHash: string;
  chunks: FileChunk[];
  pruneOnly: boolean;
  legacyLayout?: ReadonlyMap<string, string>;
}

const EMPTY_CHUNK_LAYOUT = createHash("sha256").digest("hex");

/** Compare the ID stream returned by Qdrant's default ascending-ID scroll. */
async function reconcileHashesWithStoredPoints(
  collection: string, hashes: Map<string, string>, hasExistingData: boolean, collectionExists: boolean,
): Promise<ChunkAudit> {
  const pending = new Set<string>();
  const observed = new Map<string, string>();
  const layouts = new Map<string, string>();
  const previousLayouts = new Map<string, string>();
  for (const [file, hash] of hashes) {
    if (hash === PENDING_CHUNK_REPAIR || hash === STORED_ONLY_CHUNK_REPAIR) pending.add(file);
  }
  // Only an expected empty layout proves that a tracked file needs no points.
  // Older in-progress manifests can retain an ordinary hash after a deletion.
  const hasManifestOrPoints = hashes.size > 0 || hasExistingData;
  const interrupted = hasManifestOrPoints &&
    await loadIndexingStatus(collection, collectionExists ? layouts : undefined, collectionExists ? previousLayouts : undefined) === "in-progress";
  if (collectionExists && hasManifestOrPoints) {
    const streams = new Map<string, Hash>();
    await listIndexedFilePaths(collection, undefined, (file, storedHash, id) => {
      if (!hashes.has(file) || storedHash !== hashes.get(file)) pending.add(file);
      let stream = streams.get(file);
      if (!stream) {
        stream = createHash("sha256");
        streams.set(file, stream);
      }
      stream.update(String(id)).update("\n");
    });
    for (const [file, stream] of streams) observed.set(file, stream.digest("hex"));
  }
  for (const [file, hash] of hashes) {
    // An older layout can establish that points were lost without being used
    // as a shortcut for validating the current chunker.
    const proof = layouts.get(file) ?? previousLayouts.get(file);
    const actual = observed.get(file) ?? EMPTY_CHUNK_LAYOUT;
    const hasRecordedLayout = proof?.startsWith(`${hash}:`);
    if (proof && hasRecordedLayout && proof !== `${hash}:${actual}`) {
      pending.add(file);
    }
    if (!hasRecordedLayout && !observed.has(file) && (interrupted || !hasExistingData)) {
      // Recover old checkpoints that predate layout records. A recorded layout
      // with missing points stays report-only unless a replacement was pending.
      pending.add(file);
      hashes.set(file, PENDING_CHUNK_REPAIR);
    }
  }
  for (const file of pending) {
    const previous = hashes.get(file);
    if (previous === undefined) {
      hashes.set(file, STORED_ONLY_CHUNK_REPAIR);
    } else if (previous === STORED_ONLY_CHUNK_REPAIR && !observed.has(file)) {
      hashes.set(file, PENDING_CHUNK_REPAIR);
    }
  }
  return { pending, observed, layouts, previousLayouts };
}

function verifiedChunkLayout(audit: ChunkAudit, file: string, hash: string | undefined): boolean {
  return hash !== undefined && audit.layouts.get(file) === `${hash}:${audit.observed.get(file) ?? EMPTY_CHUNK_LAYOUT}`;
}

function chunksNeedingIndex(
  absolutePath: string, relativePath: string, content: string, contentHash: string,
  hashes: Map<string, string>, audit: ChunkAudit, profile: EffectiveIndexProfile, extensionLanguageMap: Map<string, string>,
): PreparedFile | null {
  const previousHash = hashes.get(relativePath);
  const sameContent = previousHash === contentHash;
  const observed = audit.observed.get(relativePath) ?? EMPTY_CHUNK_LAYOUT;
  const pending = audit.pending.has(relativePath);
  if (sameContent && !pending && verifiedChunkLayout(audit, relativePath, contentHash)) return null;

  const options = {
    maxChunkChars: profile.maxChunkChars, extensionLanguageMap, indexFormatVersion: profile.indexFormatVersion,
  };
  const chunks = chunkFileContent(absolutePath, relativePath, content, options);
  const expected = createHash("sha256");
  const expectedIds = new Set(chunks.map(chunk => chunk.id));
  for (const id of [...expectedIds].sort()) expected.update(id).update("\n");
  const signature = expected.digest("hex");
  const legacyLayout = sameContent && audit.observed.has(relativePath) && (pending || signature !== observed)
    ? new Map(chunkFileContent(absolutePath, relativePath, content, { ...options, lineFallback: true })
        .map(chunk => [chunk.id, chunk.content]))
    : undefined;
  audit.layouts.set(relativePath, `${contentHash}:${signature}`);
  if (sameContent) {
    if (!pending && signature === observed) return null;
    // Keep the saved hash so a later attempt still verifies the same file.
    audit.pending.add(relativePath);
  } else if (previousHash !== undefined && previousHash !== STORED_ONLY_CHUNK_REPAIR) {
    // Persist the intent before changing points, even for a normal edit. If the
    // source is restored after an interrupted replacement it still needs repair.
    hashes.set(relativePath, PENDING_CHUNK_REPAIR);
  }
  return { absolutePath, relativePath, contentHash, chunks, pruneOnly: sameContent, legacyLayout };
}

function cancelledBeforeIndexWrites(
  projectPath: string, progress: IndexingProgress, ownsLock: () => boolean, signal: AbortSignal,
  onProgress?: (message: string) => void,
): boolean {
  if (ownsLock() && !signal.aborted) return false;
  const completedAt = Date.now();
  const message = "Indexing cancelled before writing any chunks or checkpoints.";
  onProgress?.(message);
  recordCompletion(projectPath, progress, {
    type: progress.type, completedAt, durationMs: completedAt - progress.startedAt,
    filesProcessed: 0, chunksCreated: 0, error: message,
  });
  return true;
}

/**
 * Migrate hash map keys from absolute paths to relative paths.
 * Returns a new map if migration was needed, or the original map if keys are already relative.
 */
function migrateAbsolutePathKeys(hashes: Map<string, string>, resolvedProjectPath?: string): Map<string, string> {
  if (hashes.size === 0) return hashes;

  // Check if keys look like absolute paths
  const firstKey = hashes.keys().next().value as string;
  if (!firstKey.startsWith("/") && !firstKey.startsWith("\\")) return hashes;

  // Try to strip the stored project path prefix, or detect the common prefix
  const prefix = resolvedProjectPath
    ? `${resolvedProjectPath}/`
    : detectCommonPrefix(hashes);

  if (!prefix) {
    logger.warn("Hash keys appear absolute but could not determine prefix to strip — skipping migration");
    return hashes;
  }

  const migrated = new Map<string, string>();
  for (const [absPath, hash] of hashes) {
    const relative = absPath.startsWith(prefix) ? absPath.slice(prefix.length) : absPath;
    migrated.set(relative, hash);
  }

  logger.info("Migrated hash keys from absolute to relative paths", { count: migrated.size, prefix });
  return migrated;
}

/** Detect the longest common directory prefix across all hash keys */
function detectCommonPrefix(hashes: Map<string, string>): string | null {
  const keys = Array.from(hashes.keys());
  if (keys.length === 0) return null;

  let prefix = keys[0];
  for (let i = 1; i < keys.length; i++) {
    while (!keys[i].startsWith(prefix)) {
      const lastSlash = prefix.lastIndexOf("/");
      if (lastSlash <= 0) return null;
      prefix = prefix.slice(0, lastSlash + 1);
    }
  }

  // Ensure prefix ends with /
  if (!prefix.endsWith("/")) {
    const lastSlash = prefix.lastIndexOf("/");
    if (lastSlash <= 0) return null;
    prefix = prefix.slice(0, lastSlash + 1);
  }

  return prefix;
}

// `hashContent` now lives in constants.ts, shared with the graph's input
// recording; re-exported here because this module is where callers look for it.
export { hashContent };

/** Generate a stable chunk ID as a valid UUID (required by Qdrant) */
export function chunkId(relativePath: string, startLine: number): string {
  return uuidFromSeed(`${relativePath}:${startLine}`);
}

/** Check if a file should be indexed based on extension or name */
export function isIndexableFile(
  fileName: string,
  extraExts?: Set<string>,
  extensionLanguageMap: Map<string, string> = EXTENSION_LANGUAGE_MAP,
): boolean {
  if (SPECIAL_FILES.has(fileName)) return true;
  const ext = path.extname(fileName).toLowerCase();
  if (SUPPORTED_EXTENSIONS.has(ext)) return true;
  // Extensions mapped to a real language via EXTENSION_LANGUAGE_MAP are
  // first-class source files, not plaintext extras.
  if (extensionLanguageMap.has(ext)) return true;
  // Check extra extensions (from env var + tool parameter)
  const extras = extraExts ?? EXTRA_EXTENSIONS;
  return extras.has(ext);
}

/** AST node kinds that represent top-level declarations per language */
const TOP_LEVEL_KINDS: Record<string, string[]> = {
  // JS/TS
  JavaScript: ["function_declaration", "class_declaration", "export_statement",
               "lexical_declaration", "variable_declaration", "expression_statement"],
  TypeScript: ["function_declaration", "class_declaration", "export_statement",
               "lexical_declaration", "variable_declaration", "interface_declaration",
               "type_alias_declaration", "enum_declaration", "expression_statement"],
  Tsx:        ["function_declaration", "class_declaration", "export_statement",
               "lexical_declaration", "variable_declaration", "interface_declaration",
               "type_alias_declaration", "enum_declaration", "expression_statement"],
  // Python
  python:     ["function_definition", "class_definition", "decorated_definition"],
  // Java / Kotlin / Scala
  java:       ["class_declaration", "interface_declaration", "enum_declaration", "method_declaration"],
  kotlin:     ["class_declaration", "function_declaration", "object_declaration"],
  scala:      ["class_definition", "object_definition", "trait_definition", "function_definition"],
  // C / C++
  c:          ["function_definition", "struct_specifier", "enum_specifier", "declaration"],
  cpp:        ["function_definition", "class_specifier", "struct_specifier", "namespace_definition", "declaration"],
  // Others
  csharp:     ["class_declaration", "interface_declaration", "method_declaration", "namespace_declaration"],
  go:         ["function_declaration", "method_declaration", "type_declaration"],
  rust:       ["function_item", "impl_item", "struct_item", "enum_item", "trait_item", "mod_item"],
  ruby:       ["method", "class", "module", "singleton_method"],
  php:        ["function_definition", "class_declaration", "method_declaration", "trait_declaration"],
  swift:      ["function_declaration", "class_declaration", "struct_declaration", "protocol_declaration", "extension_declaration"],
  bash:       ["function_definition"],
  // Dart: class/mixin/enum/extension nodes span their bodies, but a top-level
  // function is a `function_signature` followed by a SIBLING `function_body`
  // starting on the same line. Both kinds are listed so the overlap-merge in
  // findAstBoundaries fuses each signature/body pair into one region.
  dart:       ["class_definition", "mixin_declaration", "enum_declaration", "extension_declaration", "type_alias", "function_signature", "function_body"],
  elixir:     ["call"],
  // GDScript (Godot)
  gdscript:   ["function_definition", "class_definition", "variable_statement",
               "export_variable_statement", "onready_variable_statement",
               "signal_statement", "const_statement", "enum_definition",
               "extends_statement", "class_name_statement"],
};

/** Minimum lines for a chunk to stand on its own (otherwise merge with neighbors) */
const MIN_CHUNK_LINES = 5;
/** Maximum lines for a single AST chunk before sub-chunking */
const MAX_CHUNK_LINES = 150;

interface AstRegion {
  startLine: number; // 0-based
  endLine: number;   // 0-based exclusive
}

/**
 * Use ast-grep to find top-level declaration boundaries in source code.
 * Returns sorted, non-overlapping regions.
 */
function findAstBoundaries(source: string, lang: Lang | string): AstRegion[] {
  const langKey = String(lang);
  const kinds = TOP_LEVEL_KINDS[langKey];
  if (!kinds) return [];
  // GDScript parser is registered dynamically and may be unavailable on
  // platforms without a compatible prebuild (e.g. linux-arm64). Skip AST
  // chunking there — files fall back to line-based chunking.
  if (langKey === "gdscript" && !gdscriptParserAvailable) return [];

  try {
    const root = parse(lang, source).root();
    const regions: AstRegion[] = [];

    for (const kind of kinds) {
      for (const node of root.findAll({ rule: { kind } })) {
        const range = node.range();
        // Only top-level nodes (depth 1 from root, or depth 2 for namespace/module wrappers)
        const parent = node.parent();
        const grandparent = parent?.parent();
        const isTopLevel = !parent || parent.kind() === "program" || parent.kind() === "source" || parent.kind() === "source_file"
          || parent.kind() === "translation_unit" || parent.kind() === "module"
          || parent.kind() === "export_statement" || parent.kind() === "decorated_definition"
          || parent.kind() === "compilation_unit"
          // Depth 2: e.g., class inside namespace
          || (grandparent && (grandparent.kind() === "program" || grandparent.kind() === "source_file"
            || grandparent.kind() === "translation_unit" || grandparent.kind() === "compilation_unit"
            || grandparent.kind() === "source"));

        if (isTopLevel) {
          regions.push({ startLine: range.start.line, endLine: range.end.line + 1 });
        }
      }
    }

    // Sort by start line and merge overlapping regions
    regions.sort((a, b) => a.startLine - b.startLine);
    const merged: AstRegion[] = [];
    for (const r of regions) {
      const last = merged[merged.length - 1];
      if (last && r.startLine <= last.endLine) {
        last.endLine = Math.max(last.endLine, r.endLine);
      } else {
        merged.push({ ...r });
      }
    }

    return merged;
  } catch {
    return [];
  }
}

/**
 * Enforce the per-chunk character cap on every chunking strategy.
 *
 * On a collection indexed as format 2 the cap is a split boundary: a chunk
 * longer than it becomes as many chunks as it needs, and nothing but
 * whitespace-only pieces is dropped. A collection stored below that keeps
 * truncating, so its stored representation stays what its profile says.
 *
 * Truncation was the behaviour everywhere. Chunks are cut by line count
 * (CHUNK_SIZE) while the cap counts characters, so a window of CHUNK_SIZE lines
 * overflows as soon as its lines average more than
 * MAX_CHUNK_CHARS / CHUNK_SIZE characters — which ordinary source and prose
 * both do — and everything past the cap reached neither the vector, nor the
 * payload, nor the BM25 text. No search could retrieve it.
 *
 * The provider's pre-truncation still stands behind this as the last-resort
 * defence; this cap ensures chunks are already within bounds before that.
 */
function splitToCharCap(
  chunks: FileChunk[],
  maxChunkChars: number = MAX_CHUNK_CHARS,
  indexFormatVersion: number = CURRENT_INDEX_FORMAT_VERSION,
): FileChunk[] {
  // A collection keeps the representation it was created with. Splitting is the
  // format-2 representation; a collection stored as format 0 or 1 must keep
  // truncating, for files that changed and for files discovered after the
  // upgrade alike, so that what is written never drifts from what its persisted
  // effective profile says.
  if (indexFormatVersion < SPLITTING_INDEX_FORMAT_VERSION) {
    return chunks
      .map((c) =>
        c.content.length > maxChunkChars
          ? { ...c, content: truncateToCharCap(c.content, maxChunkChars) }
          : c,
      )
      .filter((c) => c.content.trim().length > 0);
  }
  // Terminal invariant: never emit a chunk with no non-whitespace content.
  // Four of the five `return` paths in chunkFileContent pass through here (the
  // fifth returns []), so this is the one place that can guarantee the property
  // for every chunking strategy — including zero-byte and whitespace-only files,
  // which reach chunkByLines and would otherwise yield a single blank chunk.
  // Safe to drop: chunk ids are derived from the chunk's own position, so
  // removing a chunk never renumbers any other.
  //
  // ORDER MATTERS: split first, then filter. A chunk can be all whitespace up to
  // the cap and hold its only real content past it; filtering first would keep
  // the piece that turns out blank and drop nothing, so the invariant would not
  // actually hold on the returned chunks.
  const split =
    chunks.every((c) => c.content.length <= maxChunkChars)
      ? chunks
      : chunks.flatMap((c) =>
          c.content.length > maxChunkChars
            ? splitOversizedChunk(c, maxChunkChars)
            : [c],
        );
  return split.filter((c) => c.content.trim().length > 0);
}

/**
 * Split one over-long chunk into cap-sized pieces.
 *
 * Ordinary source and prose use the newline-first boundary rule. Minified code
 * has a separate token-safe rule in `chunkByCharacters`; routing this path
 * through that chunker would make ordinary chunks change representation too.
 * The ids and line numbers here are rebased onto the parent, so the pieces stay
 * addressable and keep pointing at the lines they came from.
 */
function splitOversizedChunk(chunk: FileChunk, maxChunkChars: number): FileChunk[] {
  // Only reachable for format 2: splitToCharCap returns before this for a
  // collection stored below it.
  const pieces = splitTextToCharCap(chunk.content, maxChunkChars);
  return pieces.map((piece, index) => ({
    ...chunk,
    content: piece.text,
    // The first piece inherits the parent's identity — same id, same startLine —
    // so a chunk that needed no splitting and one that did agree on where they
    // begin. Continuations are seeded from the parent id (see continuationId).
    id: index === 0 ? chunk.id : continuationId(chunk.id, index),
    // split helper counts lines from 1 within the slice it was given; the
    // parent's own startLine puts them back on the file's line numbering. This
    // also re-derives the parent's endLine, which truncation used to leave
    // claiming lines the chunk no longer held.
    startLine: chunk.startLine + piece.startLine - 1,
    // The parent's last piece ends where the parent ended. Deriving it from the
    // piece instead would come up a line short whenever the parent's final line
    // is blank: the text then ends on a newline, and a trailing newline closes
    // the last line rather than opening another. Together the pieces cover the
    // parent exactly, so the last one has to reach its end.
    endLine:
      index === pieces.length - 1 ? chunk.endLine : chunk.startLine + piece.endLine - 1,
    type: chunk.type,
  }));
}

/**
 * Character-based chunking for minified/bundled content whose average line
 * length exceeds MAX_AVG_LINE_LENGTH, so that chunks stay within
 * MAX_CHUNK_CHARS.
 *
 * Where the boundary falls depends on the collection's stored format, because
 * a collection keeps the representation it was created with. Format 0 and 1
 * run the released scan, which accepts a newline, space, tab, semicolon or
 * comma near the end of the window and so usually avoids splitting
 * mid-identifier. Format 2 preserves that boundary set, but bounds the scan
 * inside the cap and corrects line-ending and Unicode-pair handling — see
 * splitTextToCharCap.
 *
 * NOTE: The chunk `id` uses the byte offset as its discriminator (not the
 * line number) because minified files may consist of a single very long
 * line, making startLine identical across all chunks.
 */
function chunkByCharacters(
  filePath: string,
  relativePath: string,
  content: string,
  language: string,
  maxChunkChars: number,
  indexFormatVersion: number,
): FileChunk[] {
  // Format 0 and 1 keep the released algorithm exactly — boundaries, offsets
  // and ids alike. This path already produces chunks within the cap, so the
  // gate in splitToCharCap runs too late to restore them; the choice has to be
  // made here.
  if (indexFormatVersion < SPLITTING_INDEX_FORMAT_VERSION) {
    return chunkByCharactersLegacy(filePath, relativePath, content, language, maxChunkChars);
  }

  let offset = 0;
  return splitTextToCharCap(content, maxChunkChars, "code-token").map((piece) => {
    const chunk: FileChunk = {
      id: chunkId(relativePath, offset), // byte offset → unique ID even for 1-line files
      filePath,
      relativePath,
      content: piece.text,
      startLine: piece.startLine,
      endLine: piece.endLine,
      language,
      type: "code",
    };
    offset += piece.text.length;
    return chunk;
  });
}

/**
 * The released character-based chunker, kept verbatim for collections stored as
 * format 0 or 1.
 *
 * Its boundary set (newline, space, tab, semicolon, comma) and its scan that
 * starts at the limit itself decide where every chunk begins, and the chunk id
 * is seeded from that byte offset. Reproducing the bytes is therefore not
 * enough: anything but this exact loop gives such a collection different ids
 * and different line ranges on the next incremental update.
 *
 * One output differs from the released loop: a boundary chosen by offset can
 * split a surrogate pair, and the emitted content replaces each lone half with
 * U+FFFD, as the Qdrant write does. Repair compares stored text with this
 * content, so both must agree. Offsets, ids and line ranges still come from the
 * raw slice; the replacement is one UTF-16 unit for one, so no length moves.
 */
function chunkByCharactersLegacy(
  filePath: string,
  relativePath: string,
  content: string,
  language: string,
  maxChunkChars: number,
): FileChunk[] {
  const chunks: FileChunk[] = [];
  let offset = 0;
  let currentLine = 1;

  while (offset < content.length) {
    let end = Math.min(offset + maxChunkChars, content.length);

    // Scan backwards from the hard limit to find a safe split boundary.
    // If none is found within the window, fall through and split at the limit.
    if (end < content.length) {
      for (let i = end; i > offset; i--) {
        const ch = content[i];
        if (ch === "\n" || ch === " " || ch === "\t" || ch === ";" || ch === ",") {
          end = i + 1;
          break;
        }
      }
    }

    const chunkContent = content.slice(offset, end);
    const startLine = currentLine;
    const newlineCount = (chunkContent.match(/\n/g) ?? []).length;
    const endLine = startLine + newlineCount;

    chunks.push({
      id: chunkId(relativePath, offset), // byte offset → unique ID even for 1-line files
      filePath,
      relativePath,
      content: toWellFormedText(chunkContent),
      startLine,
      endLine,
      language,
      type: "code",
    });

    // Advance line counter: if the chunk ended with a newline the next
    // chunk starts on a new line; otherwise we're still on the same line.
    currentLine = chunkContent.endsWith("\n") ? endLine + 1 : endLine;
    offset = end;
  }

  return chunks;
}

/**
 * Split file content into chunks using AST-aware boundaries when possible.
 * Falls back to line-based chunking for unsupported languages or on parse
 * failure. Minified/bundled content (detected via average line length) is
 * handled by character-based chunking to avoid context-window overflows.
 * A hard character cap is applied to every chunk regardless of strategy.
 */
export function chunkFileContent(
  filePath: string,
  relativePath: string,
  content: string,
  options: {
    maxChunkChars?: number;
    extensionLanguageMap?: Map<string, string>;
    indexFormatVersion?: number;
    lineFallback?: boolean;
  } = {},
): FileChunk[] {
  const maxChunkChars = options.maxChunkChars ?? MAX_CHUNK_CHARS;
  const extensionLanguageMap = options.extensionLanguageMap ?? EXTENSION_LANGUAGE_MAP;
  const indexFormatVersion = options.indexFormatVersion ?? CURRENT_INDEX_FORMAT_VERSION;
  const lines = content.split("\n");
  let ext = path.extname(filePath).toLowerCase();
  // Extensionless files (not SPECIAL_FILES) inherit their language/grammar from
  // content detection, gated by the same kill-switch as discovery so the two
  // stay consistent. The on-disk path is never rewritten — only the
  // language/grammar selection changes.
  if (ext === "" && indexExtensionlessEnabled() && !SPECIAL_FILES.has(path.basename(filePath))) {
    // Scores the same byte window as discovery's readFileHead, via the one
    // helper that owns that rule, so chunking and discovery cannot disagree
    // about the same bytes.
    const detected = detectExtensionFromSource(content);
    // If the content changed since discovery admitted this file (TOCTOU) and it
    // no longer detects as code, produce no chunks rather than indexing it as
    // plaintext — keeping chunking consistent with getIndexableFiles' contract.
    if (!detected) return [];
    ext = detected;
  }
  const language = getLanguageFromExtension(ext, extensionLanguageMap);

  // Detect minified/bundled content before any other branching: a high
  // average line length means line-based chunks would be huge single lines
  // that overflow the embedding model's context window.
  const avgLineLength = lines.length > 0 ? content.length / lines.length : 0;
  if (avgLineLength > MAX_AVG_LINE_LENGTH) {
    logger.debug("Minified/bundled content detected — using character-based chunking", {
      relativePath,
      avgLineLength: Math.round(avgLineLength),
    });
    return splitToCharCap(
      chunkByCharacters(filePath, relativePath, content, language, maxChunkChars, indexFormatVersion),
      maxChunkChars,
      indexFormatVersion,
    );
  }

  // Small files: single chunk regardless of language
  if (lines.length <= CHUNK_SIZE) {
    return splitToCharCap([{
      id: chunkId(relativePath, 1),
      filePath,
      relativePath,
      content,
      startLine: 1,
      endLine: lines.length,
      language,
      type: "code",
    }], maxChunkChars, indexFormatVersion);
  }

  // Try AST-aware chunking for supported languages and mixed Elixir templates.
  const astLang = getAstGrepLang(ext, extensionLanguageMap);
  const regions = options.lineFallback ? [] : isElixirTemplateExtension(ext)
    ? (analyzeElixirTemplate(content, ext)?.regions ?? [])
    : astLang ? findAstBoundaries(content, astLang) : [];

  if (regions.length > 0) {
    return splitToCharCap(
      chunkByAstRegions(filePath, relativePath, lines, language, regions),
      maxChunkChars,
      indexFormatVersion,
    );
  }

  // Fallback: line-based chunking
  return splitToCharCap(
    chunkByLines(filePath, relativePath, lines, language),
    maxChunkChars,
    indexFormatVersion,
  );
}

/**
 * Create chunks aligned to AST declaration boundaries.
 * Groups small declarations together; sub-chunks large ones.
 */
function chunkByAstRegions(
  filePath: string,
  relativePath: string,
  lines: string[],
  language: string,
  regions: AstRegion[],
): FileChunk[] {
  const chunks: FileChunk[] = [];

  // Preamble: everything before the first declaration (imports, constants, comments)
  if (regions[0].startLine > 0) {
    const preambleLines = lines.slice(0, regions[0].startLine);
    if (preambleLines.some((line) => line.length > 0)) {
      chunks.push({
        id: chunkId(relativePath, 1),
        filePath,
        relativePath,
        content: preambleLines.join("\n"),
        startLine: 1,
        endLine: regions[0].startLine,
        language,
        type: "code",
      });
    }
  }

  // Process each region, merging small ones, sub-chunking large ones
  let pendingStart = -1;
  let pendingEnd = -1;

  const flushPending = () => {
    if (pendingStart < 0) return;
    const regionLines = lines.slice(pendingStart, pendingEnd);
    const regionLength = regionLines.length;

    if (regionLength <= MAX_CHUNK_LINES) {
      chunks.push({
        id: chunkId(relativePath, pendingStart + 1),
        filePath,
        relativePath,
        content: regionLines.join("\n"),
        startLine: pendingStart + 1,
        endLine: pendingEnd,
        language,
        type: "code",
      });
    } else {
      // Sub-chunk large declarations with overlap
      for (let start = 0; start < regionLength; start += CHUNK_SIZE - CHUNK_OVERLAP) {
        const end = Math.min(start + CHUNK_SIZE, regionLength);
        chunks.push({
          id: chunkId(relativePath, pendingStart + start + 1),
          filePath,
          relativePath,
          content: regionLines.slice(start, end).join("\n"),
          startLine: pendingStart + start + 1,
          endLine: pendingStart + end,
          language,
          type: "code",
        });
        if (end >= regionLength) break;
      }
    }
    pendingStart = -1;
    pendingEnd = -1;
  };

  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    const regionLength = region.endLine - region.startLine;

    // Include gap lines between previous region end and this region start
    const gapStart = i === 0 ? regions[0].startLine : regions[i - 1].endLine;
    const effectiveStart = gapStart < region.startLine ? gapStart : region.startLine;

    if (pendingStart < 0) {
      // Start a new pending group
      pendingStart = effectiveStart;
      pendingEnd = region.endLine;
    } else {
      const combinedLength = region.endLine - pendingStart;
      if (combinedLength <= CHUNK_SIZE && regionLength < MIN_CHUNK_LINES) {
        // Merge small declaration into pending group
        pendingEnd = region.endLine;
      } else {
        // Flush previous group, start new one
        flushPending();
        pendingStart = effectiveStart;
        pendingEnd = region.endLine;
      }
    }
  }
  flushPending();

  // Epilogue: anything after the last declaration
  const lastEnd = regions[regions.length - 1].endLine;
  if (lastEnd < lines.length) {
    const epilogueLines = lines.slice(lastEnd);
    if (epilogueLines.some((line) => line.length > 0)) {
      chunks.push({
        id: chunkId(relativePath, lastEnd + 1),
        filePath,
        relativePath,
        content: epilogueLines.join("\n"),
        startLine: lastEnd + 1,
        endLine: lines.length,
        language,
        type: "code",
      });
    }
  }

  return chunks;
}

/**
 * Fallback line-based chunking with fixed overlap.
 */
function chunkByLines(
  filePath: string,
  relativePath: string,
  lines: string[],
  language: string,
): FileChunk[] {
  const chunks: FileChunk[] = [];

  for (let start = 0; start < lines.length; start += CHUNK_SIZE - CHUNK_OVERLAP) {
    const end = Math.min(start + CHUNK_SIZE, lines.length);
    const chunkContent = lines.slice(start, end).join("\n");

    chunks.push({
      id: chunkId(relativePath, start + 1),
      filePath,
      relativePath,
      content: chunkContent,
      startLine: start + 1,
      endLine: end,
      language,
      type: "code",
    });

    if (end >= lines.length) break;
  }

  return chunks;
}

class DeferredFileRemoval extends Error {}

function markPendingRemovals(hashes: Map<string, string>, current: ReadonlySet<string>): void {
  for (const [file, hash] of hashes) {
    if (!current.has(file) && hash !== STORED_ONLY_CHUNK_REPAIR) hashes.set(file, PENDING_CHUNK_REPAIR);
  }
}

async function removeAbsentFiles(
  collection: string, hashes: Map<string, string>, pending: Set<string>, current: ReadonlySet<string>,
  waitForCompletion: boolean, canDelete: () => boolean, verifyRemoval: (file: string) => Promise<void>,
  repairErrors: string[], deferred: Set<string>,
): Promise<string[]> {
  const removed: string[] = [];
  for (const file of hashes.keys()) {
    if (current.has(file)) continue;
    try {
      const verify = () => verifyRemoval(file);
      const deleted = pending.has(file)
        ? await pruneSupersededFileChunks(collection, file, new Set(), canDelete, verify)
        : await deleteFileChunks(collection, file, waitForCompletion, canDelete, verify);
      if (!deleted) break;
    } catch (error) {
      if (!(error instanceof DeferredFileRemoval)) throw error;
      // Keep original legacy ownership while unclaimed points still exist.
      // Once they are gone, even if the delete response was lost, a normal
      // pending key lets both generations recover the returned file.
      const unclaimed = hashes.get(file) === STORED_ONLY_CHUNK_REPAIR;
      const stillStored = unclaimed && await hasFileChunks(collection, file, canDelete);
      if (!canDelete()) break;
      if (!stillStored) {
        hashes.set(file, PENDING_CHUNK_REPAIR);
        pending.add(file);
      }
      deferred.add(file);
      repairErrors.push(error.message);
      continue;
    }
    hashes.delete(file);
    pending.delete(file);
    removed.push(file);
  }
  return removed;
}

function sameFileStat(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function finishRepairs(
  collection: string, batch: PreparedFile[],
  repairs: ReadonlySet<string>, canDelete: () => boolean, verifyRoot: () => Promise<void>, maxBytes: number,
): Promise<boolean> {
  for (const file of batch) {
    if (!repairs.has(file.relativePath)) continue;
    const currentIds = new Set(file.chunks.map(chunk => chunk.id));
    let checked: BigIntStats | undefined;
    const verifySource = async () => {
      await verifyRoot();
      if (checked && sameFileStat(checked, statSync(file.absolutePath, { bigint: true }))) return;
      const changed = () => new Error(`${file.relativePath} changed during repair; run an update to retry`);
      const handle = await fsp.open(file.absolutePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      try {
        checked = await handle.stat({ bigint: true });
        if (!checked.isFile() || checked.size > maxBytes) throw changed();
        const bytes = Buffer.alloc(Number(checked.size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) throw changed();
          offset += bytesRead;
        }
        if (hashContent(bytes.toString("utf8")) !== file.contentHash) throw changed();
      } finally {
        await handle.close();
      }
      await verifyRoot();
      if (!sameFileStat(checked, statSync(file.absolutePath, { bigint: true }))) throw changed();
    };
    const retained = file.pruneOnly ? {
      contentHash: file.contentHash,
      textById: new Map(file.chunks.map(chunk => [chunk.id, chunk.content])),
    } : undefined;
    if (!await pruneSupersededFileChunks(collection, file.relativePath, currentIds, canDelete, verifySource, retained)) return false;
  }
  return true;
}

async function pruneAlreadyIndexedFiles<T extends PreparedFile>(
  collection: string, files: T[], audit: ChunkAudit,
  canDelete: () => boolean, verifyRoot: () => Promise<void>, maxBytes: number, repairErrors: string[],
): Promise<T[]> {
  const ready: T[] = [];
  for (const file of files) {
    if (file.pruneOnly) {
      try {
        if (!await finishRepairs(collection, [file], audit.pending, canDelete, verifyRoot, maxBytes)) break;
        audit.pending.delete(file.relativePath);
      } catch (error) {
        if (!(error instanceof MissingRetainedChunks)) throw error;
        const legacyLayout = file.legacyLayout;
        if (legacyLayout && !error.afterPrune && await matchesFileChunkLayout(collection, file.relativePath,
          { contentHash: file.contentHash, textById: legacyLayout }, canDelete)) {
          // The stored points exactly match the supported line-based fallback.
          audit.pending.delete(file.relativePath);
          audit.layouts.delete(file.relativePath);
          audit.previousLayouts.delete(file.relativePath);
        } else {
          repairErrors.push(error.message);
        }
        continue;
      }
    }
    ready.push(file);
  }
  return ready;
}

/** Get all indexable files in a project directory */
export async function getIndexableFiles(
  projectPath: string,
  extraExts?: Set<string>,
  extensionLanguageMap: Map<string, string> = EXTENSION_LANGUAGE_MAP,
): Promise<string[]> {
  const root = await captureIndexRoot(projectPath);
  return (await discoverIndexableFiles(projectPath, extraExts, extensionLanguageMap, [], root)).files;
}

async function captureIndexRoot(projectPath: string, projectId?: string, target?: GitRefreshTarget) {
  const rootBefore = await fsp.stat(projectPath, { bigint: true });
  let checkout = target;
  // A named branch selected this collection. Different refs may sanitize to the same ID.
  if (!checkout && projectId !== undefined && process.env.SOCRATICODE_BRANCH_AWARE === "true" && projectIdFromPath(projectPath, null) !== projectId) {
    checkout = gitRefreshTarget(projectPath, await readGitState(projectPath), false);
    if (checkout.projectId !== projectId) throw new Error(`Cannot reconcile files: index identity changed at ${projectPath}`);
  }
  function verifyIdentity() {
    if (!checkout && projectId !== undefined && projectIdFromPath(projectPath) !== projectId) {
      throw new Error(`Cannot reconcile files: index identity changed at ${projectPath}`);
    }
  }
  function verifyRootStat(current: typeof rootBefore) {
    if (!current.isDirectory()) throw new Error(`Cannot enumerate files: ${projectPath} is not a directory`);
    if (rootBefore.dev !== current.dev || rootBefore.ino !== current.ino) {
      throw new Error(`Cannot reconcile files: ${projectPath} changed during discovery or indexing`);
    }
  }
  async function verifyRoot() {
    await fsp.access(projectPath, fsConstants.R_OK | fsConstants.X_OK);
    verifyRootStat(await fsp.stat(projectPath, { bigint: true }));
    await checkout?.assertCurrent();
    verifyIdentity();
  }
  verifyIdentity();
  return {
    verifyRoot,
    verifyAfterMissingFile() {
      verifyRootStat(statSync(projectPath, { bigint: true }));
      verifyIdentity();
    },
  };
}

type IndexRoot = Awaited<ReturnType<typeof captureIndexRoot>>;

async function discoverIndexableFiles(
  projectPath: string, extraExts: Set<string> | undefined, extensionLanguageMap: Map<string, string>,
  indexedPaths: Iterable<string>, root: IndexRoot,
) {
  const { verifyRoot } = root;
  await verifyRoot();
  const ig = createIgnoreFilter(projectPath);
  const includeDot = (process.env.INCLUDE_DOT_FILES ?? "false").toLowerCase() === "true";
  function withinDiscoveryScope(file: string) {
    const parts = file.split(path.sep).join("/").split("/");
    // Stored keys need the same canonical, project-relative form emitted by glob.
    if (path.parse(file).root || parts.some(part => !part || part === "." || part === "..")) return false;
    return (includeDot || !parts.some(part => part.startsWith("."))) && !shouldIgnore(ig, file);
  }
  // Glob treats an unreadable directory as empty. Remember actual read failures
  // so an omitted stored path cannot be retired on the strength of that walk.
  const failures = new Map<string, Error>();
  function rememberFailure(relativePath: string, err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (relativePath === "" || (code !== "ENOENT" && code !== "ENOTDIR")) {
      failures.set(relativePath, err instanceof Error ? err : new Error(String(err)));
    }
  }
  async function observe<T>(file: string, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      rememberFailure(path.relative(projectPath, file), err);
      throw err;
    }
  }
  const readDirectory = (dir: string, options: { withFileTypes: true }) =>
    observe(dir, () => fsp.readdir(dir, options));
  const allFiles = await glob("**/*", {
    cwd: projectPath,
    nodir: true,
    dot: includeDot,
    absolute: false,
    fs: {
      readdir: callbackify(readDirectory),
      promises: { readdir: readDirectory, lstat: file => observe(file, () => fsp.lstat(file)) },
    },
  });

  const kept: string[] = [];
  const extensionlessCandidates: string[] = [];
  const detectionEnabled = indexExtensionlessEnabled();

  for (const relativePath of allFiles) {
    if (shouldIgnore(ig, relativePath)) continue;
    const fileName = path.basename(relativePath);
    if (isIndexableFile(fileName, extraExts, extensionLanguageMap)) {
      kept.push(relativePath);
      continue;
    }
    // Extensionless survivors (detection never runs on a file with an
    // extension, and SPECIAL_FILES were already admitted above).
    if (detectionEnabled && path.extname(fileName) === "") {
      extensionlessCandidates.push(relativePath);
    }
  }

  // Batched head-read + content detection for extensionless candidates.
  for (let i = 0; i < extensionlessCandidates.length; i += FILE_SCAN_BATCH) {
    const batch = extensionlessCandidates.slice(i, i + FILE_SCAN_BATCH);
    const detected = await Promise.all(
      batch.map(async (relativePath) => {
        try {
          const ext = await resolveExtensionlessExtensionStrict(path.join(projectPath, relativePath));
          return ext ? relativePath : null;
        } catch (err) {
          rememberFailure(path.normalize(relativePath), err);
          return null;
        }
      }),
    );
    for (const r of detected) if (r) kept.push(r);
  }

  // Glob can return an empty or partial walk if the checkout disappears.
  // Verify the source after discovery, before its absence can authorize removals.
  await verifyRoot();
  const rootError = failures.get("");
  if (rootError) throw rootError;
  const unavailable = new Set<string>();
  const errors = new Set<string>();
  if (failures.size > 0) {
    const found = new Set(kept);
    for (const rel of indexedPaths) {
      const file = path.normalize(rel);
      if (found.has(rel) || !withinDiscoveryScope(rel)) continue;
      const name = path.basename(file);
      if (!isIndexableFile(name, extraExts, extensionLanguageMap) && !(detectionEnabled && path.extname(name) === "")) continue;
      for (let entry = file; entry !== path.dirname(entry); entry = path.dirname(entry)) {
        const error = failures.get(entry);
        if (error) {
          unavailable.add(rel);
          errors.add(`${entry}: ${error.message}`);
          break;
        }
      }
    }
  }
  // Keep inaccessible indexed paths in the census. Neither read nor delete
  // them until a subsequent scan can establish their eligibility.
  for (const file of unavailable) kept.push(file);
  async function verifyRemoval(file: string, maxBytes: number) {
    const absolute = path.join(projectPath, file);
    const name = path.basename(file);
    const indexedByName = isIndexableFile(name, extraExts, extensionLanguageMap);
    await verifyRoot();
    if (!withinDiscoveryScope(file) || (!indexedByName && (!detectionEnabled || path.extname(name) !== ""))) return;

    function deferReadError(error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new DeferredFileRemoval(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Make the last filesystem observation without yielding after the root and
    // Git check. Glob does not descend into symlinks; extensionless detection
    // also excludes leaf symlinks, while ordinary source files follow them.
    function eligibleStat(recheckMissing = true): BigIntStats | undefined {
      try {
        let parent = projectPath;
        for (const part of path.normalize(file).split(path.sep).slice(0, -1)) {
          parent = path.join(parent, part);
          if (lstatSync(parent).isSymbolicLink()) return undefined;
        }
        const stat = indexedByName ? statSync(absolute, { bigint: true }) : lstatSync(absolute, { bigint: true });
        return stat.isFile() && stat.size <= maxBytes ? stat : undefined;
      } catch (error) {
        deferReadError(error);
        if (!recheckMissing) return undefined;
        root.verifyAfterMissingFile();
        return eligibleStat(false);
      }
    }
    if (!eligibleStat()) return;
    if (!indexedByName) {
      let detected: string | null | undefined;
      let observed: BigIntStats | undefined;
      try {
        const handle = await fsp.open(absolute, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
        try {
          observed = await handle.stat({ bigint: true });
          if (observed.isFile() && observed.size <= maxBytes) detected = detectExtensionFromSource(await readOpenFileHead(handle));
        } finally {
          await handle.close();
        }
      } catch (error) {
        deferReadError(error);
      }
      await verifyRoot();
      const after = eligibleStat();
      if (!after) return;
      if (!observed || !sameFileStat(observed, after) || detected === undefined) {
        throw new DeferredFileRemoval(`${file} changed during its eligibility check; a fresh scan is required`);
      }
      if (detected === null) return;
    }
    throw new DeferredFileRemoval(`${file} is indexable again after discovery; a fresh scan is required`);
  }
  return { files: kept, unavailable, errors, verifyRoot, verifyRemoval };
}

/** Why an index must not start, or null; an uninspectable barrier is a reason too. */
async function reclamationRefusal(resolvedPath: string, projectId: string): Promise<string | null> {
  try {
    await assertNoReclamationBarrier(projectId);
    return null;
  } catch (err) {
    const msg = `Refusing to index: ${err instanceof Error ? err.message : String(err)}`;
    logger.info(msg, { projectPath: resolvedPath });
    return msg;
  }
}

/** Full index of a project directory */
export async function indexProject(
  projectPath: string,
  onProgress?: (message: string) => void,
  extraExtensions?: Set<string>,
  target?: GitRefreshTarget,
  reportSkipped = false,
): Promise<{ filesIndexed: number; chunksCreated: number; cancelled: boolean; skipped?: string }> {
  // Register dynamic AST grammars for AST-aware chunking
  ensureDynamicLanguages();

  const resolvedPath = path.resolve(projectPath);
  const projectId = target?.projectId ?? projectIdFromPath(resolvedPath);

  const reclaimed = await reclamationRefusal(resolvedPath, projectId);
  if (reclaimed) {
    onProgress?.(reclaimed);
    return { filesIndexed: 0, chunksCreated: 0, cancelled: false, ...(target || reportSkipped ? { skipped: reclaimed } : {}) };
  }

  // Cross-process lock, taken non-reentrantly: a lock this process already
  // holds belongs to another run or to reclamation, never to this call.
  const { ownsLock, onCompromised } = indexLockOwnership(resolvedPath);
  const lockAcquired = await acquireProjectLock(
    resolvedPath,
    "index",
    onCompromised,
    { reentrant: false, projectId },
  );
  if (!lockAcquired) {
    const msg = "Another process is already indexing this project, skipping";
    logger.info(msg, { projectPath: resolvedPath });
    onProgress?.(msg);
    return { filesIndexed: 0, chunksCreated: 0, cancelled: false, ...(target || reportSkipped ? { skipped: msg } : {}) };
  }
  const signal = beginIndexCancellation(resolvedPath);
  try {
    // Another process can checkpoint this project between lock acquisitions.
    invalidateProjectHashesForIdentity(projectId);
    return await indexProjectLocked(resolvedPath, projectId, ownsLock, signal, onProgress, extraExtensions, target);
  } finally {
    if (ownsLock()) await releaseProjectLock(resolvedPath, "index", projectId);
  }
}

/** The full index, under an index lock the caller holds and releases. */
async function indexProjectLocked(
  projectPath: string,
  projectId: string,
  ownsLock: () => boolean,
  signal: AbortSignal,
  onProgress?: (message: string) => void,
  extraExtensions?: Set<string>,
  target?: GitRefreshTarget,
  capturedRoot?: IndexRoot,
): Promise<{ filesIndexed: number; chunksCreated: number; cancelled: boolean }> {
  const resolvedPath = path.resolve(projectPath);
  const progress: IndexingProgress = {
    type: "full-index",
    startedAt: Date.now(),
    filesTotal: 0,
    filesProcessed: 0,
    phase: "setting up",
  };
  indexingInProgress.set(resolvedPath, progress);

  try {
  await target?.assertCurrent();
  const root = capturedRoot ?? await captureIndexRoot(resolvedPath, projectId, target);
  const collection = collectionName(projectId);
  const hashes = await getProjectHashes(projectId, collection, resolvedPath);

  // Smart re-index: check if collection already has data.
  // getCollectionInfo now throws on transient errors (instead of returning null),
  // so a Qdrant blip will abort the operation rather than trigger a false clean-start.
  let existingInfo: CollectionInfo | null;
  try {
    existingInfo = await getCollectionInfo(collection);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("Cannot determine collection state — aborting indexing to protect existing data", {
      collection,
      error: msg,
    });
    throw new Error(`Failed to check collection state for ${collection}: ${msg}. Aborting to avoid accidental data loss.`);
  }
  const hasExistingData = existingInfo !== null && existingInfo.pointsCount > 0;

  const audit = await reconcileHashesWithStoredPoints(collection, hashes, hasExistingData, existingInfo !== null);
  const pathsToRepair = audit.pending;
  if (cancelledBeforeIndexWrites(resolvedPath, progress, ownsLock, signal, onProgress)) {
    return { filesIndexed: 0, chunksCreated: 0, cancelled: true };
  }

  const storedProfile = existingInfo === null
    ? null
    : await loadProjectEffectiveProfile(collection);
  const effectiveProfile = resolveEffectiveIndexProfile(
    "code",
    storedProfile,
    hasExistingData,
    existingInfo?.denseVectorSize,
  );
  const effectiveExtensionMap = profileExtensionLanguageMap(effectiveProfile);
  const effectiveMaxFileBytes = effectiveProfile.maxFileBytes;
  if (effectiveMaxFileBytes === undefined) {
    throw new Error(`Code index profile for ${collection} has no maxFileBytes value.`);
  }
  const effectiveDocumentText = documentTextProfile(effectiveProfile);
  await ensureEffectiveEmbeddingReady(effectiveProfile, onProgress);

  // ensureCollection is idempotent — creates if absent, no-op if exists.
  // IMPORTANT: We NEVER delete a collection here. Only removeProjectIndex
  // (called by the codebase_remove tool) is allowed to delete collections.
  await withEffectiveEmbedding(effectiveProfile, () => ensureCollection(collection));

  if (hasExistingData) {
    const verified = hashes.size - pathsToRepair.size;
    if (verified > 0) {
      onProgress?.(`Existing index found (${existingInfo?.pointsCount} chunks, ${verified} file hashes), resuming...`);
    } else {
      onProgress?.(`Existing index found (${existingInfo?.pointsCount} chunks, no verified file hashes). Reconciling files in the existing collection...`);
    }
  } else {
    // The empty collection can be reused for the fresh index.
    if (existingInfo === null) {
      onProgress?.(`Setting up collection ${collection} (new)...`);
      logger.info("Collection did not exist, created fresh", { collection });
    } else {
      onProgress?.(`Setting up collection ${collection} (empty, reusing)...`);
      logger.info("Collection exists but is empty, reusing", { collection, pointsCount: existingInfo.pointsCount });
    }
  }

  // ── Phase 1: Scan and chunk files ──
  progress.phase = "scanning files";
  const { files, unavailable, errors: discoveryErrors, verifyRoot, verifyRemoval } = await discoverIndexableFiles(
    resolvedPath, extraExtensions, effectiveExtensionMap, hashes.keys(), root,
  );
  if (cancelledBeforeIndexWrites(resolvedPath, progress, ownsLock, signal, onProgress)) {
    return { filesIndexed: 0, chunksCreated: 0, cancelled: true };
  }

  if (files.some((file) => isElixirTemplateExtension(path.extname(file)))) {
    await ensureElixirTemplateParsers();
  }
  progress.filesTotal = files.length;
  onProgress?.(`Found ${files.length} indexable files`);

  const scannedFiles: PreparedFile[] = [];
  const oversizedFiles = new Set<string>();
  const repairErrors = [...discoveryErrors];
  let skippedCount = 0;

  for (let i = 0; i < files.length; i += FILE_SCAN_BATCH) {
    const batch = files.slice(i, i + FILE_SCAN_BATCH);
    const results = await Promise.all(
      batch.map(async (relativePath): Promise<PreparedFile | null> => {
        if (unavailable.has(relativePath)) return null;
        const absolutePath = path.join(resolvedPath, relativePath);
        try {
          const stat = await fsp.stat(absolutePath);
          if (stat.size > effectiveMaxFileBytes) {
            onProgress?.(`Skipping large file (${(stat.size / 1024 / 1024).toFixed(1)}MB): ${relativePath}`);
            oversizedFiles.add(relativePath);
            return null;
          }
          const content = await fsp.readFile(absolutePath, "utf-8");
          const contentHash = hashContent(content);

          return chunksNeedingIndex(absolutePath, relativePath, content, contentHash, hashes, audit, effectiveProfile, effectiveExtensionMap);
        } catch (err) {
          if (pathsToRepair.has(relativePath) || (hashes.has(relativePath) && !verifiedChunkLayout(audit, relativePath, hashes.get(relativePath)))) {
            repairErrors.push(`${relativePath}: ${err instanceof Error ? err.message : String(err)}`);
          }
          return null;
        }
      }),
    );

    for (const r of results) {
      if (r) scannedFiles.push(r);
      else skippedCount++;
    }
    progress.filesProcessed = Math.min(i + batch.length, files.length);
  }

  const canDelete = () => ownsLock() && !signal.aborted;
  const chunkedFiles = await pruneAlreadyIndexedFiles(collection, scannedFiles, audit, canDelete, verifyRoot, effectiveMaxFileBytes, repairErrors);
  skippedCount += scannedFiles.length - chunkedFiles.length;
  if (cancelledBeforeIndexWrites(resolvedPath, progress, ownsLock, signal, onProgress)) {
    return { filesIndexed: 0, chunksCreated: 0, cancelled: true };
  }
  const currentFileSet = new Set(files.filter(relativePath => !oversizedFiles.has(relativePath)));
  const checkRemovals = hasExistingData || pathsToRepair.size > 0;
  if (checkRemovals) markPendingRemovals(hashes, currentFileSet);
  // Persist the profile before the first vector write.
  await verifyRoot();
  await saveProjectMetadata(collection, resolvedPath, 0, hashes.size - pathsToRepair.size,
    hashes, "in-progress", effectiveProfile, ownsLock, audit.layouts, audit.previousLayouts);
  await target?.assertCurrent();
  if (checkRemovals) {
    onProgress?.(`${chunkedFiles.length} files changed, ${skippedCount} unchanged/skipped`);

    // Delete old chunks for changed files
    progress.phase = "cleaning stale chunks";
    for (const file of chunkedFiles) {
      if (!file.pruneOnly && hashes.has(file.relativePath) && !pathsToRepair.has(file.relativePath)) {
        const deleted = await deleteFileChunks(collection, file.relativePath, Boolean(target), canDelete, verifyRoot);
        if (!deleted) break;
      }
    }

    // Handle deleted files
    await removeAbsentFiles(collection, hashes, pathsToRepair, currentFileSet, Boolean(target), canDelete,
      file => verifyRemoval(file, effectiveMaxFileBytes), repairErrors, unavailable);
  }

  // ── Phase 2 & 3: Process files in batches (embed → upsert → checkpoint) ──
  const totalBatches = Math.ceil(chunkedFiles.length / INDEX_BATCH_SIZE) || 1;
  progress.batchesTotal = totalBatches;
  progress.batchesProcessed = 0;

  // Count total chunks across all batches for progress reporting
  let totalChunks = 0;
  for (const file of chunkedFiles) totalChunks += file.chunks.length;
  progress.chunksTotal = totalChunks;
  progress.chunksProcessed = 0;

  let globalChunksProcessed = 0;
  let totalChunksCreated = 0;

  for (let batchIdx = 0; batchIdx < chunkedFiles.length; batchIdx += INDEX_BATCH_SIZE) {
    await target?.assertCurrent();
    // ── Cancellation check: stop gracefully between batches ──
    if (!ownsLock() || signal.aborted) {
      const chunksIndexed = totalChunksCreated;
      onProgress?.(`Indexing cancelled after ${progress.batchesProcessed ?? 0}/${totalBatches} batches (${chunksIndexed} chunks saved). Progress is preserved — re-run codebase_index to resume.`);
      logger.info("Indexing cancelled by user", { projectPath: resolvedPath, batchesCompleted: progress.batchesProcessed ?? 0, totalBatches, chunksIndexed });
      recordCompletion(resolvedPath, progress, {
        type: "full-index",
        completedAt: Date.now(),
        durationMs: Date.now() - progress.startedAt,
        filesProcessed: progress.filesProcessed,
        chunksCreated: chunksIndexed,
        error: "Cancelled by user",
      });
      return { filesIndexed: progress.filesProcessed, chunksCreated: chunksIndexed, cancelled: true };
    }

    const fileBatch = chunkedFiles.slice(batchIdx, batchIdx + INDEX_BATCH_SIZE);
    const batchNum = Math.floor(batchIdx / INDEX_BATCH_SIZE) + 1;

    // Collect chunks for this file batch
    const batchChunkData: Array<{ chunk: FileChunk; contentHash: string; absolutePath: string }> = [];
    for (const file of fileBatch) {
      if (file.pruneOnly) continue;
      for (const chunk of file.chunks) {
        batchChunkData.push({ chunk, contentHash: file.contentHash, absolutePath: file.absolutePath });
      }
    }

    if (batchChunkData.length === 0) {
      if (!await finishRepairs(collection, fileBatch, pathsToRepair, canDelete, verifyRoot, effectiveMaxFileBytes) || !ownsLock()) break;
      for (const file of fileBatch) {
        hashes.set(file.relativePath, file.contentHash);
        pathsToRepair.delete(file.relativePath);
      }
      progress.phase = `checkpointing (batch ${batchNum}/${totalBatches})`;
      await saveProjectMetadata(
        collection,
        resolvedPath,
        files.length,
        hashes.size - pathsToRepair.size,
        hashes,
        "in-progress",
        effectiveProfile,
        ownsLock,
        audit.layouts,
        audit.previousLayouts,
      );
      progress.batchesProcessed = batchNum;
      onProgress?.(`Batch ${batchNum}/${totalBatches} checkpointed (${totalChunksCreated} chunks so far)`);
      continue;
    }

    // Generate embeddings for this batch
    progress.phase = `generating embeddings (batch ${batchNum}/${totalBatches})`;
    onProgress?.(`Batch ${batchNum}/${totalBatches}: generating embeddings for ${batchChunkData.length} chunks (${fileBatch.length} files)...`);

    const batchTexts = batchChunkData.map((c) =>
      prepareDocumentText(c.chunk.content, c.chunk.relativePath, effectiveDocumentText),
    );
    const batchEmbeddings = await withEffectiveEmbedding(effectiveProfile, () =>
      generateEmbeddings(batchTexts, (processed) => {
        progress.chunksProcessed = globalChunksProcessed + processed;
      }),
    );
    globalChunksProcessed += batchChunkData.length;

    // Upsert this batch to Qdrant
    progress.phase = `storing index (batch ${batchNum}/${totalBatches})`;
    const batchPoints = batchChunkData.map((c, i) => ({
      id: c.chunk.id,
      vector: batchEmbeddings[i],
      bm25Text: batchTexts[i],
      payload: {
        filePath: c.chunk.filePath,
        relativePath: c.chunk.relativePath,
        content: c.chunk.content,
        startLine: c.chunk.startLine,
        endLine: c.chunk.endLine,
        language: c.chunk.language,
        type: c.chunk.type,
        contentHash: c.contentHash,
      },
    }));

    // Throws if any point failed after the per-point fallback, so hashes below
    // are only advanced for a batch that landed in full.
    await target?.assertCurrent();
    const verifyRepairSource = fileBatch.some(file => pathsToRepair.has(file.relativePath)) ? verifyRoot : undefined;
    await upsertPreEmbeddedChunks(collection, batchPoints, ownsLock, verifyRepairSource).catch((err) => {
      // Enrich the error with batch context for debugging
      const fileList = fileBatch.map((f) => f.relativePath).join(", ");
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Qdrant upsert failed for batch ${batchNum}/${totalBatches} ` +
        `(${batchPoints.length} points, collection=${collection}): ${msg}. ` +
        `Files in batch: ${fileList}`
      );
    });

    if (!await finishRepairs(collection, fileBatch, pathsToRepair, canDelete, verifyRoot, effectiveMaxFileBytes) || !ownsLock()) break;

    // Update hashes for this batch's files
    for (const file of fileBatch) {
      hashes.set(file.relativePath, file.contentHash);
      pathsToRepair.delete(file.relativePath);
    }
    totalChunksCreated += batchChunkData.length;

    // Checkpoint: persist hashes after each batch so progress survives crashes
    progress.phase = `checkpointing (batch ${batchNum}/${totalBatches})`;
    await saveProjectMetadata(
      collection,
      resolvedPath,
      files.length,
      hashes.size - pathsToRepair.size,
      hashes,
      "in-progress",
      effectiveProfile,
      ownsLock,
      audit.layouts,
      audit.previousLayouts,
    );
    progress.batchesProcessed = batchNum;
    onProgress?.(`Batch ${batchNum}/${totalBatches} checkpointed (${totalChunksCreated} chunks so far)`);
  }

  // A pending path still owns stored points, but has no verified current hash.
  const filesTotal = files.length;
  const filesIndexed = hashes.size - pathsToRepair.size;
  const chunksCreated = totalChunksCreated;

  // The batch loop's check cannot see a cancellation that arrives during the
  // final batch, and a run with no batches never reaches it at all. Either way
  // the flag would be set and never read, and this transition would then tell
  // the next run the collection is healthy — suppressing the reconciliation
  // that repairs it. The checkpoints above already persisted `in-progress`, so
  // returning here leaves the collection recoverable.
  if (!ownsLock() || signal.aborted) {
    onProgress?.(`Indexing cancelled before completion (${chunksCreated} chunks saved). Progress is preserved — re-run codebase_index to resume.`);
    logger.info("Indexing cancelled before the completed transition", { projectPath: resolvedPath, chunksIndexed: chunksCreated });
    recordCompletion(resolvedPath, progress, {
      type: "full-index",
      completedAt: Date.now(),
      durationMs: Date.now() - progress.startedAt,
      filesProcessed: progress.filesProcessed,
      chunksCreated,
      error: "Cancelled by user",
    });
    return { filesIndexed: progress.filesProcessed, chunksCreated, cancelled: true };
  }

  // Final metadata save
  progress.phase = "saving metadata";
  await verifyRoot();
  const canContinue = await persistIndexResult(
    collection,
    resolvedPath,
    filesTotal,
    filesIndexed,
    hashes,
    effectiveProfile,
    ownsLock,
    signal,
    pathsToRepair.size > 0 || repairErrors.length > 0,
    audit.layouts,
    audit.previousLayouts,
  );
  if (!canContinue) {
    onProgress?.(`Indexing cancelled while completing (${chunksCreated} chunks saved). Progress is preserved — re-run codebase_index to resume.`);
    recordCompletion(resolvedPath, progress, {
      type: "full-index",
      completedAt: Date.now(),
      durationMs: Date.now() - progress.startedAt,
      filesProcessed: progress.filesProcessed,
      chunksCreated,
      error: "Cancelled by user",
    });
    return { filesIndexed: progress.filesProcessed, chunksCreated, cancelled: true };
  }

  // Post-terminal phases are long, asynchronous, and write to collections the
  // reconciliation does not cover — the code graph, the symbol graph and the
  // context artifacts. A lock lost during any of them leaves this process
  // writing to a project it no longer owns, and previously the run carried on
  // through every remaining phase and then reported success. Check between
  // phases and stop instead.
  const stopIfCancelled = (): {
    filesIndexed: number;
    chunksCreated: number;
    cancelled: boolean;
  } | null => {
    if (ownsLock() && !signal.aborted) return null;
    onProgress?.(`Indexing cancelled during ${progress.phase} (${chunksCreated} chunks saved). The index itself is written; re-run codebase_index to finish the remaining work.`);
    logger.info("Indexing cancelled during post-index work", {
      projectPath: resolvedPath,
      phase: progress.phase,
    });
    recordCompletion(resolvedPath, progress, {
      type: "full-index",
      completedAt: Date.now(),
      durationMs: Date.now() - progress.startedAt,
      filesProcessed: filesIndexed,
      chunksCreated,
      error: "Cancelled by user",
    });
    return { filesIndexed, chunksCreated, cancelled: true };
  };

  let postIndexCancelled = stopIfCancelled();
  if (postIndexCancelled) return postIndexCancelled;

  // Auto-build code graph
  progress.phase = "building code graph";
  onProgress?.("Building code dependency graph...");
  try {
    // The same extra extensions the index was built with: a graph built under
    // the defaults would drop every leaf node they admit, and the record would
    // then disagree with the next decision about which set was in force.
    postIndexCancelled = stopIfCancelled();
    if (postIndexCancelled) return postIndexCancelled;
    const graph = await rebuildGraph(resolvedPath, { extraExtensions, projectId, target });
    onProgress?.(`Code graph built: ${graph.nodes.length} files, ${graph.edges.length} edges`);
  } catch (graphErr) {
    if (target) throw graphErr;
    const graphMsg = graphErr instanceof Error ? graphErr.message : String(graphErr);
    logger.warn("Code graph build failed (non-fatal)", { projectPath: resolvedPath, error: graphMsg });
    onProgress?.(`Code graph build failed (non-fatal): ${graphMsg}`);
  }

  postIndexCancelled = stopIfCancelled();
  if (postIndexCancelled) return postIndexCancelled;

  // Auto-index context artifacts if .socraticodecontextartifacts.json exists
  try {
    const artifactConfig = await loadConfig(resolvedPath);
    // Ownership can be lost while loadConfig is pending, and this run would
    // then start a fresh write to the context collection for a project it no
    // longer owns. The gate before this phase cannot see that, so check again
    // once the await has resolved and before anything is written.
    postIndexCancelled = stopIfCancelled();
    if (postIndexCancelled) return postIndexCancelled;

    if (artifactConfig?.artifacts?.length) {
      progress.phase = "indexing context artifacts";
      onProgress?.(`Indexing ${artifactConfig.artifacts.length} context artifact${artifactConfig.artifacts.length === 1 ? "" : "s"}...`);
      await target?.assertCurrent();
      postIndexCancelled = stopIfCancelled();
      if (postIndexCancelled) return postIndexCancelled;
      const result = await ensureArtifactsIndexed(resolvedPath, projectId);
      if (target && result.errors.length > 0) throw new Error(result.errors.map((item) => `${item.name}: ${item.error}`).join("; "));
      if (result.reindexed.length > 0) {
        onProgress?.(`Context artifacts: ${result.reindexed.length} indexed/re-indexed, ${result.upToDate.length} up-to-date`);
      } else {
        onProgress?.(`Context artifacts: ${result.upToDate.length} artifact${result.upToDate.length === 1 ? "" : "s"} up-to-date`);
      }
    }
  } catch (artifactErr) {
    if (target) throw artifactErr;
    const artifactMsg = artifactErr instanceof Error ? artifactErr.message : String(artifactErr);
    logger.warn("Context artifact indexing failed (non-fatal)", { projectPath: resolvedPath, error: artifactMsg });
    onProgress?.(`Context artifact indexing failed (non-fatal): ${artifactMsg}`);
  }

  await target?.assertCurrent();
  postIndexCancelled = stopIfCancelled();
  if (postIndexCancelled) return postIndexCancelled;
  if (repairErrors.length > 0) throw new Error(`Unable to repair indexed chunks:\n${repairErrors.join("\n")}`);
  onProgress?.(`Indexing complete: ${filesIndexed} files, ${chunksCreated} chunks`);
  recordCompletion(resolvedPath, progress, {
    type: "full-index",
    completedAt: Date.now(),
    durationMs: Date.now() - progress.startedAt,
    filesProcessed: filesIndexed,
    chunksCreated,
  });
  return { filesIndexed, chunksCreated, cancelled: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    progress.error = message;
    recordCompletion(resolvedPath, progress, {
      type: "full-index",
      completedAt: Date.now(),
      durationMs: Date.now() - progress.startedAt,
      filesProcessed: progress.filesProcessed,
      chunksCreated: 0,
      error: message,
    });
    throw err;
  } finally {
    if (indexingInProgress.get(resolvedPath) === progress) {
      indexingInProgress.delete(resolvedPath);
      cancellationControllers.delete(resolvedPath);
    }
  }
}

/** Incremental update: only re-index changed/new files, remove deleted ones */
export async function updateProjectIndex(
  projectPath: string,
  onProgress?: (message: string) => void,
  extraExtensions?: Set<string>,
  target?: GitRefreshTarget,
  // Tool responses need the reason. Preserve the zero-count result for existing callers.
  reportSkipped = false,
): Promise<{ added: number; updated: number; removed: number; chunksCreated: number; cancelled: boolean; skipped?: string }> {
  ensureDynamicLanguages();

  const resolvedPath = path.resolve(projectPath);
  const projectId = target?.projectId ?? projectIdFromPath(resolvedPath);

  const reclaimed = await reclamationRefusal(resolvedPath, projectId);
  if (reclaimed) {
    onProgress?.(reclaimed);
    return { added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: false, ...(target || reportSkipped ? { skipped: reclaimed } : {}) };
  }

  // Cross-process lock, taken non-reentrantly; the full-index fallback below
  // runs under this same lock through the private locked path.
  const { ownsLock, onCompromised } = indexLockOwnership(resolvedPath);
  const lockAcquired = await acquireProjectLock(
    resolvedPath,
    "index",
    onCompromised,
    { reentrant: false, projectId },
  );
  if (!lockAcquired) {
    const msg = "Another process is already indexing this project, skipping";
    logger.info(msg, { projectPath: resolvedPath });
    onProgress?.(msg);
    return { added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: false, ...(target || reportSkipped ? { skipped: msg } : {}) };
  }

  const signal = beginIndexCancellation(resolvedPath);
  const progress: IndexingProgress = {
    type: "incremental-update",
    startedAt: Date.now(),
    filesTotal: 0,
    filesProcessed: 0,
    phase: "checking for changes",
  };
  indexingInProgress.set(resolvedPath, progress);

  try {
  await target?.assertCurrent();
  const root = await captureIndexRoot(resolvedPath, projectId, target);
  invalidateProjectHashesForIdentity(projectId);
  const collection = collectionName(projectId);
  const hashes = await getProjectHashes(projectId, collection, resolvedPath);

  // Ensure collection exists — getCollectionInfo now throws on transient errors,
  // so a network blip will abort rather than cascade into a destructive fallback.
  let info: CollectionInfo | null;
  try {
    info = await getCollectionInfo(collection);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("Cannot determine collection state during update — aborting to protect existing data", {
      collection,
      error: msg,
    });
    throw new Error(`Failed to check collection state for ${collection}: ${msg}. Aborting to avoid accidental data loss.`);
  }

  if (!info || info.pointsCount === 0) {
    if (!info && target && !target.allowCreate) {
      throw new Error("Git refresh stopped: this index no longer exists. Run codebase_index explicitly to create it.");
    }
    // Collection truly doesn't exist or is empty — safe to do a full index
    onProgress?.("No existing index found, performing full index...");
    const result = await indexProjectLocked(resolvedPath, projectId, ownsLock, signal, onProgress, extraExtensions, target, root);
    return { added: result.filesIndexed, updated: 0, removed: 0, chunksCreated: result.chunksCreated, cancelled: result.cancelled };
  }

  if (hashes.size === 0) {
    // Collection has data but no hashes — do NOT fall through to a clean full index
    // that might delete the collection. Instead, call indexProject which will detect
    // existing data via getCollectionInfo and use re-index mode (preserving the collection).
    onProgress?.(`No metadata found for existing index (${info.pointsCount} chunks). Reconciling files in the existing collection...`);
    logger.info("updateProjectIndex: falling back to re-index (no hashes, but collection has data)", {
      collection,
      pointsCount: info.pointsCount,
    });
    const result = await indexProjectLocked(resolvedPath, projectId, ownsLock, signal, onProgress, extraExtensions, target, root);
    return { added: result.filesIndexed, updated: 0, removed: 0, chunksCreated: result.chunksCreated, cancelled: result.cancelled };
  }

  const audit = await reconcileHashesWithStoredPoints(collection, hashes, true, true);
  const pathsToRepair = audit.pending;
  if (cancelledBeforeIndexWrites(resolvedPath, progress, ownsLock, signal, onProgress)) {
    return { added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: true };
  }
  const storedProfile = await loadProjectEffectiveProfile(collection);
  const effectiveProfile = resolveEffectiveIndexProfile(
    "code",
    storedProfile,
    true,
    info.denseVectorSize,
  );
  const effectiveExtensionMap = profileExtensionLanguageMap(effectiveProfile);
  const effectiveMaxFileBytes = effectiveProfile.maxFileBytes;
  if (effectiveMaxFileBytes === undefined) {
    throw new Error(`Code index profile for ${collection} has no maxFileBytes value.`);
  }
  const effectiveDocumentText = documentTextProfile(effectiveProfile);
  await ensureEffectiveEmbeddingReady(effectiveProfile, onProgress);

  // ── Phase 1: Scan files and identify changes ──
  progress.phase = "scanning for changes";
  const { files: currentFiles, unavailable, errors: discoveryErrors, verifyRoot, verifyRemoval } = await discoverIndexableFiles(
    resolvedPath, extraExtensions, effectiveExtensionMap, hashes.keys(), root,
  );
  if (cancelledBeforeIndexWrites(resolvedPath, progress, ownsLock, signal, onProgress)) {
    return { added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: true };
  }

  if (currentFiles.some((file) => isElixirTemplateExtension(path.extname(file)))) {
    await ensureElixirTemplateParsers();
  }
  progress.filesTotal = currentFiles.length;
  onProgress?.(`Found ${currentFiles.length} indexable files, scanning for changes...`);

  interface ChangedFile extends PreparedFile {
    isNew: boolean;
  }

  const scannedFiles: ChangedFile[] = [];
  const oversizedFiles = new Set<string>();
  const repairErrors = [...discoveryErrors];
  // Files this run tried to read and could not. The index keeps whatever hash
  // it already held for them, so nothing downstream can tell they went unread —
  // except the code graph's rebuild gate, which would otherwise take that
  // stale hash as proof the file is unchanged while a rebuild would drop it.
  const unreadableFiles = new Set(unavailable);

  for (let i = 0; i < currentFiles.length; i += FILE_SCAN_BATCH) {
    const batch = currentFiles.slice(i, i + FILE_SCAN_BATCH);
    const results = await Promise.all(
      batch.map(async (relativePath): Promise<ChangedFile | null> => {
        if (unavailable.has(relativePath)) return null;
        const absolutePath = path.join(resolvedPath, relativePath);
        let read = false;
        try {
          const stat = await fsp.stat(absolutePath);
          if (stat.size > effectiveMaxFileBytes) {
            onProgress?.(`Skipping large file (${(stat.size / 1024 / 1024).toFixed(1)}MB): ${relativePath}`);
            oversizedFiles.add(relativePath);
            return null;
          }
          const content = await fsp.readFile(absolutePath, "utf-8");
          read = true;
          const contentHash = hashContent(content);
          const existingHash = hashes.get(relativePath);

          const prepared = chunksNeedingIndex(absolutePath, relativePath, content, contentHash, hashes, audit, effectiveProfile, effectiveExtensionMap);
          return prepared && { ...prepared, isNew: existingHash === undefined };
        } catch (err) {
          if (pathsToRepair.has(relativePath) || (hashes.has(relativePath) && !verifiedChunkLayout(audit, relativePath, hashes.get(relativePath)))) {
            repairErrors.push(`${relativePath}: ${err instanceof Error ? err.message : String(err)}`);
          }
          // Only a stat or read that failed counts: a file that was read and
          // then failed to chunk is not unreadable, and marking it so would
          // rebuild the graph on every run for as long as it stayed that way.
          if (!read) unreadableFiles.add(relativePath);
          return null;
        }
      }),
    );

    scannedFiles.push(...results.filter((r): r is ChangedFile => r !== null));
    progress.filesProcessed = Math.min(i + batch.length, currentFiles.length);
  }

  const canDelete = () => ownsLock() && !signal.aborted;
  const changedFiles = await pruneAlreadyIndexedFiles(collection, scannedFiles, audit, canDelete, verifyRoot, effectiveMaxFileBytes, repairErrors);
  if (cancelledBeforeIndexWrites(resolvedPath, progress, ownsLock, signal, onProgress)) {
    return { added: 0, updated: 0, removed: 0, chunksCreated: 0, cancelled: true };
  }
  const currentFileSet = new Set(currentFiles.filter(relativePath => !oversizedFiles.has(relativePath)));
  markPendingRemovals(hashes, currentFileSet);
  await verifyRoot();
  await saveProjectMetadata(collection, resolvedPath, 0, hashes.size - pathsToRepair.size,
    hashes, "in-progress", effectiveProfile, ownsLock, audit.layouts, audit.previousLayouts);
  const unchangedCount = currentFiles.length - changedFiles.length;
  onProgress?.(`${changedFiles.length} files changed, ${unchangedCount} unchanged/skipped`);

  let added = 0;
  let updated = 0;
  let removed = 0;
  let chunksCreated = 0;

  if (changedFiles.length > 0) {
    await target?.assertCurrent();
    // Delete old chunks for updated (not new) files
    progress.phase = "cleaning stale chunks";
    for (const file of changedFiles) {
      if (!file.pruneOnly && !file.isNew && !pathsToRepair.has(file.relativePath)) {
        const deleted = await deleteFileChunks(collection, file.relativePath, Boolean(target), canDelete, verifyRoot);
        if (!deleted) break;
      }
    }

    // ── Phase 2 & 3: Process changed files in batches (embed → upsert → checkpoint) ──
    const totalBatches = Math.ceil(changedFiles.length / INDEX_BATCH_SIZE) || 1;
    progress.batchesTotal = totalBatches;
    progress.batchesProcessed = 0;

    // Count total chunks across all batches
    let totalChunksCount = 0;
    for (const file of changedFiles) totalChunksCount += file.chunks.length;
    progress.chunksTotal = totalChunksCount;
    progress.chunksProcessed = 0;

    let globalChunksProcessed = 0;

    for (let batchIdx = 0; batchIdx < changedFiles.length; batchIdx += INDEX_BATCH_SIZE) {
      await target?.assertCurrent();
      // ── Cancellation check: stop gracefully between batches ──
      if (!ownsLock() || signal.aborted) {
        onProgress?.(`Update cancelled after ${progress.batchesProcessed ?? 0}/${totalBatches} batches (${chunksCreated} chunks saved). Progress is preserved — re-run codebase_update to resume.`);
        logger.info("Incremental update cancelled by user", { projectPath: resolvedPath, batchesCompleted: progress.batchesProcessed ?? 0, totalBatches, chunksCreated });
        recordCompletion(resolvedPath, progress, {
          type: "incremental-update",
          completedAt: Date.now(),
          durationMs: Date.now() - progress.startedAt,
          filesProcessed: progress.filesProcessed,
          chunksCreated,
          error: "Cancelled by user",
        });
        return { added, updated, removed, chunksCreated, cancelled: true };
      }

      const fileBatch = changedFiles.slice(batchIdx, batchIdx + INDEX_BATCH_SIZE);
      const batchNum = Math.floor(batchIdx / INDEX_BATCH_SIZE) + 1;

      // Collect chunks for this file batch
      const batchChunkData: Array<{ chunk: FileChunk; contentHash: string }> = [];
      for (const file of fileBatch) {
        if (file.pruneOnly) continue;
        for (const chunk of file.chunks) {
          batchChunkData.push({ chunk, contentHash: file.contentHash });
        }
      }

      if (batchChunkData.length === 0) {
        if (!await finishRepairs(collection, fileBatch, pathsToRepair, canDelete, verifyRoot, effectiveMaxFileBytes) || !ownsLock()) break;
        for (const file of fileBatch) {
          hashes.set(file.relativePath, file.contentHash);
          pathsToRepair.delete(file.relativePath);
          if (file.isNew) added++;
          else updated++;
        }
        progress.phase = `checkpointing (batch ${batchNum}/${totalBatches})`;
        await saveProjectMetadata(
          collection,
          resolvedPath,
          currentFiles.length,
          hashes.size - pathsToRepair.size,
          hashes,
          "in-progress",
          effectiveProfile,
          ownsLock,
          audit.layouts,
          audit.previousLayouts,
        );
        progress.batchesProcessed = batchNum;
        onProgress?.(`Batch ${batchNum}/${totalBatches} checkpointed (${chunksCreated} chunks so far)`);
        continue;
      }

      // Generate embeddings for this batch
      progress.phase = `generating embeddings (batch ${batchNum}/${totalBatches})`;
      onProgress?.(`Batch ${batchNum}/${totalBatches}: generating embeddings for ${batchChunkData.length} chunks (${fileBatch.length} files changed)...`);

      const batchTexts = batchChunkData.map((c) =>
        prepareDocumentText(c.chunk.content, c.chunk.relativePath, effectiveDocumentText),
      );
      const batchEmbeddings = await withEffectiveEmbedding(effectiveProfile, () =>
        generateEmbeddings(batchTexts, (processed) => {
          progress.chunksProcessed = globalChunksProcessed + processed;
        }),
      );
      globalChunksProcessed += batchChunkData.length;

      // Upsert this batch to Qdrant
      progress.phase = `storing index (batch ${batchNum}/${totalBatches})`;
      const batchPoints = batchChunkData.map((c, i) => ({
        id: c.chunk.id,
        vector: batchEmbeddings[i],
        bm25Text: batchTexts[i],
        payload: {
          filePath: c.chunk.filePath,
          relativePath: c.chunk.relativePath,
          content: c.chunk.content,
          startLine: c.chunk.startLine,
          endLine: c.chunk.endLine,
          language: c.chunk.language,
          type: c.chunk.type,
          contentHash: c.contentHash,
        },
      }));

      // Throws if any point failed after the per-point fallback, so hashes below
      // are only advanced for a batch that landed in full.
      await target?.assertCurrent();
      const verifyRepairSource = fileBatch.some(file => pathsToRepair.has(file.relativePath)) ? verifyRoot : undefined;
      await upsertPreEmbeddedChunks(collection, batchPoints, ownsLock, verifyRepairSource);

      if (!await finishRepairs(collection, fileBatch, pathsToRepair, canDelete, verifyRoot, effectiveMaxFileBytes) || !ownsLock()) break;

      // Update hashes and counts for this batch's files
      for (const file of fileBatch) {
        hashes.set(file.relativePath, file.contentHash);
        pathsToRepair.delete(file.relativePath);
        if (file.isNew) added++;
        else updated++;
      }
      chunksCreated += batchChunkData.length;

      // Checkpoint: persist hashes after each batch
      progress.phase = `checkpointing (batch ${batchNum}/${totalBatches})`;
      await saveProjectMetadata(
        collection,
        resolvedPath,
        currentFiles.length,
        hashes.size - pathsToRepair.size,
        hashes,
        "in-progress",
        effectiveProfile,
        ownsLock,
        audit.layouts,
        audit.previousLayouts,
      );
      progress.batchesProcessed = batchNum;
      onProgress?.(`Batch ${batchNum}/${totalBatches} checkpointed (${chunksCreated} chunks so far)`);
    }
  }

  // Check for deleted files
  await target?.assertCurrent();
  progress.phase = "removing deleted files";
  const removedRelPaths = await removeAbsentFiles(collection, hashes, pathsToRepair, currentFileSet, Boolean(target), canDelete,
    file => verifyRemoval(file, effectiveMaxFileBytes), repairErrors, unreadableFiles);
  removed = removedRelPaths.length;

  // Same terminal gate as the full index, and it matters more here: the removal
  // loop above deletes chunks, and the batch loop is skipped entirely when
  // nothing changed, so a cancellation can arrive with no later check to read
  // it. Persisting `completed` over a half-removed collection is precisely the
  // state the reconciliation on resume exists to repair.
  if (!ownsLock() || signal.aborted) {
    onProgress?.(`Update cancelled before completion (${chunksCreated} chunks saved). Progress is preserved — re-run codebase_update to resume.`);
    logger.info("Incremental update cancelled before the completed transition", { projectPath: resolvedPath, chunksCreated });
    recordCompletion(resolvedPath, progress, {
      type: "incremental-update",
      completedAt: Date.now(),
      durationMs: Date.now() - progress.startedAt,
      filesProcessed: progress.filesProcessed,
      chunksCreated,
      error: "Cancelled by user",
    });
    return { added, updated, removed, chunksCreated, cancelled: true };
  }

  // Persist updated hashes
  await verifyRoot();
  const canContinue = await persistIndexResult(
    collection,
    resolvedPath,
    currentFiles.length,
    hashes.size - pathsToRepair.size,
    hashes,
    effectiveProfile,
    ownsLock,
    signal,
    pathsToRepair.size > 0 || repairErrors.length > 0,
    audit.layouts,
    audit.previousLayouts,
  );
  if (!canContinue) {
    onProgress?.(`Update cancelled while completing (${chunksCreated} chunks saved). Progress is preserved — re-run codebase_update to resume.`);
    recordCompletion(resolvedPath, progress, {
      type: "incremental-update",
      completedAt: Date.now(),
      durationMs: Date.now() - progress.startedAt,
      filesProcessed: progress.filesProcessed,
      chunksCreated,
      error: "Cancelled by user",
    });
    return { added, updated, removed, chunksCreated, cancelled: true };
  }

  // Same post-terminal guard as the full index: the graph, symbol-graph and
  // context collections are written here, none of them covered by the
  // reconciliation, so a lock lost during one of these phases must stop the run
  // rather than carry it through to a success result.
  const stopIfCancelled = (): {
    added: number;
    updated: number;
    removed: number;
    chunksCreated: number;
    cancelled: boolean;
  } | null => {
    if (ownsLock() && !signal.aborted) return null;
    onProgress?.(`Update cancelled during ${progress.phase} (${chunksCreated} chunks saved). The index itself is written; re-run codebase_update to finish the remaining work.`);
    logger.info("Incremental update cancelled during post-index work", {
      projectPath: resolvedPath,
      phase: progress.phase,
    });
    recordCompletion(resolvedPath, progress, {
      type: "incremental-update",
      completedAt: Date.now(),
      durationMs: Date.now() - progress.startedAt,
      filesProcessed: progress.filesProcessed,
      chunksCreated,
      error: "Cancelled by user",
    });
    return { added, updated, removed, chunksCreated, cancelled: true };
  };

  let postIndexCancelled = stopIfCancelled();
  if (postIndexCancelled) return postIndexCancelled;

  // Auto-rebuild code graph if any graph input changed (Phase F).
  //
  // While every changed or removed file requires a complete symbol-graph rebuild,
  // bypass the incremental branch and perform one complete graph rebuild.
  //
  // Not every change is one the graph is built from, though. A commit touching
  // only a README, a fixture, a migration or a manifest the resolver never
  // reads produces the graph that already exists, and pays the whole rebuild
  // for it — roughly 7ms per file, so 27s on a large repository, per commit.
  // `shouldRebuildGraph` answers from the record the last build left of what
  // it read, and says so only when the change is proven to touch none of it.
  //
  // The question is asked whether or not the index itself moved, because the
  // two sets are not the same: `go.mod`, `project.godot`, a `.uid` sidecar and
  // (unless INCLUDE_DOT_FILES is set) every ignore file shape the graph while
  // being indexed by nothing, so a commit touching only one of those has every
  // counter at zero and still leaves the graph wrong. Gated on a record having
  // been found: without one there is nothing to argue from, so a project that
  // has never been built under this scheme keeps the old trigger and the first
  // update that changes anything is what rebuilds and writes the record.
  const indexChanged = added > 0 || updated > 0 || removed > 0;
  {
    const totalChanged = changedFiles.length + removedRelPaths.length;

    try {
      // `hashes` has already been brought up to date above — changed files
      // carry their new hash and removed ones are gone — so it answers "what
      // is in this file now" for everything the index holds, and the graph's
      // recorded inputs are compared against it without reading anything
      // twice. Inputs the index does not hold are read by the decision itself.
      const decision = await shouldRebuildGraph(
        resolvedPath,
        {
          hasAdditions: changedFiles.some((file) => file.isNew),
          changed: new Map(changedFiles.map((file) => [file.relativePath, file.contentHash])),
          removed: new Set(removedRelPaths),
          unreadable: unreadableFiles,
          knownHash: (relativePath) => pathsToRepair.has(relativePath) ? undefined : hashes.get(relativePath),
        },
        extraExtensions,
        projectId,
      );

      if (target && !decision.rebuild) {
        const { loadSymbolGraphMeta } = await import("./symbol-graph-store.js");
        if (!await loadSymbolGraphMeta(projectId)) {
          decision.rebuild = true;
          decision.reason = "the symbol graph is missing";
        }
      }

      if (!decision.rebuild || (!target && !(indexChanged || decision.graphExists))) {
        if (indexChanged) {
          logger.info("Code graph rebuild skipped: the change touched no graph input", {
            projectPath: resolvedPath,
            filesChanged: totalChanged,
          });
          onProgress?.(
            `Code graph unchanged (${totalChanged} file(s) changed, none of them a graph input)`,
          );
        }
      } else {
        progress.phase = "building code graph";
        logger.info("Rebuilding code graph", { projectPath: resolvedPath, reason: decision.reason });
        onProgress?.(
          totalChanged > 0
            ? `Building code dependency graph (${totalChanged} file(s) changed, full rebuild)...`
            : `Building code dependency graph (${decision.reason})...`,
        );
        postIndexCancelled = stopIfCancelled();
        if (postIndexCancelled) return postIndexCancelled;
        const graph = await rebuildGraph(resolvedPath, {
          skipSymbolGraph: false,
          extraExtensions,
          projectId,
          target,
        });
        onProgress?.(`Code graph built: ${graph.nodes.length} files, ${graph.edges.length} edges`);
      }
    } catch (graphErr) {
      if (target) throw graphErr;
      const graphMsg = graphErr instanceof Error ? graphErr.message : String(graphErr);
      logger.warn("Code graph build failed during incremental update (non-fatal)", { projectPath: resolvedPath, error: graphMsg });
      onProgress?.(`Code graph build failed (non-fatal): ${graphMsg}`);
    }
  }

  postIndexCancelled = stopIfCancelled();
  if (postIndexCancelled) return postIndexCancelled;

  // Auto-index context artifacts if changed (non-fatal)
  try {
    const artifactConfig = await loadConfig(resolvedPath);
    // Ownership can be lost while loadConfig is pending, and this run would
    // then start a fresh write to the context collection for a project it no
    // longer owns. The gate before this phase cannot see that, so check again
    // once the await has resolved and before anything is written.
    postIndexCancelled = stopIfCancelled();
    if (postIndexCancelled) return postIndexCancelled;

    if (artifactConfig?.artifacts?.length) {
      progress.phase = "indexing context artifacts";
      await target?.assertCurrent();
      postIndexCancelled = stopIfCancelled();
      if (postIndexCancelled) return postIndexCancelled;
      const result = await ensureArtifactsIndexed(resolvedPath, projectId);
      if (target && result.errors.length > 0) throw new Error(result.errors.map((item) => `${item.name}: ${item.error}`).join("; "));
      if (result.reindexed.length > 0) {
        onProgress?.(`Context artifacts: ${result.reindexed.length} indexed/re-indexed, ${result.upToDate.length} up-to-date`);
      }
    }
  } catch (artifactErr) {
    if (target) throw artifactErr;
    const artifactMsg = artifactErr instanceof Error ? artifactErr.message : String(artifactErr);
    logger.warn("Context artifact indexing failed during incremental update (non-fatal)", { projectPath: resolvedPath, error: artifactMsg });
  }

  await target?.assertCurrent();
  postIndexCancelled = stopIfCancelled();
  if (postIndexCancelled) return postIndexCancelled;
  if (repairErrors.length > 0) throw new Error(`Unable to repair indexed chunks:\n${repairErrors.join("\n")}`);
  onProgress?.(`Update complete: ${added} added, ${updated} updated, ${removed} removed`);

  recordCompletion(resolvedPath, progress, {
    type: "incremental-update",
    completedAt: Date.now(),
    durationMs: Date.now() - progress.startedAt,
    filesProcessed: added + updated,
    chunksCreated,
  });
  return { added, updated, removed, chunksCreated, cancelled: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    progress.error = message;
    recordCompletion(resolvedPath, progress, {
      type: "incremental-update",
      completedAt: Date.now(),
      durationMs: Date.now() - progress.startedAt,
      filesProcessed: progress.filesProcessed,
      chunksCreated: 0,
      error: message,
    });
    throw err;
  } finally {
    if (indexingInProgress.get(resolvedPath) === progress) {
      indexingInProgress.delete(resolvedPath);
      cancellationControllers.delete(resolvedPath);
    }
    if (ownsLock()) await releaseProjectLock(resolvedPath, "index", projectId);
  }
}

const activeRemovals = new Set<Promise<unknown>>();
let removalsStopped = false;

/** Shutdown must not release the barrier while a delete is still in flight. */
export async function drainProjectRemovals(): Promise<void> {
  removalsStopped = true;
  // The original callers receive any errors. Shutdown needs to wait for every finally block.
  await Promise.allSettled(activeRemovals);
}

/** Keep direct removal and manual prune under their locks until each operation settles. */
export async function runProjectRemoval<T>(remove: () => Promise<T>): Promise<T> {
  if (removalsStopped) throw new Error("Cannot remove an index while the server is shutting down.");
  const removal = remove();
  activeRemovals.add(removal);
  try {
    return await removal;
  } finally {
    activeRemovals.delete(removal);
  }
}

/** Remove an entire project index. */
export function removeProjectIndex(projectPath: string): Promise<void> {
  return runProjectRemoval(() => removeUnderBarrier(projectPath));
}

async function removeUnderBarrier(projectPath: string): Promise<void> {
  const resolvedPath = path.resolve(projectPath);
  const projectId = projectIdFromPath(resolvedPath);
  const collection = collectionName(projectId);
  // A writer can outlive the stop timeout or start between the last check and deletion.
  const barrier = await acquireReclamationBarrier(projectId);
  if (!barrier) {
    throw new ReclamationBarrierError(projectId, [
      "cannot remove index without all local writer locks. Wait for local operations to finish and confirm the current target before requesting removal again.",
      "Refresh may have stopped. If keeping the index, run codebase_update and check its result and codebase_status.",
    ].join(" "));
  }
  try {
    barrier.assertHeld();
    await deleteCollection(collection, barrier);
    barrier.assertHeld();
    await deleteProjectMetadata(collection, barrier);
    barrier.assertHeld();
    await removeGraph(resolvedPath, barrier);
    barrier.assertHeld();
    await removeAllArtifacts(resolvedPath, barrier);
    barrier.assertHeld();
    invalidateProjectHashesForIdentity(projectId);
  } catch (err) {
    // A failed delete can skip the next ownership check.
    if (!(err instanceof ReclamationBarrierError)) barrier.assertHeld(err);
    throw err;
  } finally {
    await barrier.release();
  }
}

/** Forget the loaded file hashes of an identity whose collection is gone. */
export function invalidateProjectHashesForIdentity(projectId: string): void {
  projectHashes.delete(projectId);
  projectHashesLoaded.delete(projectId);
}
