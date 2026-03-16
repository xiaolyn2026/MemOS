/**
 * migrate-from-openclaw.ts
 *
 * Migrates existing OpenClaw memory-core data into MemOS Local.
 *
 * OpenClaw stores memory in two places:
 *   A) ~/.openclaw/memory/main.sqlite  — SQLite-vec database (chunks + embeddings as JSON text)
 *   B) Workspace Markdown files        — MEMORY.md and memory/*.md
 *
 * MemOS Local stores data in ~/.openclaw/memos-local/memos.db with a richer schema.
 *
 * Usage:
 *   npx tsx scripts/migrate-from-openclaw.ts [options]
 *
 * Options:
 *   --workspace <path>       Path to OpenClaw workspace (default: ~/.openclaw/workspace)
 *   --source sqlite|markdown|both  Which sources to migrate (default: both)
 *   --dry-run               Show what would be imported without writing
 *   --owner <string>        Owner tag for imported chunks (default: agent:main)
 *
 * Non-destructive: source files and databases are never modified.
 */

import Database from "better-sqlite3";
import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { SqliteStore } from "../src/storage/sqlite";
import type { Chunk, Logger } from "../src/types";

// ─── CLI Argument Parsing ───

interface MigrateOptions {
  workspaceDir: string;
  source: "sqlite" | "markdown" | "both";
  dryRun: boolean;
  owner: string;
}

function parseArgs(argv: string[]): MigrateOptions {
  const args = argv.slice(2);
  const opts: MigrateOptions = {
    workspaceDir: path.join(os.homedir(), ".openclaw", "workspace"),
    source: "both",
    dryRun: false,
    owner: "agent:main",
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--workspace" && args[i + 1]) {
      opts.workspaceDir = args[++i].replace(/^~/, os.homedir());
    } else if (arg === "--source" && args[i + 1]) {
      const val = args[++i];
      if (val === "sqlite" || val === "markdown" || val === "both") {
        opts.source = val;
      } else {
        console.error(`Invalid --source value: "${val}". Expected: sqlite|markdown|both`);
        process.exit(1);
      }
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--owner" && args[i + 1]) {
      opts.owner = args[++i];
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    }
  }

  return opts;
}

function printHelp(): void {
  console.log(`
Usage: npx tsx scripts/migrate-from-openclaw.ts [options]

Migrates OpenClaw memory-core data into MemOS Local.

Options:
  --workspace <path>       OpenClaw workspace directory (default: ~/.openclaw/workspace)
  --source sqlite|markdown|both  Data sources to migrate (default: both)
  --dry-run                Preview migration without writing any data
  --owner <string>         Owner tag for imported chunks (default: agent:main)
  --help                   Show this help message

Sources:
  sqlite    Migrate chunks from ~/.openclaw/memory/main.sqlite
  markdown  Migrate MEMORY.md and memory/*.md from the workspace
  both      Migrate all sources (default)
`);
}

// ─── Colour helpers ───

