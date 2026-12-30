import { matchWords, needsReview } from "../web/review.js";
import assert from "node:assert/strict";
const en = {
  lang: "en",
  segments: [
    { id: 1, text: "I can’t swim. Can I try?" },
    { id: 2, text: "Try again." },
  ],
  focus: [{ segment: 1, quote: "I try" }],
};
const hits = (c, s, ...words) =>
  matchWords(c, {
    scope: s,
    data: {
      words: words.map((text) => (typeof text === "string" ? { text } : text)),
    },
  }).map((r) => r.hit);
assert.deepEqual(
  hits(en, "p1", "I", "can't", "swim", "can", "i", "try").map((h) => h.offset),
  [0, 2, 8, 14, 18, 20],
);
assert.equal(hits(en, "p1", "can")[0].sentence.text, "Can I try?");
assert.equal(hits(en, "all", "try")[0], null);
assert.equal(hits(en, "s1", "i")[0].offset, 18);
assert.equal(hits(en, "p1", { text: "can", issue: "增读" })[0], undefined);
const zh = { lang: "zh", segments: [{ id: 1, text: "我看。你看！" }] };
assert.equal(
  hits(zh, "all", "我", "看", "你", "看")[3].sentence.text,
  "你看！",
);
assert.equal(needsReview({ score: null }, 85), false);
assert.equal(needsReview({ score: 84.999 }, 85), true);
console.log(
  "Scope, repetitions, apostrophes, insertions, Mandarin and raw thresholds OK",
);
import { matchSentences } from "../web/review.js";
const sections = matchSentences(
  { lang: "zh", segments: [{ id: 1, text: "风停了，雨停了。走吧！" }] },
  {
    scope: "p1",
    data: {
      sentences: [{ text: "风停了" }, { text: "雨停了" }, { text: "走吧" }],
    },
  },
);
assert.deepEqual(
  sections.map((x) => x.text),
  ["风停了，雨停了。", "风停了，雨停了。", "走吧！"],
);
