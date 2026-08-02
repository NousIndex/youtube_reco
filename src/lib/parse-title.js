/**
 * YouTube title -> { artist, track } guessing.
 *
 * This is a guesser, not a parser: the input has no grammar. Every rule here
 * came from a real failure in the reference playlist, and the module is built
 * to be *honest about doubt* rather than confident and wrong — a low-confidence
 * seed can be dropped or verified later, but a confidently mislabelled one
 * silently poisons the taste centroid downstream.
 *
 * Nothing here talks to the network. Canonicalisation against Last.fm is a
 * separate step that consumes `searchVariants`.
 */

/* Tokens that carry no information about what the song is. Matched
 * case-insensitively against whole bracket contents and trailing fragments. */
const JUNK = [
  "official",
  "official video",
  "official music video",
  "official audio",
  "official lyric video",
  "official lyrics video",
  "official visualizer",
  "official mv",
  "music video",
  "lyric video",
  "lyrics video",
  "lyrics",
  "lyric",
  "audio",
  "video",
  "visualizer",
  "mv",
  "m/v",
  "pv",
  "hd",
  "hq",
  "sd",
  "4k",
  "8k",
  "1080p",
  "720p",
  "remaster",
  "remastered",
  "full version",
  "full audio",
  "full",
  "topic",
  "explicit",
  "clean",
  "colour coded",
  "color coded",
  "eng sub",
  "english sub",
  "sub español",
  "letra",
  "cc",
];

/* Words that mark a fragment as a *description of* a song rather than a song
 * or artist name. If the right-hand side of a split is one of these, the split
 * is not artist/track at all. This is what saves
 * "Moon Halo - Honkai Impact 3rd Valkyrie Theme". */
const DESCRIPTOR = [
  "theme",
  "ost",
  "soundtrack",
  "original soundtrack",
  "opening",
  "ending",
  "opening theme",
  "ending theme",
  "insert song",
  "image song",
  "character song",
  "main theme",
  "bgm",
  "amv",
  "trailer",
  "tribute",
  "medley",
];

/* Channel suffixes that mean "this channel belongs to the artist", so the
 * channel name minus the suffix is the artist. */
const ARTIST_CHANNEL_SUFFIX = [
  " - topic",
  "vevo",
  " official",
  "official",
  " music",
  " - official",
];

const SEPARATORS = [
  { re: /\s+[-–—]\s+/, name: "dash", trust: 1 },
  /* Fullwidth ／ is essentially always a separator, and CJK titles routinely
   * omit the space after it ("... OST) ／ダズビー COVER"), so it does not
   * require surrounding whitespace the way ASCII "/" does. */
  { re: /\s*／\s*/, name: "fullwidth-slash", trust: 0.8 },
  { re: /\s+\/\s+/, name: "slash", trust: 0.8 },
  { re: /\s+_\s+/, name: "underscore", trust: 0.8 },
  { re: /\s*[:：]\s+/, name: "colon", trust: 0.35 },
];

/* Featured-artist markers, split by how much trust each one earns.
 *
 * Inside brackets, "with" is unambiguous: "(with Justin Bieber)". Bare, it is
 * just an English word, and accepting it there destroys real titles —
 * "Dancing With Your Ghost" becomes "Dancing" feat. "Your Ghost", at high
 * confidence, with nothing downstream in a position to notice. So bare text
 * only ever honours the explicitly abbreviated markers. */
const FEAT_BRACKETED =
  /[([]\s*(?:feat\.?|ft\.?|featuring|with|w\/)\s+([^)\]]+?)\s*[)\]]/gi;
const FEAT_BARE = /\s+(?:feat\.?|ft\.?|featuring)\s+(.+?)\s*$/i;

const NAME_SPLIT = /\s*,\s*|\s*&\s*|\s+(?:and|×|x)\s+/i;

/* Fullwidth brackets and punctuation get folded to ASCII so one set of rules
 * covers CJK titles too — except 「」 and 『』, which are left intact because
 * they carry meaning: in Japanese titles they wrap the *song*, and that is a
 * signal worth keeping rather than flattening into a generic paren. */
