// Map assessment units to the source, preserving punctuation and repeated words.
export const normalize = (text) => text.toLowerCase().replaceAll("’", "'");
export const needsReview = (w, threshold) =>
  Boolean(w.issue || (w.score != null && w.score < threshold));

function tokens(text, lang) {
  const pattern =
    lang === "en" ? /[a-z]+(?:['’][a-z]+)*/gi : /\p{Script=Han}/gu;
  return Array.from(text.matchAll(pattern), (m) => ({
    key: normalize(m[0]),
    start: m.index,
    end: m.index + m[0].length,
  }));
}

function sourceTokens(course, scope) {
  const focus =
    scope.startsWith("s") && course.focus[Number(scope.slice(1)) - 1];
  const id = focus
    ? focus.segment
    : scope.startsWith("p")
      ? Number(scope.slice(1))
      : null;
  return course.segments
    .filter((s) => !id || s.id === id)
    .flatMap((s) => {
      const from = focus ? s.text.indexOf(focus.quote) : 0;
      if (focus && (from < 0 || from !== s.text.lastIndexOf(focus.quote)))
        return [];
      let offset = 0;
      const sentences =
        s.sentences ||
        Array.from(
          s.text.matchAll(/[^.?!。！？]+[.?!。！？]*[”’"]*/g),
          (m) => ({ text: m[0].trim() }),
        );
      return sentences.flatMap((sentence) => {
        const at = s.text.indexOf(sentence.text, offset);
        if (at < 0) return [];
        offset = at + sentence.text.length;
        return tokens(sentence.text, course.lang)
          .filter(
            (t) =>
              !focus ||
              (at + t.start >= from && at + t.end <= from + focus.quote.length),
          )
          .map((t) => ({
            ...t,
            sentence,
            segment: s.id,
            offset: at + t.start,
          }));
      });
    });
}

export function matchWords(course, event) {
  const source = sourceTokens(course, event.scope);
  const words = event.data.words || [];
  const keys = words.map((w) =>
    w.issue === "增读" ? null : normalize(w.text),
  );
  // Both directions must point to the same occurrence. Sparse legacy results
  // and inserted or split words should never jump to an arbitrary sentence.
  function scan(step) {
    const hits = [];
    let cursor = step === 1 ? 0 : source.length - 1;
    for (
      let i = step === 1 ? 0 : keys.length - 1;
      i >= 0 && i < keys.length;
      i += step
    ) {
      if (!keys[i]) continue;
      for (let j = cursor; j >= 0 && j < source.length; j += step) {
        if (source[j].key === keys[i]) {
          hits[i] = source[j];
          cursor = j + step;
          break;
        }
      }
    }
    return hits;
  }
  const left = scan(1),
    right = scan(-1);
  return words.map((word, i) => ({
    word,
    hit: left[i] === right[i] ? left[i] : null,
  }));
}

// ISE can divide a Mandarin sentence at commas. Only attach playback when
// the entire scored unit belongs to one source sentence.
export function matchSentences(course, event) {
  const parts = event.data.sentences || [];
  const groups = parts.map((s) =>
    tokens(s.text, course.lang).map((w) => ({ text: w.key })),
  );
  const aligned = matchWords(course, {
    scope: event.scope,
    data: { words: groups.flat() },
  });
  let offset = 0;
  return groups.map((group) => {
    const rows = aligned.slice(offset, offset + group.length);
    offset += group.length;
    const sentence = rows[0]?.hit?.sentence;
    return sentence && rows.every((r) => r.hit?.sentence === sentence)
      ? sentence
      : null;
  });
}
