import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_CHAT_MODEL,
  createChatPostHandler,
  type ChatCompletionsCreator,
  type ChatStreamEvent,
} from "./chat";
import type { RetrievedChunk, RetrieveOptions } from "./retrieve";

function decodeSourcesHeader(header: string | null): unknown {
  assert.ok(header, "Expected x-sources header");
  return JSON.parse(Buffer.from(header, "base64").toString("utf8"));
}

test("POST rejects invalid JSON with 400", async () => {
  const POST = createChatPostHandler();
  const response = await POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    }),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Request body must be valid JSON." });
});

test("POST validates question, topK, and minSimilarity with Zod", async () => {
  const POST = createChatPostHandler();
  const invalidPayloads = [
    {},
    { question: "   " },
    { question: "a".repeat(4_001) },
    { question: "valid", topK: 0 },
    { question: "valid", topK: 21 },
    { question: "valid", topK: 2.5 },
    { question: "valid", minSimilarity: -0.1 },
    { question: "valid", minSimilarity: 1.5 },
  ];

  for (const payload of invalidPayloads) {
    const response = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
    assert.equal(response.status, 400, `Expected 400 for payload ${JSON.stringify(payload)}`);
    const body = (await response.json()) as { error?: string };
    assert.ok(typeof body.error === "string" && body.error.length > 0);
  }
});

test("POST streams completion text, encodes x-sources, and uses gpt-4.1-mini by default", async () => {
  let capturedRetrieveOptions: RetrieveOptions | undefined;
  let capturedModel = "";
  let capturedOpenAiSignal: AbortSignal | undefined;

  const chunks: RetrievedChunk[] = [
    {
      source: "docs/how-it-works.md",
      title: "How retrieval works",
      content: "Postgres hybrid search uses pgvector and tsvector.",
      similarity: 0.87,
    },
  ];

  const fakeClient: ChatCompletionsCreator = {
    chat: {
      completions: {
        create: async (params, options) => {
          capturedModel = params.model;
          capturedOpenAiSignal = options?.signal;
          async function* generate(): AsyncGenerator<ChatStreamEvent> {
            yield { choices: [{ delta: { content: "Hybrid search " } }] };
            yield { choices: [{ delta: { content: "uses pgvector [1]." } }] };
          }
          return generate();
        },
      },
    },
  };

  const originalEnvModel = process.env.OPENAI_CHAT_MODEL;
  delete process.env.OPENAI_CHAT_MODEL;

  try {
    const POST = createChatPostHandler({
      retrieve: async (_question, options) => {
        capturedRetrieveOptions = options;
        return chunks;
      },
      getOpenAIClient: () => fakeClient,
    });

    const response = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          question: "How does retrieval work?",
          topK: 3,
          minSimilarity: 0.4,
        }),
      }),
    );

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(decodeSourcesHeader(response.headers.get("x-sources")), [
      {
        number: 1,
        source: "docs/how-it-works.md",
        title: "How retrieval works",
        similarity: 0.87,
      },
    ]);

    const body = await response.text();
    assert.equal(body, "Hybrid search uses pgvector [1].");
    assert.equal(capturedModel, DEFAULT_CHAT_MODEL);
    assert.equal(capturedRetrieveOptions?.topK, 3);
    assert.equal(capturedRetrieveOptions?.minSimilarity, 0.4);
    assert.ok(capturedRetrieveOptions?.signal instanceof AbortSignal);
    assert.equal(capturedOpenAiSignal, capturedRetrieveOptions?.signal);
  } finally {
    if (originalEnvModel !== undefined) {
      process.env.OPENAI_CHAT_MODEL = originalEnvModel;
    }
  }
});

test("POST aborts upstream OpenAI signal when ReadableStream is cancelled", async () => {
  let upstreamSignal: AbortSignal | undefined;

  const fakeClient: ChatCompletionsCreator = {
    chat: {
      completions: {
        create: async (_params, options) => {
          upstreamSignal = options?.signal;
          async function* generate(): AsyncGenerator<ChatStreamEvent> {
            yield { choices: [{ delta: { content: "First chunk" } }] };
            await new Promise<void>((resolve) => {
              options?.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          return generate();
        },
      },
    },
  };

  const POST = createChatPostHandler({
    retrieve: async () => [],
    getOpenAIClient: () => fakeClient,
  });

  const response = await POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "Stream until cancelled" }),
    }),
  );

  assert.equal(response.status, 200);
  const reader = response.body?.getReader();
  assert.ok(reader);

  const first = await reader.read();
  assert.equal(first.done, false);
  assert.equal(new TextDecoder().decode(first.value), "First chunk");
  assert.equal(upstreamSignal?.aborted, false);

  await reader.cancel();
  assert.equal(upstreamSignal?.aborted, true);
});

test("POST returns 499 when request signal is already aborted", async () => {
  let retrieveCalled = false;
  const POST = createChatPostHandler({
    retrieve: async () => {
      retrieveCalled = true;
      return [];
    },
  });

  const controller = new AbortController();
  controller.abort();

  const response = await POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "Cancelled request" }),
      signal: controller.signal,
    }),
  );

  assert.equal(response.status, 499);
  assert.equal(retrieveCalled, false);
});

test("POST returns 500 JSON when retrieval throws an unexpected error", async () => {
  const originalConsoleError = console.error;
  console.error = () => {};

  try {
    const POST = createChatPostHandler({
      retrieve: async () => {
        throw new Error("database down");
      },
    });

    const response = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "Will this fail?" }),
      }),
    );

    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Unable to answer the question." });
  } finally {
    console.error = originalConsoleError;
  }
});
