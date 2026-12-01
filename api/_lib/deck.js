// Deck model + derivation for the Carousel Decks feature (DESIGN.md §4–§5).
// Pure functions, no I/O. Server is the authority: POST/PATCH with a `deck`
// body re-derive `tl` from `deck` via deckToTL(); a client-supplied `tl` is
// IGNORED when `deck` is present. The client mirrors this in
// public/js/nx-deck.js for live editing — if the two derivations ever
// disagree, the next API PATCH re-derives from `deck` and wins.
//
// A deck IS a project: tpl 'free', kind 'deck', plus a `deck` field.
// The derived timeline is one carousel container (one `slide` zone per
// slide) + a kinetic end card + a logobug layer; d = sum of slide spots.
//
// DPG footage rule (§7): a slide background image defaults to fit 'blur'
// (whole photo + blurred fill behind, no crop). `fill` (cover/crop) only
// when the deck explicitly sets it AND the brand is not DPG — enforced in
// deckToTL via the optional `brand` argument.
export const CAROUSEL_MOVES = ['slide', 'fade', 'coverflow', 'ring', 'stack', 'marquee'];
export const DECK_SIZES = ['small', 'tall', 'wide'];
export const DECK_BGS = ['ink', 'accent', 'paper', 'white'];
// Stills sizes (stills fix, ads/scheduling DESIGN.md §4): the channel-native
// sizes a deck's stills export in. 'all' is the deck-level choice meaning all
// four; it is NOT a render size itself. 'landscape' (16:9, 1920x1080) is the
// static-carousel landscape size — added Dec 1 for the Joan Cocoo decks,
// which ship as static images in 9:16 AND 16:9.
export const STILL_SIZES = ['tiktok', 'ig-square', 'ig-portrait', 'landscape'];
export const STILL_SIZE_OPTIONS = [...STILL_SIZES, 'all'];
export const STILL_SIZE_DIMS = { tiktok: [1080, 1920], 'ig-square': [1080, 1080], 'ig-portrait': [1080, 1350], landscape: [1920, 1080] };

// R2 key for one slide still. TikTok keeps the LEGACY key
// exports/<id>-s<i>.png (pre-size jobs used it, and the frozen
// test/routes.test.mjs asserts it); the other sizes get
// exports/<id>-s<i>-<size>.png. A legacy key is therefore a TikTok still.
export function stillSizeKey(id, i, size) {
  return size === 'tiktok' ? `exports/${id}-s${i}.png` : `exports/${id}-s${i}-${size}.png`;
}

// Resolve the sizes a stills job renders. Explicit `sizes` (queue-stills
// body) wins when given; otherwise the deck's stillSize ('all' -> all four,
// one size -> [it]). A deck that predates the stillSize field keeps the
// legacy single-size (tiktok) job — that is what keeps pre-feature decks
// and the frozen route tests on the old behaviour. Returns
// { ok: true, sizes } or { ok: false, error }.
export function resolveStillSizes(deck, sizes) {
  if (sizes !== undefined) {
    if (!Array.isArray(sizes) || !sizes.length) return { ok: false, error: 'sizes must be a non-empty array' };
    for (const s of sizes) {
      if (!STILL_SIZES.includes(s)) return { ok: false, error: `sizes must be a subset of ${STILL_SIZES.join(', ')}` };
    }
    // Canonical order (tiktok, ig-square, ig-portrait, landscape), deduped.
    return { ok: true, sizes: STILL_SIZES.filter((s) => sizes.includes(s)) };
  }
  const ss = deck && deck.stillSize;
  if (ss === 'all') return { ok: true, sizes: [...STILL_SIZES] };
  if (STILL_SIZES.includes(ss)) return { ok: true, sizes: [ss] };
  return { ok: true, sizes: ['tiktok'] };
}

const MAX_HEADLINE = 90;
const MAX_BODY = 280;
const MAX_KICKER = 40;
const MIN_SPOT = 0.5;
const MAX_SPOT = 30;
const DEFAULT_SPOT = 3;
const DEFAULT_MOVE = 'slide';
const DEFAULT_SIZE = 'small';
const DEFAULT_CRAD = 48;
const MIN_SLIDES = 1;
const MAX_SLIDES = 20;

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function isStr(v) { return typeof v === 'string'; }

