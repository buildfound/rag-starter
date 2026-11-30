import assert from "node:assert/strict";
import test from "node:test";
import { chunkText } from "./chunk";

test("returns an empty list for blank input", () => {
  assert.deepEqual(chunkText("  \n\n "), []);
});

test("keeps short text in one normalized chunk", () => {
  assert.deepEqual(chunkText("First paragraph.\n\n\nSecond paragraph."), [
    "First paragraph.\n\nSecond paragraph.",
  ]);
});

test("splits long text into bounded, overlapping chunks", () => {
  const text = Array.from({ length: 40 }, (_, index) => `word${index}`).join(" ");
  const chunks = chunkText(text, { maxChars: 80, overlapChars: 20 });

  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 80));

  for (let index = 0; index < chunks.length - 1; index += 1) {
    const current = chunks[index];
    const next = chunks[index + 1];
    assert.ok(current && next);

    const currentWords = current.split(" ");
    const nextWords = next.split(" ");
    let overlapWords = 0;

    for (let size = Math.min(currentWords.length, nextWords.length); size >= 1; size -= 1) {
      const suffix = currentWords.slice(-size).join(" ");
      const prefix = nextWords.slice(0, size).join(" ");
      if (suffix === prefix) {
        overlapWords = size;
        break;
      }
    }

    assert.ok(
      overlapWords >= 1,
      `Expected chunk ${index + 1} (${next}) to start with overlapping text from chunk ${index} (${current})`,
    );
    assert.ok(
      overlapWords < currentWords.length,
      `Expected chunk ${index + 1} to advance past chunk ${index}`,
    );
  }
});

test("validates chunk options", () => {
  assert.throws(() => chunkText("text", { maxChars: 10, overlapChars: 10 }));
  assert.throws(() => chunkText("text", { maxChars: 0, overlapChars: 0 }));
  assert.throws(() => chunkText("text", { maxChars: 10, overlapChars: -1 }));
});
