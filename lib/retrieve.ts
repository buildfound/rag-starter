import type { Pool, QueryResultRow } from "pg";
import { getPool } from "@/lib/db";
import { embedTexts, type EmbedOptions } from "@/lib/embeddings";

export const DEFAULT_TOP_K = 5;
export const MAX_TOP_K = 20;
export const DEFAULT_MIN_SIMILARITY = 0.2;
export const DEFAULT_RRF_K = 60;

export type RetrievedChunk = {
  source: string;
  title: string;
  content: string;
  similarity: number;
  rrfScore?: number;
};

export type RetrieveOptions = {
  topK?: number;
  minSimilarity?: number;
  rrfK?: number;
  signal?: AbortSignal;
  pool?: Pick<Pool, "query">;
  embed?: (texts: string[], options?: EmbedOptions) => Promise<number[][]>;
};

type HybridRow = QueryResultRow & {
  source: string;
  title: string;
  content: string;
  similarity: number | string;
  rrf_score?: number | string;
};

export const HYBRID_SEARCH_SQL = `WITH semantic AS (
  SELECT
    c.id,
    1 - (c.embedding <=> $1::vector) AS similarity,
    ROW_NUMBER() OVER (ORDER BY c.embedding <=> $1::vector) AS rank
  FROM chunks c
  WHERE 1 - (c.embedding <=> $1::vector) >= $3
  ORDER BY c.embedding <=> $1::vector
  LIMIT $4
),
keyword AS (
  SELECT
    c.id,
    ts_rank_cd(c.content_tsv, websearch_to_tsquery('english', $2)) AS keyword_rank,
    ROW_NUMBER() OVER (
      ORDER BY ts_rank_cd(c.content_tsv, websearch_to_tsquery('english', $2)) DESC
    ) AS rank
  FROM chunks c
  WHERE c.content_tsv @@ websearch_to_tsquery('english', $2)
  ORDER BY keyword_rank DESC
  LIMIT $4
),
fused AS (
  SELECT
    COALESCE(s.id, k.id) AS id,
    COALESCE(s.similarity, 1 - (c.embedding <=> $1::vector)) AS similarity,
    COALESCE(1.0 / ($5 + s.rank), 0.0) + COALESCE(1.0 / ($5 + k.rank), 0.0) AS rrf_score
  FROM semantic s
  FULL OUTER JOIN keyword k ON s.id = k.id
  JOIN chunks c ON c.id = COALESCE(s.id, k.id)
  WHERE COALESCE(s.similarity, 1 - (c.embedding <=> $1::vector)) >= $3
)
SELECT
  d.source,
  d.title,
  c.content,
  f.similarity,
  f.rrf_score
FROM fused f
JOIN chunks c ON c.id = f.id
JOIN documents d ON d.id = c.document_id
ORDER BY f.rrf_score DESC, f.similarity DESC
LIMIT $6`;

export const VECTOR_SEARCH_SQL = `SELECT
  d.source,
  d.title,
  c.content,
  1 - (c.embedding <=> $1::vector) AS similarity
FROM chunks c
JOIN documents d ON d.id = c.document_id
WHERE 1 - (c.embedding <=> $1::vector) >= $2
ORDER BY c.embedding <=> $1::vector
LIMIT $3`;

function isUndefinedColumnError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "42703"
  );
}

function clampTopK(topK: number | undefined): number {
  const value = topK ?? DEFAULT_TOP_K;
  if (!Number.isFinite(value)) return DEFAULT_TOP_K;
  return Math.max(1, Math.min(Math.trunc(value), MAX_TOP_K));
}

function clampMinSimilarity(minSimilarity: number | undefined): number {
  const value = minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  if (!Number.isFinite(value)) return DEFAULT_MIN_SIMILARITY;
  return Math.max(0, Math.min(value, 1));
}

function clampRrfK(rrfK: number | undefined): number {
  const value = rrfK ?? DEFAULT_RRF_K;
  if (!Number.isFinite(value)) return DEFAULT_RRF_K;
  return Math.max(1, Math.trunc(value));
}

export async function retrieve(
  question: string,
  topKOrOptions: number | RetrieveOptions = {},
): Promise<RetrievedChunk[]> {
  const options: RetrieveOptions =
    typeof topKOrOptions === "number" ? { topK: topKOrOptions } : topKOrOptions;

  options.signal?.throwIfAborted();

  const limit = clampTopK(options.topK);
  const minSimilarity = clampMinSimilarity(options.minSimilarity);
  const rrfK = clampRrfK(options.rrfK);
  const candidateLimit = Math.min(limit * 4, 50);

  const embedFn = options.embed ?? embedTexts;
  const [embedding] = await embedFn([question], { signal: options.signal });
  if (!embedding || embedding.length === 0) {
    throw new Error("Embedding provider returned no vector for the query.");
  }

  options.signal?.throwIfAborted();

  const vector = `[${embedding.join(",")}]`;
  const pool = options.pool ?? getPool();

  let rows: HybridRow[];
  try {
    const result = await pool.query<HybridRow>(HYBRID_SEARCH_SQL, [
      vector,
      question,
      minSimilarity,
      candidateLimit,
      rrfK,
      limit,
    ]);
    rows = result.rows;
  } catch (error) {
    // Gracefully fall back to vector-only search on databases created before content_tsv existed.
    if (!isUndefinedColumnError(error)) throw error;
    const fallback = await pool.query<HybridRow>(VECTOR_SEARCH_SQL, [
      vector,
      minSimilarity,
      limit,
    ]);
    rows = fallback.rows;
  }

  options.signal?.throwIfAborted();

  return rows
    .map((row): RetrievedChunk => {
      const chunk: RetrievedChunk = {
        source: row.source,
        title: row.title,
        content: row.content,
        similarity: Number(row.similarity),
      };
      if (row.rrf_score !== undefined) {
        chunk.rrfScore = Number(row.rrf_score);
      }
      return chunk;
    })
    .filter((row) => row.similarity >= minSimilarity);
}
