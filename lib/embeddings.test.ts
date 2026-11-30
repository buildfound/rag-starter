import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_EMBEDDING_MODEL,
  EMBEDDING_DIMENSIONS,
  embedTexts,
  type EmbedOptions,
} from "./embeddings";

test("embedTexts returns empty array without calling OpenAI when input is empty", async () => {
  let called = false;
  const client: EmbedOptions["client"] = {
    embeddings: {
      create: async () => {
        called = true;
        throw new Error("should not be called");
      },
    } as unknown as NonNullable<EmbedOptions["client"]>["embeddings"],
  };

  assert.deepEqual(await embedTexts([], { client }), []);
  assert.equal(called, false);
});

test("embedTexts sorts returned embeddings by index and forwards model, dimensions, and signal", async () => {
  const controller = new AbortController();
  let capturedParams: unknown;
  let capturedRequestOptions: unknown;

  const client: EmbedOptions["client"] = {
    embeddings: {
      create: async (params: unknown, requestOptions?: unknown) => {
        capturedParams = params;
        capturedRequestOptions = requestOptions;
        return {
          data: [
            { index: 1, embedding: [0.4, 0.5] },
            { index: 0, embedding: [0.1, 0.2] },
          ],
        };
      },
    } as unknown as NonNullable<EmbedOptions["client"]>["embeddings"],
  };

  const vectors = await embedTexts(["first", "second"], {
    client,
    signal: controller.signal,
  });

  assert.deepEqual(vectors, [
    [0.1, 0.2],
    [0.4, 0.5],
  ]);
  assert.deepEqual(capturedParams, {
    model: process.env.OPENAI_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL,
    input: ["first", "second"],
    dimensions: EMBEDDING_DIMENSIONS,
  });
  assert.deepEqual(capturedRequestOptions, { signal: controller.signal });
});

test("embedTexts throws immediately if signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort(new DOMException("Aborted", "AbortError"));

  let called = false;
  const client: EmbedOptions["client"] = {
    embeddings: {
      create: async () => {
        called = true;
        return { data: [] };
      },
    } as unknown as NonNullable<EmbedOptions["client"]>["embeddings"],
  };

  await assert.rejects(
    () => embedTexts(["hello"], { client, signal: controller.signal }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(called, false);
});
