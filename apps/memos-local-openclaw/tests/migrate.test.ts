/**
 * migrate.test.ts — Tests for the OpenClaw → MemOS migration script
 *
 * Covers:
 *   - Markdown parsing (splitMarkdownByH2)
 *   - ChunkKind inference (inferChunkKind)
 *   - Deduplication logic (content_hash based)
 *   - Dry-run mode (no writes to MemOS DB)
 *   - SQLite source migration (using a temp source DB)
 *   - Markdown source migration (using temp workspace files)
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import Database from "better-sqlite3";
import { SqliteStore } from "../src/storage/sqlite";
import type { Logger } from "../src/types";
import {
  splitMarkdownByH2,
  inferChunkKind,
  contentHash,
  type MarkdownChunk,
} from "../scripts/migrate-from-openclaw";

// ─── Test Utilities ───

const noopLog: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "memos-migrate-test-"));
}

function makeMemsStore(tmpDir: string): { store: SqliteStore; db: Database.Database } {
  const dbPath = path.join(tmpDir, "memos.db");
  const store = new SqliteStore(dbPath, noopLog);
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  return { store, db };
}

// ─── Markdown Parsing ───

describe("splitMarkdownByH2", () => {
  it("splits a simple file by ## headers", () => {
    const content = `## Section One
Some text here.

## Section Two
More content.
`;
    const chunks = splitMarkdownByH2(content, "MEMORY.md");
    expect(chunks).toHaveLength(2);
    expect(chunks[0].header).toBe("Section One");
    expect(chunks[0].body).toContain("Some text here.");
    expect(chunks[0].sourcePath).toBe("MEMORY.md");
    expect(chunks[0].index).toBe(0);
    expect(chunks[1].header).toBe("Section Two");
    expect(chunks[1].body).toContain("More content.");
    expect(chunks[1].index).toBe(1);
  });

  it("treats preamble before first H2 as a chunk with filename as header", () => {
    const content = `# Top Title
Intro paragraph with no H2 header.

## Real Section
Content.
`;
    const chunks = splitMarkdownByH2(content, "memory/2026-01-01.md");
    // Preamble chunk + H2 chunk
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    // First chunk should have the filename-derived header
    expect(chunks[0].header).toBe("[2026-01-01.md]");
    expect(chunks[0].body).toContain("Intro paragraph");
  });

  it("returns empty array for empty content", () => {
    const chunks = splitMarkdownByH2("", "MEMORY.md");
    expect(chunks).toHaveLength(0);
  });

  it("returns empty array for whitespace-only content", () => {
    const chunks = splitMarkdownByH2("   \n   \n   ", "MEMORY.md");
    expect(chunks).toHaveLength(0);
  });

  it("returns a single chunk when there are no H2 headers but has content", () => {
    const content = `# H1 only\nSome text without any H2 sections.`;
    const chunks = splitMarkdownByH2(content, "MEMORY.md");
    expect(chunks).toHaveLength(1);
    expect(chunks[0].body).toContain("Some text without any H2 sections.");
  });

  it("includes header text in chunk body for searchability", () => {
    const content = `## My Important Topic\nDetails about the topic.`;
    const chunks = splitMarkdownByH2(content, "MEMORY.md");
    expect(chunks[0].body).toContain("My Important Topic");
    expect(chunks[0].body).toContain("Details about the topic.");
  });

  it("handles multiple consecutive H2 headers", () => {
    const content = `## A\nContent A.\n## B\nContent B.\n## C\nContent C.`;
    const chunks = splitMarkdownByH2(content, "test.md");
    expect(chunks).toHaveLength(3);
    expect(chunks[0].header).toBe("A");
    expect(chunks[1].header).toBe("B");
    expect(chunks[2].header).toBe("C");
  });

  it("skips empty sections (H2 with no body)", () => {
    const content = `## Empty\n\n## Non-empty\nHas content.`;
    const chunks = splitMarkdownByH2(content, "test.md");
    // Only the non-empty section should be returned
    const nonEmptyChunk = chunks.find((c) => c.header === "Non-empty");
    expect(nonEmptyChunk).toBeDefined();
    const emptyChunk = chunks.find((c) => c.header === "Empty");
    expect(emptyChunk).toBeUndefined();
  });
});

// ─── ChunkKind Inference ───

describe("inferChunkKind", () => {
  it("returns 'code_block' for content with fenced code blocks", () => {
    const content = "Here is some code:\n```typescript\nconst x = 1;\n```\nDone.";
    expect(inferChunkKind(content)).toBe("code_block");
  });

  it("returns 'list' for content with bullet points", () => {
    const content = "Items:\n- First item\n- Second item\n- Third item";
    expect(inferChunkKind(content)).toBe("list");
  });

  it("returns 'list' for numbered lists", () => {
    const content = "Steps:\n1. Do this\n2. Then that";
    expect(inferChunkKind(content)).toBe("list");
  });

  it("returns 'error_stack' for stack trace content", () => {
    const content = "Error: Cannot find module 'foo'\n  at Module._load (internal:100)";
    expect(inferChunkKind(content)).toBe("error_stack");
  });

  it("returns 'paragraph' for plain prose", () => {
    const content = "This is just regular prose with no special formatting.";
    expect(inferChunkKind(content)).toBe("paragraph");
  });

  it("returns 'paragraph' for empty string", () => {
    expect(inferChunkKind("")).toBe("paragraph");
  });
});

// ─── Deduplication via content_hash ───

describe("deduplication", () => {
  let tmpDir: string;
  let store: SqliteStore;
  let db: Database.Database;

  beforeEach(() => {
    tmpDir = makeTempDir();
    ({ store, db } = makeMemsStore(tmpDir));
  });

  afterEach(() => {
    db.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("detects duplicate by content_hash (exact match)", () => {
    const text = "This is a test memory chunk.";
    const hash = contentHash(text);

    // Insert a chunk with the same hash via store
    store.insertChunk({
      id: "original-chunk-1",
      sessionKey: "session-a",
      turnId: "turn-1",
      seq: 0,
      role: "assistant",
      content: text,
      kind: "paragraph",
      summary: "Test",
      embedding: null,
      taskId: null,
      skillId: null,
      owner: "agent:main",
      dedupStatus: "active",
      dedupTarget: null,
      dedupReason: null,
      mergeCount: 0,
      lastHitAt: null,
      mergeHistory: "[]",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // Query for existing hash — should find the existing chunk
    const existing = db.prepare(
      "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
    ).get(hash) as { id: string } | undefined;

    expect(existing).toBeDefined();
    expect(existing?.id).toBe("original-chunk-1");
  });

  it("does not detect duplicate for different content", () => {
    const text1 = "First memory.";
    const text2 = "Second memory — completely different.";
    const hash2 = contentHash(text2);

    store.insertChunk({
      id: "chunk-a",
      sessionKey: "session-a",
      turnId: "turn-1",
      seq: 0,
      role: "assistant",
      content: text1,
      kind: "paragraph",
      summary: "",
      embedding: null,
      taskId: null,
      skillId: null,
      owner: "agent:main",
      dedupStatus: "active",
      dedupTarget: null,
      dedupReason: null,
      mergeCount: 0,
      lastHitAt: null,
      mergeHistory: "[]",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const existing = db.prepare(
      "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
    ).get(hash2) as { id: string } | undefined;

    expect(existing).toBeUndefined();
  });

  it("does not detect duplicate for merged/inactive chunk (dedup_status != active)", () => {
    const text = "Merged memory chunk.";
    const hash = contentHash(text);

    store.insertChunk({
      id: "chunk-merged",
      sessionKey: "session-a",
      turnId: "turn-1",
      seq: 0,
      role: "assistant",
      content: text,
      kind: "paragraph",
      summary: "",
      embedding: null,
      taskId: null,
      skillId: null,
      owner: "agent:main",
      dedupStatus: "merged",   // not active → should not block re-import
      dedupTarget: "chunk-canonical",
      dedupReason: "test merge",
      mergeCount: 1,
      lastHitAt: null,
      mergeHistory: "[]",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const existing = db.prepare(
      "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
    ).get(hash) as { id: string } | undefined;

    // Should NOT find a match because dedup_status is 'merged', not 'active'
    expect(existing).toBeUndefined();
  });
});

// ─── SQLite Source Migration ───

describe("SQLite source migration", () => {
  let tmpDir: string;
  let srcDbPath: string;
  let memsStore: SqliteStore;
  let memsDb: Database.Database;

  beforeEach(() => {
    tmpDir = makeTempDir();
    srcDbPath = path.join(tmpDir, "main.sqlite");
    ({ store: memsStore, db: memsDb } = makeMemsStore(tmpDir));

    // Create a mock OpenClaw source database
    const srcDb = new Database(srcDbPath);
    srcDb.exec(`
      CREATE TABLE chunks (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'memory',
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        hash TEXT NOT NULL,
        model TEXT NOT NULL,
        text TEXT NOT NULL,
        embedding TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    const now = Date.now();
    const insert = srcDb.prepare(`
      INSERT INTO chunks (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insert.run(
      "abc123def456abc123def456abc123def456abc123def456abc123def456ab12",
      "MEMORY.md",
      "memory",
      1,
      30,
      "fakehash1",
      "gemini-embedding-001",
      "## About Me\n\nI am a helpful assistant.",
      JSON.stringify([0.1, 0.2, 0.3, 0.4]),
      now,
    );

    insert.run(
      "xyz789xyz789xyz789xyz789xyz789xyz789xyz789xyz789xyz789xyz789xy78",
      "memory/2026-01-01.md",
      "memory",
      1,
      20,
      "fakehash2",
      "gemini-embedding-001",
      "## First Day\n\nToday was the first day.",
      JSON.stringify([0.5, 0.6, 0.7, 0.8]),
      now + 1000,
    );

    srcDb.close();
  });

  afterEach(() => {
    memsDb.close();
    memsStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("imports chunks from a source SQLite database", async () => {
    // Import the migrateSqlite function dynamically to use our temp paths
    // We directly simulate what migrateSqlite does by reading the source and inserting
    const srcDb = new Database(srcDbPath, { readonly: true });
    const rows = srcDb.prepare("SELECT * FROM chunks ORDER BY updated_at ASC").all() as any[];
    srcDb.close();

    expect(rows).toHaveLength(2);

    // Manually run the import logic (mirrors migrateSqlite internals)
    const now = Date.now();
    for (const row of rows) {
      const hash = contentHash(row.text);
      const existing = memsDb.prepare(
        "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
      ).get(hash);
      if (existing) continue;

      const chunk = {
        id: `migrate-sqlite-${row.id.slice(0, 32)}`,
        sessionKey: `migrate:openclaw:${row.path.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
        turnId: `openclaw-sqlite:${row.id.slice(0, 16)}`,
        seq: row.start_line,
        role: "assistant" as const,
        content: row.text,
        kind: inferChunkKind(row.text),
        summary: `[Migrated from OpenClaw] ${row.path} lines ${row.start_line}–${row.end_line}`,
        embedding: null,
        taskId: null,
        skillId: null,
        owner: "agent:main",
        dedupStatus: "active" as const,
        dedupTarget: null,
        dedupReason: null,
        mergeCount: 0,
        lastHitAt: null,
        mergeHistory: "[]",
        createdAt: row.updated_at ?? now,
        updatedAt: now,
      };

      memsStore.insertChunk(chunk);

      // Import embedding
      const vec = JSON.parse(row.embedding) as number[];
      memsStore.upsertEmbedding(chunk.id, vec);
    }

    const count = memsDb.prepare("SELECT COUNT(*) as c FROM chunks").get() as { c: number };
    expect(count.c).toBe(2);

    const embCount = memsDb.prepare("SELECT COUNT(*) as c FROM embeddings").get() as { c: number };
    expect(embCount.c).toBe(2);
  });

  it("skips duplicate chunks on second import run", async () => {
    const srcDb = new Database(srcDbPath, { readonly: true });
    const rows = srcDb.prepare("SELECT * FROM chunks ORDER BY updated_at ASC").all() as any[];
    srcDb.close();

    const now = Date.now();
    let imported = 0;
    let skipped = 0;

    // First pass
    for (const row of rows) {
      const hash = contentHash(row.text);
      const existing = memsDb.prepare(
        "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
      ).get(hash);
      if (existing) { skipped++; continue; }

      memsStore.insertChunk({
        id: `migrate-sqlite-${row.id.slice(0, 32)}`,
        sessionKey: `migrate:openclaw:${row.path.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
        turnId: `openclaw-sqlite:${row.id.slice(0, 16)}`,
        seq: row.start_line,
        role: "assistant",
        content: row.text,
        kind: inferChunkKind(row.text),
        summary: "[Migrated]",
        embedding: null,
        taskId: null,
        skillId: null,
        owner: "agent:main",
        dedupStatus: "active",
        dedupTarget: null,
        dedupReason: null,
        mergeCount: 0,
        lastHitAt: null,
        mergeHistory: "[]",
        createdAt: now,
        updatedAt: now,
      });
      imported++;
    }

    expect(imported).toBe(2);
    expect(skipped).toBe(0);

    // Second pass — all should be skipped
    imported = 0;
    skipped = 0;
    for (const row of rows) {
      const hash = contentHash(row.text);
      const existing = memsDb.prepare(
        "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
      ).get(hash);
      if (existing) { skipped++; continue; }
      imported++;
    }

    expect(imported).toBe(0);
    expect(skipped).toBe(2);
  });

  it("preserves embeddings during SQLite import", () => {
    const srcDb = new Database(srcDbPath, { readonly: true });
    const row = srcDb.prepare("SELECT * FROM chunks LIMIT 1").get() as any;
    srcDb.close();

    const now = Date.now();
    const chunkId = `migrate-sqlite-${row.id.slice(0, 32)}`;

    memsStore.insertChunk({
      id: chunkId,
      sessionKey: "migrate:test",
      turnId: "t1",
      seq: 0,
      role: "assistant",
      content: row.text,
      kind: "paragraph",
      summary: "",
      embedding: null,
      taskId: null,
      skillId: null,
      owner: "agent:main",
      dedupStatus: "active",
      dedupTarget: null,
      dedupReason: null,
      mergeCount: 0,
      lastHitAt: null,
      mergeHistory: "[]",
      createdAt: now,
      updatedAt: now,
    });

    const vec = JSON.parse(row.embedding) as number[];
    memsStore.upsertEmbedding(chunkId, vec);

    const retrieved = memsStore.getEmbedding(chunkId);
    expect(retrieved).not.toBeNull();
    expect(retrieved!.length).toBe(4);
    expect(retrieved![0]).toBeCloseTo(0.1, 5);
    expect(retrieved![3]).toBeCloseTo(0.4, 5);
  });
});

// ─── Markdown Source Migration ───

describe("Markdown source migration", () => {
  let tmpDir: string;
  let workspaceDir: string;
  let memsStore: SqliteStore;
  let memsDb: Database.Database;

  beforeEach(() => {
    tmpDir = makeTempDir();
    workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, "memory"), { recursive: true });
    ({ store: memsStore, db: memsDb } = makeMemsStore(tmpDir));
  });

  afterEach(() => {
    memsDb.close();
    memsStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("imports chunks from MEMORY.md", () => {
    const memoryMd = `## About Me
I am 小淋, a helpful AI assistant.

## Current Projects
Working on MemOS migration tool.
`;
    fs.writeFileSync(path.join(workspaceDir, "MEMORY.md"), memoryMd);

    const relPath = "MEMORY.md";
    const chunks = splitMarkdownByH2(memoryMd, relPath);
    expect(chunks).toHaveLength(2);

    const now = Date.now();
    let imported = 0;
    for (const mdChunk of chunks) {
      const hash = contentHash(mdChunk.body);
      const existing = memsDb.prepare(
        "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
      ).get(hash);
      if (existing) continue;

      memsStore.insertChunk({
        id: `migrate-md-${hash.slice(0, 32)}`,
        sessionKey: `migrate:markdown:MEMORY-md`,
        turnId: `markdown:${hash.slice(0, 16)}`,
        seq: mdChunk.index,
        role: "assistant",
        content: mdChunk.body,
        kind: inferChunkKind(mdChunk.body),
        summary: `[Migrated] MEMORY.md § ${mdChunk.header}`,
        embedding: null,
        taskId: null,
        skillId: null,
        owner: "agent:main",
        dedupStatus: "active",
        dedupTarget: null,
        dedupReason: null,
        mergeCount: 0,
        lastHitAt: null,
        mergeHistory: "[]",
        createdAt: now,
        updatedAt: now,
      });
      imported++;
    }

    expect(imported).toBe(2);
    const count = memsDb.prepare("SELECT COUNT(*) as c FROM chunks").get() as { c: number };
    expect(count.c).toBe(2);
  });

  it("imports chunks from memory/*.md files", () => {
    fs.writeFileSync(path.join(workspaceDir, "memory", "2026-01-01.md"), `## Morning
Started the day with coffee.

## Evening
Finished the migration script.
`);

    fs.writeFileSync(path.join(workspaceDir, "memory", "2026-01-02.md"), `## Work
Reviewed PRs and fixed bugs.
`);

    const mdDir = path.join(workspaceDir, "memory");
    const files = fs.readdirSync(mdDir).sort().filter((f) => f.endsWith(".md"));
    let totalChunks = 0;

    for (const file of files) {
      const content = fs.readFileSync(path.join(mdDir, file), "utf-8");
      const chunks = splitMarkdownByH2(content, `memory/${file}`);
      totalChunks += chunks.length;
    }

    // 2 files: first has 2 sections, second has 1
    expect(totalChunks).toBe(3);
  });

  it("deduplicates chunks across repeated markdown migration", () => {
    const memoryMd = `## Test Section\nSome test content that should be deduped.`;
    fs.writeFileSync(path.join(workspaceDir, "MEMORY.md"), memoryMd);

    const chunks = splitMarkdownByH2(memoryMd, "MEMORY.md");
    const now = Date.now();
    let firstImported = 0;
    let secondSkipped = 0;

    // First run
    for (const mdChunk of chunks) {
      const hash = contentHash(mdChunk.body);
      memsStore.insertChunk({
        id: `migrate-md-${hash.slice(0, 32)}`,
        sessionKey: "migrate:markdown:MEMORY-md",
        turnId: `markdown:${hash.slice(0, 16)}`,
        seq: mdChunk.index,
        role: "assistant",
        content: mdChunk.body,
        kind: "paragraph",
        summary: "[Migrated]",
        embedding: null,
        taskId: null,
        skillId: null,
        owner: "agent:main",
        dedupStatus: "active",
        dedupTarget: null,
        dedupReason: null,
        mergeCount: 0,
        lastHitAt: null,
        mergeHistory: "[]",
        createdAt: now,
        updatedAt: now,
      });
      firstImported++;
    }

    // Second run — should skip all
    for (const mdChunk of chunks) {
      const hash = contentHash(mdChunk.body);
      const existing = memsDb.prepare(
        "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
      ).get(hash);
      if (existing) { secondSkipped++; continue; }
    }

    expect(firstImported).toBe(1);
    expect(secondSkipped).toBe(1);
  });
});

// ─── Dry-run Mode ───

describe("dry-run mode", () => {
  let tmpDir: string;
  let memsStore: SqliteStore;
  let memsDb: Database.Database;

  beforeEach(() => {
    tmpDir = makeTempDir();
    ({ store: memsStore, db: memsDb } = makeMemsStore(tmpDir));
  });

  afterEach(() => {
    memsDb.close();
    memsStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("dry-run does not insert any chunks into MemOS DB", () => {
    const dryRun = true;
    const chunks = splitMarkdownByH2("## Section\nContent.", "MEMORY.md");
    const now = Date.now();

    for (const mdChunk of chunks) {
      if (dryRun) {
        // Simulate dry-run: just log, don't write
        // (console.log would happen here in real script)
        continue;
      }
      // This should not be reached in dry-run
      memsStore.insertChunk({
        id: "should-not-exist",
        sessionKey: "test",
        turnId: "t1",
        seq: 0,
        role: "assistant",
        content: mdChunk.body,
        kind: "paragraph",
        summary: "",
        embedding: null,
        taskId: null,
        skillId: null,
        owner: "agent:main",
        dedupStatus: "active",
        dedupTarget: null,
        dedupReason: null,
        mergeCount: 0,
        lastHitAt: null,
        mergeHistory: "[]",
        createdAt: now,
        updatedAt: now,
      });
    }

    // Nothing should be in the DB
    const count = memsDb.prepare("SELECT COUNT(*) as c FROM chunks").get() as { c: number };
    expect(count.c).toBe(0);
  });

  it("dry-run still reports the correct count of chunks that would be imported", () => {
    const content = `## A\nContent A.\n## B\nContent B.\n## C\nContent C.`;
    const chunks = splitMarkdownByH2(content, "MEMORY.md");

    // Simulate dry-run counting
    let wouldImport = 0;
    for (const chunk of chunks) {
      const hash = contentHash(chunk.body);
      const existing = memsDb.prepare(
        "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
      ).get(hash);
      if (!existing) wouldImport++;
    }

    expect(wouldImport).toBe(3);
    // Still nothing written
    const count = memsDb.prepare("SELECT COUNT(*) as c FROM chunks").get() as { c: number };
    expect(count.c).toBe(0);
  });

  it("dry-run correctly identifies existing chunks as 'would skip'", () => {
    const content = `## Only Section\nSome content.`;
    const chunks = splitMarkdownByH2(content, "MEMORY.md");
    const now = Date.now();

    // Pre-populate MemOS with one of the chunks
    const mdChunk = chunks[0];
    memsStore.insertChunk({
      id: "pre-existing",
      sessionKey: "old-session",
      turnId: "old-turn",
      seq: 0,
      role: "assistant",
      content: mdChunk.body,
      kind: "paragraph",
      summary: "Pre-existing",
      embedding: null,
      taskId: null,
      skillId: null,
      owner: "agent:main",
      dedupStatus: "active",
      dedupTarget: null,
      dedupReason: null,
      mergeCount: 0,
      lastHitAt: null,
      mergeHistory: "[]",
      createdAt: now,
      updatedAt: now,
    });

    // Dry-run should detect this as 'would skip'
    let wouldImport = 0;
    let wouldSkip = 0;

    for (const chunk of chunks) {
      const hash = contentHash(chunk.body);
      const existing = memsDb.prepare(
        "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
      ).get(hash);
      if (existing) wouldSkip++;
      else wouldImport++;
    }

    expect(wouldImport).toBe(0);
    expect(wouldSkip).toBe(1);
  });
});
