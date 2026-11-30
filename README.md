# RAG Starter

A production-ready retrieval-augmented generation starter built with Next.js, Postgres, pgvector, and OpenAI. Ingest local Markdown or text files, retrieve context with Postgres hybrid search (pgvector + full-text Reciprocal Rank Fusion), and stream answers with numbered source citations and match scores.

## Architecture

```mermaid
flowchart LR
  subgraph Ingest["Ingestion (scripts/ingest.ts)"]
    Files["Markdown & text files"] --> Hash["SHA-256 content hash"]
    Hash -->|Unchanged| Skip["Skip file"]
    Hash -->|New or changed| Chunk["Overlap chunker (1200 chars)"]
    Chunk --> EmbedBatch["OpenAI embeddings (batches of 100)"]
    EmbedBatch --> Unnest["Postgres UNNEST batch insert"]
  end

  subgraph Query["Hybrid RAG (/api/chat)"]
    User["Question (Zod validated)"] --> QEmbed["Query embedding"]
    QEmbed --> Vec["pgvector HNSW cosine search"]
    User --> Fts["tsvector GIN full-text search"]
    Vec --> RRF["SQL Reciprocal Rank Fusion + minSimilarity"]
    Fts --> RRF
    RRF --> Stream["OpenAI chat stream + x-sources header"]
  end

  Unnest --> DB[("Postgres 16 + pgvector")]
  DB --> Vec
  DB --> Fts
```

## Why this shape?

- **Postgres hybrid search:** combines `pgvector` HNSW cosine similarity with a generated `tsvector` GIN index using Reciprocal Rank Fusion (RRF) inside a single SQL query, with a configurable `minSimilarity` cutoff and automatic fallback to vector-only search on older schemas.
- **Incremental ingestion:** computes a SHA-256 `content_hash` per file to skip unchanged documents on re-ingest and batch-inserts chunks with `UNNEST` inside a transaction.
- **Validated, cancellable streaming:** `/api/chat` validates requests with Zod, propagates `request.signal` through embeddings and chat completions, and cancels the upstream OpenAI stream if the client disconnects or clicks Stop.
- **Numbered citations with similarity scores:** retrieved chunks become sources `[1]`, `[2]`, and so on. Source metadata is sent before the text stream in the `x-sources` header so the UI can display cited sources and match percentages.
- **Lean dependencies:** database access uses `pg` (with a `globalThis`-cached pool for Next.js HMR), model calls use the official `openai` SDK, validation uses `zod`, and ingestion runs with `tsx`.

## Quick start

You need Node.js 20.9 or newer, Docker, and an OpenAI API key.

```bash
docker compose up -d
cp .env.example .env.local
npm install
npm run ingest -- ./docs
npm run dev
```

Add your API key to `.env.local` before ingestion, then open [http://localhost:3000](http://localhost:3000). The included `docs/` files make the first ingestion immediately usable.

The database schema in `db/schema.sql` is applied automatically when the Postgres volume is first created. To apply schema updates to an existing local database, run the SQL migration manually or recreate the local volume (`docker compose down -v && docker compose up -d`).

## Configuration

| Variable | Purpose | Default in `.env.example` |
| --- | --- | --- |
| `DATABASE_URL` | Postgres connection string | Local Docker database |
| `OPENAI_API_KEY` | OpenAI API key | Empty |
| `OPENAI_CHAT_MODEL` | Model used to write answers | `gpt-4.1-mini` |
| `OPENAI_EMBEDDING_MODEL` | Model used for document and query vectors | `text-embedding-3-small` |

The schema fixes embeddings at 1,536 dimensions. If you switch to a model with a different dimension count, update both `db/schema.sql` and `EMBEDDING_DIMENSIONS` in `lib/embeddings.ts`.

## Ingestion and chunking

```bash
npm run ingest -- ./path/to/documents
```

The script recursively reads `.md` and `.txt` files. For each file:

1. Computes a SHA-256 digest of the file contents and compares it against `documents.content_hash`. Unchanged files are skipped without calling OpenAI.
2. Normalizes whitespace in `lib/chunk.ts` and splits text into chunks of up to 1,200 characters with roughly 200 characters of overlap, preferring paragraph breaks late in a chunk and falling back to word boundaries.
3. Requests embeddings in batches of 100 and replaces the document's chunks atomically in a Postgres transaction using a single `UNNEST` insert.

## How retrieval and `/api/chat` work

`POST /api/chat` accepts JSON validated by `chatRequestSchema`:

- `question` (required): trimmed string between 1 and 4,000 characters.
- `topK` (optional, default `5`): integer from `1` to `20`.
- `minSimilarity` (optional, default `0.2`): cosine similarity threshold from `0` to `1`.

For each question, `lib/retrieve.ts` creates a 1,536-dimensional query embedding and runs a hybrid search combining pgvector cosine distance and `websearch_to_tsquery` full-text ranking via Reciprocal Rank Fusion (`k = 60`). Retrieved chunks are numbered and passed to `gpt-4.1-mini` (configurable via `OPENAI_CHAT_MODEL`).

The response body is a plain UTF-8 text stream. Before the body, `/api/chat` sends an `x-sources` header containing base64-encoded JSON:

```bash
curl -i -N -X POST http://localhost:3000/api/chat \
  -H "content-type: application/json" \
  -d '{"question":"How does retrieval work?","topK":3,"minSimilarity":0.25}'
```

Sample output:

```text
HTTP/1.1 200 OK
content-type: text/plain; charset=utf-8
cache-control: no-store
x-sources: W3sibnVtYmVyIjoxLCJzb3VyY2UiOiJkb2NzL2hvdy1pdC13b3Jrcy5tZCIsInRpdGxlIjoiSG93IHJldHJpZXZhbCB3b3JrcyIsInNpbWlsYXJpdHkiOjAuODV9XQ==

At question time, the app embeds the question and combines pgvector cosine similarity with Postgres full-text search using Reciprocal Rank Fusion [1].
```

Decoded `x-sources` payload:

```json
[
  {
    "number": 1,
    "source": "docs/how-it-works.md",
    "title": "How retrieval works",
    "similarity": 0.85
  }
]
```

## Evaluate prompt and retrieval changes

Before changing chunk sizes, RRF weights, or system prompts in production, run automated regression checks against a labeled question set. Pair this repo with [buildfound/llm-evals-starter](https://github.com/buildfound/llm-evals-starter) to measure citation accuracy, retrieval recall, and answer regressions in CI.

## Adapt it

- Adjust chunk size and overlap in `scripts/ingest.ts` or pass options to `chunkText`.
- Tune `topK`, `minSimilarity`, or `rrfK` in `lib/retrieve.ts` and `lib/chat.ts`.
- Add tenant or metadata filters to `documents` and the CTEs in `lib/retrieve.ts`.
- Replace the local filesystem reader in `scripts/ingest.ts` while keeping content hashing and `UNNEST` batch writes.
- Add authentication and rate limiting before exposing `/api/chat` publicly.

## Checks

```bash
npm run typecheck
npm test
npm run build
```

Built by [BuildFound](https://buildfound.com). AI consulting and custom AI development. We put AI to work inside companies and build products for founders.

## License

MIT
