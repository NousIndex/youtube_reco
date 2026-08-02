/**
 * Language detection from a lyric body.
 *
 * Deliberately script-based and dependency-free. The job is not general
 * language ID — it is separating English, Japanese, Mandarin and Korean well
 * enough to honour "mix in, mix out", and writing systems settle that almost
 * completely:
 *
 *   - kana present            -> Japanese (Japanese text always has kana;
 *                                Chinese never does)
 *   - hangul present          -> Korean
 *   - Han but no kana/hangul  -> Chinese
 *   - Latin                   -> English, or "latin" if it fails a stopword check
 *
 * This runs on lyrics and never on titles. Titles are unreliable: "- Topic"
 * channels routinely romanise, so only 3 of 593 titles in the reference
 * playlist contained CJK characters while far more of the songs were CJK.
 */

const RANGES = {
  hiragana: /[぀-ゟ]/g,
  katakana: /[゠-ヿ]/g,
  han: /[一-鿿㐀-䶿]/g,
  hangul: /[가-힯ᄀ-ᇿ]/g,
  latin: /[a-zA-Z]/g,
  cyrillic: /[Ѐ-ӿ]/g,
};

/* Function words are the cheapest reliable English signal: they are frequent,
 * short, and largely absent from other Latin-script languages. */
const EN_STOPWORDS = new Set([
  "the", "and", "you", "that", "have", "for", "not", "with", "this", "but",
  "his", "her", "she", "they", "what", "when", "your", "can", "will", "just",
  "know", "like", "don't", "i'm", "it's", "all", "was", "are", "been", "some",
]);

function count(text, re) {
  return (text.match(re) ?? []).length;
}

/**
 * @param {string|null} text
 * @returns {{code: 'en'|'ja'|'zh'|'ko'|'latin'|'other'|null, confidence: number}}
 */
export function detectLanguage(text) {
  if (!text || typeof text !== "string") return { code: null, confidence: 0 };

  const body = text.replace(/\[[^\]]*\]/g, " ").trim(); // drop [00:12.34] timestamps
  if (body.length < 20) return { code: null, confidence: 0 };

  const counts = {};
  for (const [name, re] of Object.entries(RANGES)) counts[name] = count(body, re);

  const kana = counts.hiragana + counts.katakana;
  const cjk = kana + counts.han + counts.hangul;
  const scripted = cjk + counts.latin + counts.cyrillic;
  if (scripted < 10) return { code: null, confidence: 0 };

  /* Hangul is unambiguous. Checked first because Korean lyrics often carry
   * some Han characters too. */
  if (counts.hangul / scripted > 0.1) {
    return { code: "ko", confidence: Math.min(1, counts.hangul / scripted + 0.4) };
  }

  /* Kana is the decisive Japanese marker. Even a heavily kanji Japanese lyric
   * carries particles in hiragana; Chinese text has none at all. The threshold
   * is low on purpose — a handful of stray katakana in a Chinese lyric is
   * possible, but sustained kana is not. */
  if (kana >= 5 && kana / Math.max(1, cjk) > 0.08) {
    return { code: "ja", confidence: Math.min(1, kana / Math.max(1, cjk) + 0.5) };
  }

  if (counts.han / scripted > 0.15) {
    return { code: "zh", confidence: Math.min(1, counts.han / scripted + 0.3) };
  }

  if (counts.cyrillic / scripted > 0.3) {
    return { code: "other", confidence: 0.6 };
  }

  if (counts.latin / scripted > 0.6) {
    const words = body.toLowerCase().match(/[a-z']+/g) ?? [];
    if (words.length < 12) return { code: "latin", confidence: 0.3 };
    const hits = words.filter((w) => EN_STOPWORDS.has(w)).length;
    const ratio = hits / words.length;
    /* English prose runs well above 8% function words. Spanish, Portuguese and
     * Tagalog lyrics land far below, so they are reported as "latin" rather
     * than being quietly filed as English. */
    return ratio >= 0.06
      ? { code: "en", confidence: Math.min(1, 0.5 + ratio * 3) }
      : { code: "latin", confidence: 0.4 };
  }

  return { code: "other", confidence: 0.2 };
}

/**
 * Language mix of the seed set, as proportions summing to 1.
 *
 * This is what "mix in, mix out" is measured against: an all-English playlist
 * yields { en: 1 } and must produce English recommendations only, while a
 * 70/30 playlist should produce roughly 70/30 back.
 *
 * Tracks whose language could not be determined are excluded from the
 * denominator rather than bucketed as English — guessing here would quietly
 * bias the whole mix toward the default.
 */
export function languageProfile(tracks) {
  const counts = new Map();
  let known = 0;

  for (const t of tracks) {
    const code = t.language;
    if (!code || code === "other" || code === "latin") continue;
    counts.set(code, (counts.get(code) ?? 0) + 1);
    known += 1;
  }

  if (known === 0) return { profile: {}, known: 0, coverage: 0 };

  const profile = {};
  for (const [code, n] of counts) profile[code] = n / known;

  return { profile, known, coverage: known / (tracks.length || 1) };
}