function normalize(input) {
  return (input ?? "")
    .replace(/[【［]/g, "[") //  【 ［
    .replace(/[】］]/g, "]") //  】 ］
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/* Artist「Song」— the song sits inside the corner brackets, artist outside. */
const CJK_SONG_QUOTE = /^(.{1,60}?)\s*[「『](.+?)[」』]\s*(.*)$/;

/* A cover credits the performer, not the original artist. "／ダズビー COVER"
 * and "(Cover by X)" both mean: this side names who is singing. */
const COVER_RE = /\b(?:cover(?:ed)?(?:\s+by)?|カバー|翻唱)\b/i;

function isJunkPhrase(text) {
  const t = text.toLowerCase().replace(/[.!·・,]/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return true;
  if (JUNK.includes(t)) return true;

  /* Also junk if every word is a junk token or a filler connector, which
   * catches "official hd music video" and "4k remaster". */
  const words = t.split(/[\s/|-]+/).filter(Boolean);
  if (words.length === 0) return true;
  return words.every((w) => JUNK.includes(w) || ["the", "in", "and", "&"].includes(w));
}

function looksLikeDescriptor(text) {
  const t = text.toLowerCase();
  return DESCRIPTOR.some((d) => new RegExp(`\\b${d}\\b`).test(t));
}

/**
 * Remove bracketed groups whose entire contents are noise. Brackets holding
 * anything substantive — "(Robin Schulz Remix Radio Edit)", "(Acoustic)" — are
 * kept, because they distinguish one recording from another.
 */
export function stripNoiseBrackets(title) {
  let out = title;
  let changed = true;

  while (changed) {
    changed = false;
    out = out.replace(/\s*[([]([^()[\]]*)[)\]]\s*/g, (match, inner, offset, whole) => {
      if (isJunkPhrase(inner)) {
        changed = true;
        return offset + match.length >= whole.length ? "" : " ";
      }
      return match;
    });
  }

  /* Trailing junk with no brackets at all: "... Drag Me Down Lyrics". Only
   * stripped from the end, and only when something survives. */
  for (const j of [...JUNK].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`\\s+${j.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\s*$`, "i");
    if (re.test(out)) {
      const candidate = out.replace(re, "").trim();
      if (candidate) {
        out = candidate;
        break;
      }
    }
  }

  return out.replace(/\s+/g, " ").trim();
}

/** Split off "feat. X" / "ft X" / "(with Y)" from a fragment. */
export function extractFeatured(text) {
  const featured = [];

  /* "and", "x" and "×" only separate names as standalone words — without the
   * whitespace requirement "TetraCalyx" splits on its own final letter. */
  const collect = (names) => {
    for (const n of names.split(NAME_SPLIT).map((s) => s.trim()).filter(Boolean)) {
      featured.push(n);
    }
  };

  /* Bracketed credits are matched anywhere, not just at the end, so
   * "Song (feat. A) (Remix)" keeps its remix marker. */
  FEAT_BRACKETED.lastIndex = 0;
  let clean = text.replace(FEAT_BRACKETED, (_m, names) => {
    collect(names);
    return " ";
  });

  const bare = clean.match(FEAT_BARE);
  if (bare) {
    collect(bare[1]);
    clean = clean.slice(0, bare.index);
  }

  /* Removing a credit can orphan the separator that introduced it —
   * "Say It / feat. suis" would otherwise leave "Say It /". */
  return {
    clean: clean.replace(/\s+/g, " ").replace(/[\s,\-–—/／|]+$/, "").trim(),
    featured,
  };
}

/** "Ed Sheeran" from "Ed Sheeran - Topic"; "dojacat" from "dojacatVEVO". */
export function channelArtist(channel) {
  if (!channel) return null;
  let c = normalize(channel);
  const lower = c.toLowerCase();

  for (const suffix of ARTIST_CHANNEL_SUFFIX) {
    if (lower.endsWith(suffix)) {
      const cut = c.slice(0, c.length - suffix.length).trim();
      if (cut) return cut;
    }
  }
  return c;
}

export function isTopicChannel(channel) {
  return typeof channel === "string" && /\s-\sTopic$/i.test(channel.trim());
}

/* Auto-generated Topic channels that are NOT artist channels.
 *
 * "Release - Topic" is the big one: YouTube files tracks there when the
 * release has no attributed artist channel, and it accounted for 15 of 593
 * tracks in the reference playlist. Taking the channel name literally there
 * labels Rihanna, Taylor Swift and Justin Bieber all as an artist called
 * "Release" — which corrupts the taste centroid and, worse, makes the
 * per-artist cap treat fifteen unrelated songs as one artist. */
const NON_ARTIST_TOPIC = new Set(
  [
    "release",
    "various artists",
    "various",
    "unknown artist",
    "topic",
    "soundtrack",
    "traditional",
    "karaoke",
  ].map((s) => s.toLowerCase())
);

export function isGenericTopicChannel(channel) {
  if (!isTopicChannel(channel)) return false;
  const name = channelArtist(channel);
  return NON_ARTIST_TOPIC.has((name ?? "").trim().toLowerCase());
}

/** Loose comparison: casing, spacing and punctuation are all unreliable. */
function looseEqual(a, b) {
  const k = (s) =>
    (s ?? "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9぀-ヿ一-鿿]/g, "");
  const ka = k(a);
  const kb = k(b);
  if (!ka || !kb) return false;
  return ka === kb || ka.includes(kb) || kb.includes(ka);
}

/**
 * Guess artist and track.
 *
 * @param {{title: string, channel?: string}} item
 * @returns {{
 *   artist: string|null, track: string, featured: string[],
 *   confidence: 'high'|'medium'|'low', source: string,
 *   raw: string, searchVariants: string[]
 * }}
 */
export function parseTitle({ title, channel } = {}) {
  const raw = (title ?? "").trim();
  const norm = normalize(raw);

  if (!norm) {
    return {
      artist: null,
      track: "",
      featured: [],
      confidence: "low",
      source: "empty",
      raw,
      searchVariants: [],
    };
  }

  /* ---- Fast path: auto-generated artist channels ------------------------
   * A "- Topic" channel is generated by YouTube from label metadata, so the
   * channel name IS the artist and the title is already the clean track name.
   * 98% of the reference playlist lands here. Do not attempt to split these:
   * "Die For You (Remix)" and "All The Stars (From ...)" are correct as-is. */
  if (isTopicChannel(channel)) {
    const generic = isGenericTopicChannel(channel);
    const artist = generic ? null : channelArtist(channel);
    const stripped = stripNoiseBrackets(norm);
    const { clean, featured } = extractFeatured(stripped);
    const track = clean || stripped || norm;
    return {
      artist,
      track,
      featured,
      /* The track name is still trustworthy clean metadata even on a generic
       * channel — only the artist is missing, so canonicalisation resolves it
       * from the title alone rather than inventing an artist called
       * "Release". */
      confidence: generic ? "medium" : "high",
      source: generic ? "topic-channel-generic" : "topic-channel",
      raw,
      searchVariants: variants(artist, track, norm),
    };
  }

  const chArtist = channelArtist(channel);

  /* ---- Japanese corner-bracket convention: Artist「Song」--------------- */
  const quoted = norm.match(CJK_SONG_QUOTE);
  if (quoted && quoted[2].trim()) {
    const outside = quoted[1].trim();
    const inside = quoted[2].trim();
    const tail = quoted[3].trim();
    /* Only trust it when the text outside the brackets looks like a name
     * rather than the bulk of the title. */
    if (outside && !isJunkPhrase(outside) && outside.length <= 40) {
      const { clean, featured } = extractFeatured(inside);
      const artist = chArtist && looseEqual(chArtist, outside) ? chArtist : outside;
      return {
        artist,
        track: clean || inside,
        featured: [...featured, ...(tail ? extractFeatured(tail).featured : [])],
        confidence: chArtist && looseEqual(chArtist, outside) ? "high" : "medium",
        source: "cjk-song-quote",
        raw,
        searchVariants: variants(artist, clean || inside, norm),
      };
    }
  }

  let stripped = stripNoiseBrackets(norm);

  /* ---- Leading bracket naming the artist: 【Artist】Song ---------------
   * Junk prefixes such as [MV] or [Official Audio] are already gone by now,
   * so a surviving leading bracket is substantive. */
  const lead = stripped.match(/^\[([^\]]{1,40})\]\s*(.+)$/);
  if (lead && !isJunkPhrase(lead[1])) {
    const artist = lead[1].trim();
    const rest = lead[2].trim();
    /* If the remainder still splits, let the normal path handle it with the
     * bracket removed; otherwise this is the whole answer. */
    if (!SEPARATORS.some((s) => s.re.test(rest))) {
      const { clean, featured } = extractFeatured(rest);
      return {
        artist,
        track: clean || rest,
        featured,
        confidence: "medium",
        source: "leading-bracket-artist",
        raw,
        searchVariants: variants(artist, clean || rest, norm),
      };
    }
    stripped = `${artist} - ${rest}`;
  }

  /* ---- Try separators, most trustworthy first ------------------------- */
  for (const sep of SEPARATORS) {
    const m = stripped.match(sep.re);
    if (!m) continue;

    const idx = m.index;
    const left = stripped.slice(0, idx).trim();
    const right = stripped.slice(idx + m[0].length).trim();
    if (!left || !right) continue;

    /* A colon inside a bracket or a short left fragment is usually a
     * subtitle, not an artist boundary. */
    if (sep.name === "colon" && (left.split(" ").length > 6 || /[([]/.test(left))) {
      continue;
    }

    /* A cover names its performer. Whichever side carries the cover marker is
     * the artist, regardless of side order — and the channel wins over the
     * inline name when both are present, since the inline one is often a
     * localised spelling ("ダズビー" for the DAZBEE channel). */
    const coverLeft = COVER_RE.test(left);
    const coverRight = COVER_RE.test(right);
    if (coverLeft !== coverRight) {
      const performerSide = (coverLeft ? left : right).replace(COVER_RE, "").trim();
      const songSide = coverLeft ? right : left;
      const artist = chArtist || performerSide || null;
      const { clean, featured } = extractFeatured(songSide);
      return {
        artist,
        track: clean || songSide,
        featured,
        confidence: chArtist ? "medium" : "low",
        source: "cover",
        raw,
        searchVariants: variants(artist, clean || songSide, norm),
      };
    }

    /* The right side describes the song rather than naming it:
     * "Moon Halo - Honkai Impact 3rd Valkyrie Theme". The real track is the
     * left side and the artist has to come from the channel. */
    if (looksLikeDescriptor(right) && !looksLikeDescriptor(left)) {
      const { clean, featured } = extractFeatured(left);
      return {
        artist: chArtist ?? null,
        track: clean || left,
        featured,
        confidence: chArtist ? "medium" : "low",
        source: "descriptor-right",
        raw,
        searchVariants: variants(chArtist, clean || left, norm),
      };
    }

    const leftFeat = extractFeatured(left);
    const rightFeat = extractFeatured(right);

    /* Channel agreement is the strongest signal available. Whichever side
     * the channel matches is the artist, and that settles the direction
     * even when it is the unusual "Song - Artist" order. */
    const chMatchesLeft = chArtist && looseEqual(chArtist, leftFeat.clean);
    const chMatchesRight = chArtist && looseEqual(chArtist, rightFeat.clean);

    if (chMatchesLeft && !chMatchesRight) {
      return {
        artist: leftFeat.clean,
        track: rightFeat.clean,
        featured: [...leftFeat.featured, ...rightFeat.featured],
        confidence: "high",
        source: "channel-confirms-left",
        raw,
        searchVariants: variants(leftFeat.clean, rightFeat.clean, norm),
      };
    }
    if (chMatchesRight && !chMatchesLeft) {
      return {
        artist: rightFeat.clean,
        track: leftFeat.clean,
        featured: [...leftFeat.featured, ...rightFeat.featured],
        confidence: "high",
        source: "channel-confirms-right",
        raw,
        searchVariants: variants(rightFeat.clean, leftFeat.clean, norm),
      };
    }

    /* No channel signal. "Artist - Song" is overwhelmingly the convention,
     * so assume it, but say the confidence is only medium — this is the
     * assumption most likely to be silently wrong. */
    return {
      artist: leftFeat.clean,
      track: rightFeat.clean,
      featured: [...leftFeat.featured, ...rightFeat.featured],
      confidence: sep.trust >= 0.8 ? "medium" : "low",
      source: `split-${sep.name}`,
      raw,
      searchVariants: variants(leftFeat.clean, rightFeat.clean, norm),
    };
  }

  /* ---- No separator ---------------------------------------------------
   * The whole title is the track. The channel may still name the artist,
   * but an arbitrary uploader channel must not be trusted for that. */
  const { clean, featured } = extractFeatured(stripped);
  const track = clean || stripped;
  const channelIsArtistLike =
    channel &&
    ARTIST_CHANNEL_SUFFIX.some((s) => channel.toLowerCase().endsWith(s.trim()));

  return {
    artist: channelIsArtistLike ? chArtist : null,
    track,
    featured,
    confidence: channelIsArtistLike ? "medium" : "low",
    source: channelIsArtistLike ? "channel-only" : "unsplit",
    raw,
    searchVariants: variants(channelIsArtistLike ? chArtist : null, track, norm),
  };
}

/**
 * Progressively looser query strings for canonicalisation to try in order.
 * Cleaning is a guess, so the lookup gets to fall back to the raw title rather
 * than being locked into one interpretation.
 */
function variants(artist, track, normTitle) {
  const out = [];
  const bare = track ? track.replace(/\s*[([][^)\]]*[)\]]\s*/g, " ").replace(/\s+/g, " ").trim() : "";

  if (artist && track) out.push(`${artist} ${track}`);
  if (artist && bare && bare !== track) out.push(`${artist} ${bare}`);
  if (track) out.push(track);
  if (bare && bare !== track) out.push(bare);
  out.push(normTitle);

  return [...new Set(out.filter(Boolean))];
}
