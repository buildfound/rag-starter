import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { loadEnvConfig } from "@next/env";
import type { PoolClient } from "pg";
import { chunkText } from "../lib/chunk";
import { getPool } from "../lib/db";
import { embedTexts } from "../lib/embeddings";

const EMBEDDING_BATCH_SIZE = 100;

// CLI scripts do not get Next.js environment loading automatically.
loadEnvConfig(process.cwd());

async function findFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return findFiles(fullPath);
      if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) return [fullPath];
      return [];
    }),
  );

  return files.flat().sort();
}

function titleFrom(content: string, filePath: string): string {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || path.basename(filePath, path.extname(filePath));
}

function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

async function embedInBatches(chunks: string[]): Promise<number[][]> {
  const embeddings: number[][] = [];

  for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
    const batch = chunks.slice(start, start + EMBEDDING_BATCH_SIZE);
    embeddings.push(...(await embedTexts(batch)));
  }

  return embeddings;
}

async function replaceDocument(
  client: PoolClient,
  source: string,
  title: string,
  contentHash: string,
  chunks: string[],
  embeddings: number[][],
): Promise<void> {
  if (chunks.length !== embeddings.length) {
    throw new Error(
      `Embedding count (${embeddings.length}) does not match chunk count (${chunks.length}) for ${source}`,
    );
  }

  await client.query("BEGIN");

  try {
    const document = await client.query<{ id: string }>(
      `INSERT INTO documents (source, title, content_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (source) DO UPDATE
         SET title = EXCLUDED.title,
             content_hash = EXCLUDED.content_hash
       RETURNING id`,
      [source, title, contentHash],
    );
    const documentRow = document.rows[0];
    if (!documentRow) {
      throw new Error(`Failed to upsert document record for ${source}`);
    }
    const documentId = documentRow.id;

    await client.query("DELETE FROM chunks WHERE document_id = $1", [documentId]);

    const indices = chunks.map((_, index) => index);
    const vectorStrings = embeddings.map((embedding) => `[${embedding.join(",")}]`);

    await client.query(
      `INSERT INTO chunks (document_id, chunk_index, content, embedding)
       SELECT $1, idx, chunk_content, chunk_embedding::vector
       FROM UNNEST($2::int[], $3::text[], $4::text[]) AS t(idx, chunk_content, chunk_embedding)`,
      [documentId, indices, chunks, vectorStrings],
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function main(): Promise<void> {
  const input = process.argv[2];
  if (!input) throw new Error("Usage: npm run ingest -- <folder>");

  const root = path.resolve(input);
  const files = await findFiles(root);
  if (files.length === 0) throw new Error(`No .md or .txt files found in ${root}`);

  const pool = getPool();

  try {
    for (const file of files) {
      const content = await readFile(file, "utf8");
      const chunks = chunkText(content);
      if (chunks.length === 0) continue;

      const source = path.relative(process.cwd(), file).split(path.sep).join("/");
      const contentHash = hashContent(content);

      const existing = await pool.query<{ content_hash: string | null }>(
        "SELECT content_hash FROM documents WHERE source = $1",
        [source],
      );

      if (existing.rows[0]?.content_hash === contentHash) {
        console.log(`Skipped ${source} (unchanged)`);
        continue;
      }

      const embeddings = await embedInBatches(chunks);
      const client = await pool.connect();

      try {
        await replaceDocument(
          client,
          source,
          titleFrom(content, file),
          contentHash,
          chunks,
          embeddings,
        );
      } finally {
        client.release();
      }

      console.log(`Ingested ${source} (${chunks.length} chunks)`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
