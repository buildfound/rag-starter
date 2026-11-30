import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MIN_SIMILARITY,
  DEFAULT_RRF_K,
  HYBRID_SEARCH_SQL,
  VECTOR_SEARCH_SQL,
  retrieve,
  type RetrieveOptions,
} from "./retrieve";

test("retrieve runs hybrid RRF SQL with clamped params and parses numeric scores", async () => {
  let capturedSql = "";
  let capturedParams: unknown[] = [];

  const pool: NonNullable<RetrieveOptions["pool"]> = {
    query: (async (sql: string, params?: unknown[]) => {
      capturedSql = sql;
      capturedParams = params ?? [];
      return {
        rows: [
          {
            source: "docs/how-it-works.md",
            title: "How retrieval works",
            content: "Hybrid search combines pgvector and tsvector.",
            similarity: "0.84",
            rrf_score: "0.0327",
          },
          {
            source: "docs/low.md",
            title: "Low match",
            content: "Filtered out by minSimilarity check.",
            similarity: "0.15",
            rrf_score: "0.016",
          },
        ],
      };
    }) as unknown as NonNullable<RetrieveOptions["pool"]>["query"],
  };

  const results = await retrieve("how does hybrid search work?", {
    topK: 99,
    minSimilarity: 0.35,
    pool,
    embed: async () => [[0.1, 0.2, 0.3]],
  });

  assert.equal(capturedSql, HYBRID_SEARCH_SQL);
  assert.deepEqual(capturedParams, [
    "[0.1,0.2,0.3]",
    "how does hybrid search work?",
    0.35,
    50,
    DEFAULT_RRF_K,
    20,
  ]);
  assert.deepEqual(results, [
    {
      source: "docs/how-it-works.md",
      title: "How retrieval works",
      content: "Hybrid search combines pgvector and tsvector.",
      similarity: 0.84,
      rrfScore: 0.0327,
    },
  ]);
});

test("retrieve supports numeric topK shorthand and default thresholds", async () => {
  let capturedParams: unknown[] = [];
  const pool: NonNullable<RetrieveOptions["pool"]> = {
    query: (async (_sql: string, params?: unknown[]) => {
      capturedParams = params ?? [];
      return { rows: [] };
    }) as unknown as NonNullable<RetrieveOptions["pool"]>["query"],
  };

  await retrieve("pgvector", {
    topK: 0,
    pool,
    embed: async () => [[0.5, 0.5]],
  });

  assert.deepEqual(capturedParams, [
    "[0.5,0.5]",
    "pgvector",
    DEFAULT_MIN_SIMILARITY,
    4,
    DEFAULT_RRF_K,
    1,
  ]);
});

test("retrieve falls back to vector-only search when content_tsv column is missing", async () => {
  const executedSql: string[] = [];
  const executedParams: unknown[][] = [];

  const pool: NonNullable<RetrieveOptions["pool"]> = {
    query: (async (sql: string, params?: unknown[]) => {
      executedSql.push(sql);
      executedParams.push(params ?? []);
      if (executedSql.length === 1) {
        const error = new Error('column c.content_tsv does not exist') as Error & { code?: string };
        error.code = "42703";
        throw error;
      }
      return {
        rows: [
          {
            source: "docs/getting-started.md",
            title: "Getting started",
            content: "Start Postgres with docker compose.",
            similarity: "0.78",
          },
        ],
      };
    }) as unknown as NonNullable<RetrieveOptions["pool"]>["query"],
  };

  const results = await retrieve("docker compose", {
    topK: 3,
    minSimilarity: 0.25,
    pool,
    embed: async () => [[0.25, 0.75]],
  });

  assert.deepEqual(executedSql, [HYBRID_SEARCH_SQL, VECTOR_SEARCH_SQL]);
  assert.deepEqual(executedParams[1], ["[0.25,0.75]", 0.25, 3]);
  assert.deepEqual(results, [
    {
      source: "docs/getting-started.md",
      title: "Getting started",
      content: "Start Postgres with docker compose.",
      similarity: 0.78,
    },
  ]);
});

test("retrieve rethrows unexpected database errors", async () => {
  const pool: NonNullable<RetrieveOptions["pool"]> = {
    query: (async () => {
      const error = new Error("connection refused") as Error & { code?: string };
      error.code = "ECONNREFUSED";
      throw error;
    }) as unknown as NonNullable<RetrieveOptions["pool"]>["query"],
  };

  await assert.rejects(
    () =>
      retrieve("test", {
        pool,
        embed: async () => [[0.1, 0.2]],
      }),
    /connection refused/,
  );
});

test("retrieve forwards AbortSignal to embedder and aborts before querying DB", async () => {
  const controller = new AbortController();
  let queryCalled = false;
  let receivedSignal: AbortSignal | undefined;

  const pool: NonNullable<RetrieveOptions["pool"]> = {
    query: (async () => {
      queryCalled = true;
      return { rows: [] };
    }) as unknown as NonNullable<RetrieveOptions["pool"]>["query"],
  };

  await assert.rejects(
    () =>
      retrieve("abort me", {
        signal: controller.signal,
        pool,
        embed: async (_texts, options) => {
          receivedSignal = options?.signal;
          controller.abort(new DOMException("Cancelled", "AbortError"));
          return [[0.1, 0.2]];
        },
      }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );

  assert.equal(receivedSignal, controller.signal);
  assert.equal(queryCalled, false);
});
