import assert from "node:assert/strict";
import { test } from "node:test";
import { randomWords, WORDS } from "../src/words.ts";

test("the word list holds short lowercase words, each once", () => {
  assert.equal(WORDS.length, 1295);
  assert.equal(new Set(WORDS).size, WORDS.length);
  for (const word of WORDS) assert.match(word, /^[a-z]{3,5}$/);
});

test("draws as many words as asked for, all from the list", () => {
  assert.deepEqual(randomWords(0), []);
  const words = randomWords(100);
  assert.equal(words.length, 100);
  assert.ok(words.every((word) => WORDS.includes(word)));
  // Two draws of 100 words match with negligible probability.
  assert.notDeepEqual(randomWords(100), words);
});
