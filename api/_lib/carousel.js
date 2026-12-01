// Static carousel model (carousel rebuild, Dec 1 2026, DESIGN.md §1).
// A carousel is its own first-class thing, NOT a video: project kind
// 'carousel', tpl 'free', plus a `carousel` field. NO timeline, NO moves,
// NO end card, NO music, NO spotlight timing. It must never render as a
// video. Pure functions, no I/O. Server is the authority: POST/PATCH with
// a `carousel` body validate here; a client-supplied `tl` is IGNORED when
// `carousel` is present (and no `tl` is derived or stored). The client
// mirrors this in public/js/nx-carousel.js for live editing.
//
// A card converts to a slide slot { kind: 'slide', headline, hi, body,
// kicker, bg, image, fit } and renders through window.FREE.slideCard —
// the same card drawing the deck stills use. Fit mirrors deckToTL:
// 'blur' default, 'fill' only when explicitly set AND the brand is not
// DPG. Joan cards carry no `fit` — they render 'blur' (whole photo +
// blurred fill), same as the proven Joan stills.
import { STILL_SIZES } from './deck.js';
export const CAROUSEL_EXPORT_SIZES = ['tiktok', 'ig-portrait'];
export const CAROUSEL_BGS = ['ink', 'accent', 'paper', 'white'];
export const CAROUSEL_EXPORT_DIMS = { tiktok: [1080, 1920], 'ig-portrait': [1080, 1350] };
export const DEFAULT_EXPORT_SIZE = 'tiktok';

const MAX_HEADLINE = 90;
const MAX_BODY = 280;
const MAX_KICKER = 40;
const MIN_CARDS = 1;
const MAX_CARDS = 20;

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function isStr(v) { return typeof v === 'string'; }

// Validate + normalize a carousel. Returns { ok: true, carousel } with
// defaults filled in, or { ok: false, error }.
//  - 1–20 cards; exportSize 'tiktok' | 'ig-portrait', default 'tiktok'.
//  - headline ≤ 90, body ≤ 280, kicker ≤ 40 chars.
//  - hi must be a substring of headline when set, else it is IGNORED
//    (dropped, not an error) — same rule as decks.
//  - bg one of ink | accent | paper | white.
//  - image must be a clip row id string when set; an empty string means
//    no photo (deck docs carry "" for photo-less slides — do not store it).
//  - No spot, move, size, crad: unknown fields are dropped, never stored.
export function validateCarousel(input) {
  if (!isObj(input)) return { ok: false, error: 'carousel must be an object' };
  const exportSize = input.exportSize === undefined ? DEFAULT_EXPORT_SIZE : input.exportSize;
  if (!CAROUSEL_EXPORT_SIZES.includes(exportSize)) {
    return { ok: false, error: `exportSize must be one of ${CAROUSEL_EXPORT_SIZES.join(', ')}` };
  }
  if (!Array.isArray(input.cards) || input.cards.length < MIN_CARDS || input.cards.length > MAX_CARDS) {
    return { ok: false, error: `carousel needs ${MIN_CARDS}–${MAX_CARDS} cards` };
  }
  const cards = [];
  for (let i = 0; i < input.cards.length; i++) {
    const c = input.cards[i];
    if (!isObj(c)) return { ok: false, error: `card ${i} must be an object` };
    const headline = c.headline === undefined ? '' : c.headline;
    if (!isStr(headline) || headline.length > MAX_HEADLINE) {
      return { ok: false, error: `card ${i} headline must be a string ≤ ${MAX_HEADLINE} chars` };
    }
    const body = c.body === undefined ? '' : c.body;
    if (!isStr(body) || body.length > MAX_BODY) {
      return { ok: false, error: `card ${i} body must be a string ≤ ${MAX_BODY} chars` };
    }
    const kicker = c.kicker === undefined ? '' : c.kicker;
    if (!isStr(kicker) || kicker.length > MAX_KICKER) {
      return { ok: false, error: `card ${i} kicker must be a string ≤ ${MAX_KICKER} chars` };
    }
    // hi is a substring highlight of the headline; anything else is ignored.
    const hi = isStr(c.hi) && c.hi && headline.includes(c.hi) ? c.hi : '';
    if (c.image !== undefined && c.image !== '' && !isStr(c.image)) {
      return { ok: false, error: `card ${i} image must be a clip row id string` };
    }
    const bg = c.bg === undefined ? 'ink' : c.bg;
    if (!CAROUSEL_BGS.includes(bg)) return { ok: false, error: `card ${i} bg must be one of ${CAROUSEL_BGS.join(', ')}` };
    let fit;
    if (c.fit !== undefined) {
      if (c.fit !== 'blur' && c.fit !== 'fill') return { ok: false, error: `card ${i} fit must be 'blur' or 'fill'` };
      fit = c.fit;
    }
    const card = {
      id: isStr(c.id) && c.id ? c.id : `s${i + 1}`,
      headline, hi, body, kicker, bg,
    };
    if (isStr(c.image) && c.image) card.image = c.image;
    if (fit !== undefined) card.fit = fit;
    cards.push(card);
  }
  return { ok: true, carousel: { exportSize, cards } };
}

// Convert one validated card to the slide slot the engine renders
// (window.FREE.slideCard). Fit mirrors deckToTL: 'fill' only when the
// card explicitly sets it AND the brand is not DPG; otherwise 'blur'.
export function cardToSlot(card, brand) {
  const slot = {
    kind: 'slide',
    id: card.id,
    headline: card.headline || '',
    hi: card.hi || '',
    body: card.body || '',
    kicker: card.kicker || '',
    bg: card.bg || 'ink',
  };
  if (card.image) {
    slot.image = card.image;
    slot.fit = (card.fit === 'fill' && brand !== 'dpg') ? 'fill' : 'blur';
  }
  return slot;
}

// Resolve the sizes a stills job renders for a carousel project.
// Explicit `sizes` (queue-stills body) wins when given — any channel size,
// same as decks; otherwise the carousel's exportSize — exactly ONE size,
// never the deck's 'all'.
// Returns { ok: true, sizes } or { ok: false, error }.
export function resolveCarouselSizes(carousel, sizes) {
  if (sizes !== undefined) {
    if (!Array.isArray(sizes) || !sizes.length) return { ok: false, error: 'sizes must be a non-empty array' };
    for (const s of sizes) {
      if (!STILL_SIZES.includes(s)) return { ok: false, error: `sizes must be a subset of ${STILL_SIZES.join(', ')}` };
    }
    // Canonical order (tiktok, ig-square, ig-portrait, landscape), deduped.
    return { ok: true, sizes: STILL_SIZES.filter((s) => sizes.includes(s)) };
  }
  const es = carousel && carousel.exportSize;
  if (CAROUSEL_EXPORT_SIZES.includes(es)) return { ok: true, sizes: [es] };
  return { ok: true, sizes: ['tiktok'] };
}
