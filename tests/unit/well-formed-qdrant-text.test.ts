// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited

/**
 * Qdrant parses request bodies as strict JSON and rejects an escaped lone
 * surrogate ("unexpected end of hex escape"), so a chunk whose text ends in half
 * of an emoji fails its upsert on every run, batch and per-point alike.
 *
 * The legacy (format 0/1) truncation cuts at a UTF-16 index, so a file whose
 * cap falls inside an astral character produced exactly that chunk. These pin
 * both the truncation and the write boundary.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** True when `text` holds a surrogate half without its partner. */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/** Every string anywhere inside `value`. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

const sentBodies: unknown[] = [];

vi.mock("../../src/services/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../src/services/qdrant-client-compat.js", () => ({
  ensureQdrantClientCompatibility: vi.fn(),
}));

vi.mock("@qdrant/js-client-rest", () => ({
  QdrantClient: class {
    async upsert(_collection: string, body: unknown) {
      // Behave like Qdrant: a lone surrogate anywhere in the body is a 400.
      if (strings(body).some(hasLoneSurrogate)) {
        throw new Error("Bad Request");
      }
      sentBodies.push(body);
    }
  },
}));

beforeEach(() => {
  sentBodies.length = 0;
  vi.resetModules();
});

afterEach(() => {
  vi.clearAllMocks();
});

// Ordinary prose lines (the line chunker, not the minified-file path) whose
// 2000-unit cap lands on index 1999: "🔴" is two UTF-16 units, so a plain cut
// keeps only its high half. The minified path cannot move its offset-derived
// boundaries; the write-boundary guard covers it instead.
const PROSE_LINE = `${"a".repeat(49)}\n`;
const BEFORE_EMOJI = `${PROSE_LINE.repeat(39)}${"a".repeat(49)}`;
const SPLIT_AT_CAP = `${BEFORE_EMOJI}🔴 tail\n${PROSE_LINE.repeat(5)}`;

describe("upsertPreEmbeddedChunks", () => {
  it("sends well-formed text when a chunk ends in half of an astral character", async () => {
    const { upsertPreEmbeddedChunks } = await import("../../src/services/qdrant.js");
    const broken = SPLIT_AT_CAP.substring(0, 2000);
    expect(hasLoneSurrogate(broken)).toBe(true);

    await upsertPreEmbeddedChunks("col", [
      {
        id: "00000000-0000-0000-0000-000000000001",
        vector: [0.1, 0.2],
        bm25Text: `search_document: notes.md\n${broken}`,
        payload: { relativePath: "notes.md", content: broken },
      },
    ]);

    expect(sentBodies).toHaveLength(1);
    expect(strings(sentBodies[0]).some(hasLoneSurrogate)).toBe(false);
  });
});

describe("legacy truncation", () => {
  it("does not leave a surrogate half at the end of a truncated file chunk", async () => {
    const { chunkFileContent } = await import("../../src/services/indexer.js");
    const chunks = chunkFileContent("/p/notes.md", "notes.md", SPLIT_AT_CAP, {
      maxChunkChars: 2000,
      indexFormatVersion: 1,
    });
    expect(chunks.length).toBeGreaterThan(0);
    for (const c of chunks) expect(hasLoneSurrogate(c.content)).toBe(false);
    expect(chunks[0].content).toBe(BEFORE_EMOJI);
  });

  it("emits the stored text when a legacy minified boundary splits a surrogate pair", async () => {
    const { chunkFileContent } = await import("../../src/services/indexer.js");
    // One long line with no boundary character: the legacy scan splits at the cap,
    // between the two halves of the emoji.
    const split = `${"a".repeat(599)}😀${"b".repeat(1000)}`;
    const ascii = `${"a".repeat(599)}xy${"b".repeat(1000)}`;
    const options = { maxChunkChars: 600, indexFormatVersion: 1 };
    const chunks = chunkFileContent("/p/bundle.js", "bundle.js", split, options);
    const layout = chunkFileContent("/p/bundle.js", "bundle.js", ascii, options);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].content.endsWith("�")).toBe(true);
    expect(chunks[1].content.startsWith("�")).toBe(true);
    for (const c of chunks) expect(hasLoneSurrogate(c.content)).toBe(false);
    // Same boundaries, ids and line ranges as a layout without the pair.
    expect(chunks.map(({ id, startLine, endLine, content }) => ({ id, startLine, endLine, length: content.length })))
      .toEqual(layout.map(({ id, startLine, endLine, content }) => ({ id, startLine, endLine, length: content.length })));
  });

  it("does not leave a surrogate half at the end of a truncated artifact chunk", async () => {
    const { chunkArtifactContent } = await import("../../src/services/context-artifacts.js");
    const chunks = chunkArtifactContent(SPLIT_AT_CAP, "notes", "notes.md", 2000, 1);
    expect(chunks.length).toBeGreaterThan(0);
    for (const c of chunks) expect(hasLoneSurrogate(c.content)).toBe(false);
  });
});