// Validate + normalize a deck. Returns { ok: true, deck } with defaults
// filled in, or { ok: false, error }.
//  - 1–20 slides; move in the 6 carousel moves; size small/tall/wide;
//    crad 0–120.
//  - headline ≤ 90, body ≤ 280, kicker ≤ 40 chars.
//  - hi must be a substring of headline when set, else it is IGNORED
//    (dropped, not an error).
//  - spot 0.5–30 s, default 3. image must be a string clip row id when set.
//  - stillSize (optional): 'tiktok' | 'ig-square' | 'ig-portrait' | 'landscape' | 'all'.
//    It is carried through only when the input provides it — a deck that
//    predates the field keeps no stillSize, and resolveStillSizes() then
//    gives it the legacy single-size (tiktok) stills job; the editor
//    defaults new decks to 'all' in its own normDeck. Do NOT inject 'all'
//    here: the frozen test/routes.test.mjs queues stills on a deck built by
//    validateDeck and expects the legacy 2-file job.
export function validateDeck(input) {
  if (!isObj(input)) return { ok: false, error: 'deck must be an object' };
  const move = input.move === undefined ? DEFAULT_MOVE : input.move;
  if (!CAROUSEL_MOVES.includes(move)) return { ok: false, error: `move must be one of ${CAROUSEL_MOVES.join(', ')}` };
  const size = input.size === undefined ? DEFAULT_SIZE : input.size;
  if (!DECK_SIZES.includes(size)) return { ok: false, error: `size must be one of ${DECK_SIZES.join(', ')}` };
  const crad = input.crad === undefined ? DEFAULT_CRAD : input.crad;
  if (typeof crad !== 'number' || !Number.isFinite(crad) || crad < 0 || crad > 120) {
    return { ok: false, error: 'crad must be a number 0–120' };
  }
  let stillSize;
  if (input.stillSize !== undefined) {
    if (!STILL_SIZE_OPTIONS.includes(input.stillSize)) return { ok: false, error: `stillSize must be one of ${STILL_SIZE_OPTIONS.join(', ')}` };
    stillSize = input.stillSize;
  }
  if (!Array.isArray(input.slides) || input.slides.length < MIN_SLIDES || input.slides.length > MAX_SLIDES) {
    return { ok: false, error: `deck needs ${MIN_SLIDES}–${MAX_SLIDES} slides` };
  }
  const slides = [];
  for (let i = 0; i < input.slides.length; i++) {
    const s = input.slides[i];
    if (!isObj(s)) return { ok: false, error: `slide ${i} must be an object` };
    const headline = s.headline === undefined ? '' : s.headline;
    if (!isStr(headline) || headline.length > MAX_HEADLINE) {
      return { ok: false, error: `slide ${i} headline must be a string ≤ ${MAX_HEADLINE} chars` };
    }
    const body = s.body === undefined ? '' : s.body;
    if (!isStr(body) || body.length > MAX_BODY) {
      return { ok: false, error: `slide ${i} body must be a string ≤ ${MAX_BODY} chars` };
    }
    const kicker = s.kicker === undefined ? '' : s.kicker;
    if (!isStr(kicker) || kicker.length > MAX_KICKER) {
      return { ok: false, error: `slide ${i} kicker must be a string ≤ ${MAX_KICKER} chars` };
    }
    // hi is a substring highlight of the headline; anything else is ignored.
    const hi = isStr(s.hi) && s.hi && headline.includes(s.hi) ? s.hi : '';
    const spot = s.spot === undefined ? DEFAULT_SPOT : s.spot;
    if (typeof spot !== 'number' || !Number.isFinite(spot) || spot < MIN_SPOT || spot > MAX_SPOT) {
      return { ok: false, error: `slide ${i} spot must be a number ${MIN_SPOT}–${MAX_SPOT}` };
    }
    if (s.image !== undefined && !isStr(s.image)) {
      return { ok: false, error: `slide ${i} image must be a clip row id string` };
    }
    const bg = s.bg === undefined ? 'ink' : s.bg;
    if (!DECK_BGS.includes(bg)) return { ok: false, error: `slide ${i} bg must be one of ${DECK_BGS.join(', ')}` };
    let fit;
    if (s.fit !== undefined) {
      if (s.fit !== 'blur' && s.fit !== 'fill') return { ok: false, error: `slide ${i} fit must be 'blur' or 'fill'` };
      fit = s.fit;
    }
    const slide = {
      id: isStr(s.id) && s.id ? s.id : `s${i + 1}`,
      headline, hi, body, kicker,
      bg, spot,
    };
    if (s.image !== undefined) slide.image = s.image;
    if (fit !== undefined) slide.fit = fit;
    slides.push(slide);
  }
  const deck = { move, size, crad, slides };
  if (stillSize !== undefined) deck.stillSize = stillSize;
  return { ok: true, deck };
}

// Derive the free timeline for a deck (assumes a validated deck — call
// validateDeck() first and pass its normalized result).
// One carousel container with a `slide` zone per slide + kinetic end card
// + logobug layer; d = sum of slide spots. Image slides carry fit 'blur'
// unless the deck explicitly set fit 'fill' and the brand is not DPG.
export function deckToTL(deck, brand) {
  const total = deck.slides.reduce((sum, s) => sum + s.spot, 0);
  const zones = deck.slides.map((s) => {
    const zone = {
      kind: 'slide',
      id: s.id,
      headline: s.headline,
      hi: s.hi || '',
      body: s.body || '',
      kicker: s.kicker || '',
      bg: s.bg || 'ink',
      spot: s.spot,
    };
    if (s.image) {
      zone.image = s.image;
      // DPG no-crop rule: 'fill' only when explicitly chosen AND not DPG.
      zone.fit = (s.fit === 'fill' && brand !== 'dpg') ? 'fill' : 'blur';
    }
    return zone;
  });
  return {
    v: 1,
    main: [
      {
        id: 'deck-carousel',
        type: 'container',
        layout: 'carousel',
        ctype: deck.move,
        csize: deck.size,
        crad: deck.crad,
        d: total,
        zones,
        tr: null,
      },
      { id: 'deck-end', type: 'end', style: 'kinetic', d: 4 },
    ],
    layers: [
      { id: 'deck-logobug', kind: 'sticker', type: 'logobug', t0: 0, d: total },
    ],
    sfx: [],
    music: { bed: 'lounge', vol: 0.7 },
    autoSfx: true,
  };
}