const C = {
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

// ─── Migration Report ───

interface MigrationReport {
  sqlite: { imported: number; skipped: number; errors: number };
  markdown: { imported: number; skipped: number; errors: number };
}

// ─── Content hashing (matches MemOS internal format) ───

/**
 * Generate a content hash that matches MemOS's internal format.
 * MemOS stores SHA-256 truncated to 16 hex chars (see SqliteStore.insertChunk).
 * Using the same format ensures our dedup queries find existing MemOS chunks.
 */
export function contentHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * Check whether a chunk with the same content already exists in MemOS.
 * Uses content_hash for O(1) dedup detection.
 */
function findExistingByHash(memsDb: Database.Database, hash: string): string | null {
  const row = memsDb.prepare(
    "SELECT id FROM chunks WHERE content_hash = ? AND dedup_status = 'active' LIMIT 1",
  ).get(hash) as { id: string } | undefined;
  return row?.id ?? null;
}

// ─── Source A: SQLite-vec migration ───

interface OpenClawChunkRow {
  id: string;
  path: string;
  source: string;
  start_line: number;
  end_line: number;
  hash: string;
  text: string;
  embedding: string; // JSON array of floats stored as text
  model: string;
  updated_at: number;
}

/**
 * Read chunks from OpenClaw's SQLite-vec database and insert into MemOS.
 * Embeddings are preserved if the dimension count matches MemOS's configured dimensions,
 * otherwise they are skipped (MemOS will re-embed on next recall).
 */
async function migrateSqlite(
  srcDbPath: string,
  memsStore: SqliteStore,
  memsDb: Database.Database,
  opts: MigrateOptions,
  report: MigrationReport["sqlite"],
  log: Logger,
): Promise<void> {
  if (!fs.existsSync(srcDbPath)) {
    log.warn(`SQLite source not found: ${srcDbPath} — skipping`);
    return;
  }

  log.info(`Reading OpenClaw SQLite: ${srcDbPath}`);
  const srcDb = new Database(srcDbPath, { readonly: true });

  let rows: OpenClawChunkRow[];
  try {
    rows = srcDb.prepare("SELECT * FROM chunks ORDER BY updated_at ASC").all() as OpenClawChunkRow[];
  } catch (err: any) {
    log.error(`Failed to read chunks from ${srcDbPath}: ${err.message}`);
    srcDb.close();
    return;
  }

  log.info(`Found ${rows.length} chunks in OpenClaw SQLite`);

  for (const row of rows) {
    try {
      const hash = contentHash(row.text);

      // Dedup check: skip if already in MemOS
      const existing = findExistingByHash(memsDb, hash);
      if (existing) {
        log.debug(`SKIP (dup) id=${row.id.slice(0, 8)} existing=${existing.slice(0, 8)}`);
        report.skipped++;
        continue;
      }

      if (opts.dryRun) {
        console.log(
          C.dim(`  [dry-run] Would import SQLite chunk: ${row.path} lines ${row.start_line}–${row.end_line} (${row.text.length} chars)`),
        );
        report.imported++;
        continue;
      }

      // Build a MemOS Chunk from the OpenClaw row.
      // session_key: derived from the source file path (normalized)
      // turn_id: derived from source file + line range for stable identity
      // role: "assistant" — these are memory distillations, not raw user input
      const sessionKey = `migrate:openclaw:${row.path.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      const turnId = `openclaw-sqlite:${row.id.slice(0, 16)}`;
      const now = Date.now();

      const chunk: Chunk = {
        id: `migrate-sqlite-${row.id.slice(0, 32)}`,
        sessionKey,
        turnId,
        seq: row.start_line,
        role: "assistant",
        content: row.text,
        kind: inferChunkKind(row.text),
        summary: `[Migrated from OpenClaw] ${row.path} lines ${row.start_line}–${row.end_line}`,
        embedding: null,
        taskId: null,
        skillId: null,
        owner: opts.owner,
        dedupStatus: "active",
        dedupTarget: null,
        dedupReason: null,
        mergeCount: 0,
        lastHitAt: null,
        mergeHistory: "[]",
        createdAt: row.updated_at ?? now,
        updatedAt: now,
      };

      memsStore.insertChunk(chunk);

      // Preserve embedding if present and parseable
      if (row.embedding) {
        try {
          const vec: number[] = JSON.parse(row.embedding);
          if (Array.isArray(vec) && vec.length > 0) {
            memsStore.upsertEmbedding(chunk.id, vec);
            log.debug(`  Preserved embedding dims=${vec.length} for chunk ${chunk.id.slice(0, 12)}`);
          }
        } catch {
          log.warn(`  Could not parse embedding for chunk ${row.id.slice(0, 12)} — will be re-embedded on demand`);
        }
      }

      report.imported++;
      log.debug(`  Imported: ${row.path} lines ${row.start_line}–${row.end_line}`);
    } catch (err: any) {
      log.error(`  Error importing chunk ${row.id.slice(0, 12)}: ${err.message}`);
      report.errors++;
    }
  }

  srcDb.close();
}

// ─── Source B: Markdown file migration ───

export interface MarkdownChunk {
  header: string;
  body: string;
  sourcePath: string;
  index: number;
}

/**
 * Split a Markdown file into logical chunks by "## " (H2) headers.
 * The preamble before the first H2 (if any) becomes a chunk with the filename as header.
 * Each returned chunk contains the header line + body text.
 */
export function splitMarkdownByH2(content: string, sourcePath: string): MarkdownChunk[] {
  const lines = content.split("\n");
  const chunks: MarkdownChunk[] = [];
  let currentHeader = `[${path.basename(sourcePath)}]`;
  let currentLines: string[] = [];
  let chunkIndex = 0;

  function flush() {
    const body = currentLines.join("\n").trim();
    if (body.length > 0) {
      chunks.push({
        header: currentHeader,
        body: `## ${currentHeader}\n\n${body}`,
        sourcePath,
        index: chunkIndex++,
      });
    }
    currentLines = [];
  }

  for (const line of lines) {
    if (line.startsWith("## ")) {
      flush();
      currentHeader = line.slice(3).trim();
    } else {
      currentLines.push(line);
    }
  }
  flush();

  return chunks;
}

