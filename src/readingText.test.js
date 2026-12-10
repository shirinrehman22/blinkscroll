import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseReadingText } from "./readingText.js";

const chapter = readFileSync(new URL("../public/reading/alice-in-wonderland.txt", import.meta.url), "utf8");

test("local chapter renders in readable groups without losing words or punctuation", () => {
  const paragraphs = parseReadingText(chapter);
  assert.equal(paragraphs.length, 25);
  assert.equal(paragraphs.length, chapter.trim().split(/\n\s*\n/).length);
  assert.ok(paragraphs[0].startsWith("Alice was beginning to get very tired"));
  assert.ok(paragraphs[1].startsWith("So she was considering in her own mind"));
  assert.ok(paragraphs.some((paragraph) => paragraph.includes("'without pictures or conversation?'")));
  assert.ok(paragraphs.at(-1).startsWith("So she set to work"));
  assert.ok(!chapter.includes("CHAPTER II."));
  assert.equal(paragraphs.join("").replace(/\s/g, ""), chapter.replace(/\s/g, ""));
});

test("blank-line paragraph breaks are preserved and empty text is rejected", () => {
  assert.deepEqual(parseReadingText("First line\r\nsecond line\r\n\r\nNew paragraph."),
    ["First line second line", "New paragraph."]);
  assert.deepEqual(parseReadingText(" \n\t"), []);
});