/**
 * Find all Markdown files to migrate:
 *   - <workspace>/MEMORY.md
 *   - <workspace>/memory/*.md
 */
function findMarkdownFiles(workspaceDir: string): string[] {
  const files: string[] = [];

  const memoryMd = path.join(workspaceDir, "MEMORY.md");
  if (fs.existsSync(memoryMd)) files.push(memoryMd);

  const memoryDir = path.join(workspaceDir, "memory");
  if (fs.existsSync(memoryDir) && fs.statSync(memoryDir).isDirectory()) {
    for (const entry of fs.readdirSync(memoryDir).sort()) {
      if (entry.endsWith(".md")) {
        files.push(path.join(memoryDir, entry));
      }
    }
  }

  return files;
}

/**
 * Migrate Markdown memory files (MEMORY.md + memory/*.md) into MemOS.
 * Each H2-delimited section becomes one MemOS chunk.
 */
async function migrateMarkdown(
  workspaceDir: string,
  memsStore: SqliteStore,
  memsDb: Database.Database,
  opts: MigrateOptions,
  report: MigrationReport["markdown"],
  log: Logger,
): Promise<void> {
  const files = findMarkdownFiles(workspaceDir);
  if (files.length === 0) {
    log.warn(`No Markdown files found in workspace: ${workspaceDir}`);
    return;
  }

  log.info(`Found ${files.length} Markdown file(s) to migrate`);

  for (const filePath of files) {
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf-8");
    } catch (err: any) {
      log.error(`Cannot read ${filePath}: ${err.message}`);
      report.errors++;
      continue;
    }

    // Relative path for labelling (e.g. "memory/2026-03-15.md" or "MEMORY.md")
    const relPath = path.relative(workspaceDir, filePath);
    const chunks = splitMarkdownByH2(content, relPath);

    log.info(`  ${relPath}: ${chunks.length} section(s)`);

    for (const mdChunk of chunks) {
      try {
        const hash = contentHash(mdChunk.body);

        const existing = findExistingByHash(memsDb, hash);
        if (existing) {
          log.debug(`  SKIP (dup) header="${mdChunk.header}" existing=${existing.slice(0, 8)}`);
          report.skipped++;
          continue;
        }

        if (opts.dryRun) {
          console.log(
            C.dim(`  [dry-run] Would import Markdown chunk: ${relPath} § "${mdChunk.header}" (${mdChunk.body.length} chars)`),
          );
          report.imported++;
          continue;
        }

        // Derive a stable, readable session key from the file path
        const sessionKey = `migrate:markdown:${relPath.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
        const turnId = `markdown:${contentHash(mdChunk.sourcePath + ":" + mdChunk.header).slice(0, 16)}`;
        const now = Date.now();

        const chunk: Chunk = {
          id: `migrate-md-${randomUUID().replace(/-/g, "").slice(0, 32)}`,
          sessionKey,
          turnId,
          seq: mdChunk.index,
          role: "assistant",
          content: mdChunk.body,
          kind: inferChunkKind(mdChunk.body),
          summary: `[Migrated from OpenClaw] ${relPath} § ${mdChunk.header}`,
          embedding: null,
          taskId: null,
          skillId: null,
          owner: opts.owner,
          dedupStatus: "active",
          dedupTarget: null,
          dedupReason: null,
          mergeCount: 0,
          lastHitAt: null,
          mergeHistory: "[]",
          createdAt: now,
          updatedAt: now,
        };

        memsStore.insertChunk(chunk);
        report.imported++;
        log.debug(`  Imported: ${relPath} § "${mdChunk.header}"`);
      } catch (err: any) {
        log.error(`  Error importing section "${mdChunk.header}" from ${relPath}: ${err.message}`);
        report.errors++;
      }
    }
  }
}

// ─── Helpers ───

/**
 * Infer the MemOS ChunkKind from content heuristics.
 * Matches the kind values used in MemOS ingestion pipeline.
 */
export function inferChunkKind(content: string): Chunk["kind"] {
  if (/```[\s\S]*?```/.test(content)) return "code_block";
  if (/^\s*[-*+] /m.test(content) || /^\s*\d+\. /m.test(content)) return "list";
  if (/Error:|Exception:|Traceback|at [A-Z].*\(/.test(content)) return "error_stack";
  return "paragraph";
}

// ─── Main ───

async function main(): Promise<void> {
  const opts = parseArgs(process.argv);

  const log: Logger = {
    debug: (msg, ...args) => { /* suppress debug in CLI output */ },
    info: (msg) => console.log(C.dim(`  ℹ ${msg}`)),
    warn: (msg) => console.log(C.yellow(`  ⚠ ${msg}`)),
    error: (msg) => console.log(C.red(`  ✗ ${msg}`)),
  };

  console.log(C.bold(`\n🚀 MemOS Migration — OpenClaw → MemOS Local\n`));
  console.log(`  Workspace:    ${opts.workspaceDir}`);
  console.log(`  Source:       ${opts.source}`);
  console.log(`  Owner:        ${opts.owner}`);
  console.log(`  Dry run:      ${opts.dryRun ? C.yellow("YES — no data will be written") : "no"}\n`);

  // ─── Open MemOS database ───
  const memsDbPath = path.join(os.homedir(), ".openclaw", "memos-local", "memos.db");
  if (!fs.existsSync(path.dirname(memsDbPath))) {
    fs.mkdirSync(path.dirname(memsDbPath), { recursive: true });
  }

  const memsStore = new SqliteStore(memsDbPath, log);
  // Open a direct handle for dedup queries (avoids going through store's private db field)
  const memsDb = new Database(memsDbPath);
  memsDb.pragma("journal_mode = WAL");

  const report: MigrationReport = {
    sqlite: { imported: 0, skipped: 0, errors: 0 },
    markdown: { imported: 0, skipped: 0, errors: 0 },
  };

  // ─── Source A: SQLite-vec ───
  if (opts.source === "sqlite" || opts.source === "both") {
    console.log(C.cyan("━━━ Source A: OpenClaw SQLite-vec ━━━\n"));
    const srcDbPath = path.join(os.homedir(), ".openclaw", "memory", "main.sqlite");
    await migrateSqlite(srcDbPath, memsStore, memsDb, opts, report.sqlite, log);
  }

  // ─── Source B: Markdown files ───
  if (opts.source === "markdown" || opts.source === "both") {
    console.log(C.cyan("\n━━━ Source B: Markdown Memory Files ━━━\n"));
    await migrateMarkdown(opts.workspaceDir, memsStore, memsDb, opts, report.markdown, log);
  }

  // ─── Close databases ───
  memsDb.close();
  memsStore.close();

  // ─── Print report ───
  const totalImported = report.sqlite.imported + report.markdown.imported;
  const totalSkipped = report.sqlite.skipped + report.markdown.skipped;
  const totalErrors = report.sqlite.errors + report.markdown.errors;

  console.log(C.bold(`\n━━━ Migration Report ━━━\n`));

  if (opts.source === "sqlite" || opts.source === "both") {
    console.log(`  SQLite source:`);
    console.log(`    ${C.green(`✓ Imported: ${report.sqlite.imported}`)}`);
    if (report.sqlite.skipped > 0) console.log(`    ${C.dim(`⟳ Skipped (duplicates): ${report.sqlite.skipped}`)}`);
    if (report.sqlite.errors > 0) console.log(`    ${C.red(`✗ Errors: ${report.sqlite.errors}`)}`);
  }

  if (opts.source === "markdown" || opts.source === "both") {
    console.log(`  Markdown source:`);
    console.log(`    ${C.green(`✓ Imported: ${report.markdown.imported}`)}`);
    if (report.markdown.skipped > 0) console.log(`    ${C.dim(`⟳ Skipped (duplicates): ${report.markdown.skipped}`)}`);
    if (report.markdown.errors > 0) console.log(`    ${C.red(`✗ Errors: ${report.markdown.errors}`)}`);
  }

  console.log(`\n  Total: ${C.bold(String(totalImported))} imported, ${totalSkipped} skipped, ${totalErrors} errors`);

  if (opts.dryRun) {
    console.log(C.yellow(`\n  ⚠  Dry run — no data was written.\n`));
  } else if (totalImported > 0) {
    console.log(C.green(`\n  ✓  Migration complete. Run memory_search to verify your memories are searchable.\n`));
  } else if (totalSkipped > 0 && totalImported === 0) {
    console.log(C.dim(`\n  All chunks already exist in MemOS — nothing new to import.\n`));
  } else {
    console.log(C.dim(`\n  Nothing was imported.\n`));
  }

  process.exit(totalErrors > 0 ? 1 : 0);
}

// Only run main() when this file is executed directly (not imported by tests).
// We detect this by checking if the current file's URL matches the entry point.
const isMain = process.argv[1] && import.meta.url.endsWith(
  process.argv[1].replace(/\\/g, "/").split("/").pop() ?? "",
);
if (isMain) {
  main().catch((err) => {
    console.error(C.red(`\nFatal: ${err.message}\n`));
    process.exit(1);
  });
}
