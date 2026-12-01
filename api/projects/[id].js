// Operator API — one project.
//   GET   /api/projects/<id>   full project document
//   PATCH /api/projects/<id>   merge text / shot / style maps, rename,
//         replace tl, replace deck, replace carousel
//         { name?, text?, shot?, style?, tl?, deck?, carousel? } -> { project }
// Shot values are { c: clipId, in: seconds } (the studio's own shape);
// text values are strings. PATCH merges per-key into the existing maps —
// it never wipes fields the caller did not mention. tl replaces wholesale
// (must be an object with a `main` array). deck replaces wholesale and
// re-derives tl server-side; a body tl is IGNORED when deck is present
// (the server derivation wins — see api/_lib/deck.js). carousel replaces
// wholesale (validated by _lib/carousel.js); a body tl is IGNORED when
// carousel is present, and no tl is derived or stored — a carousel has
// no timeline. deck and carousel cannot both be set in one PATCH.
// Shot values are { c: clipId, in: seconds } (the studio's own shape);
// text values are strings. PATCH merges per-key into the existing maps —
// it never wipes fields the caller did not mention.
// Auth: browser password cookie OR `Authorization: Bearer <NX_OPERATOR_KEY>`.
import { getDb, putDb, isAuthenticated, unauthorized, sendJson, sendError, readJsonBody } from '../_lib/r2.js';
import { validateDeck, deckToTL } from '../_lib/deck.js';
import { validateCarousel } from '../_lib/carousel.js';

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function validTl(tl) { return isObj(tl) && Array.isArray(tl.main); }

export default async function handler(req, res) {
  if (!isAuthenticated(req)) return unauthorized(res);
  const id = String((req.query && req.query.id) || '');
  if (!/^p[a-z0-9]+$/.test(id)) return sendError(res, 404, 'project not found');
  try {
    const { docs } = await getDb();
    const key = 'projects/' + id;
    const project = docs[key];
    if (!project) return sendError(res, 404, 'project not found');
    if (req.method === 'GET') return sendJson(res, 200, { project });
    if (req.method === 'PATCH') {
      const body = await readJsonBody(req);
      if (body.name !== undefined) {
        if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120) return sendError(res, 400, 'bad name');
        project.name = body.name;
      }
      if (body.text !== undefined) {
        if (!isObj(body.text) || !Object.values(body.text).every((v) => typeof v === 'string')) return sendError(res, 400, 'text must be an object of strings');
        project.text = { ...(project.text || {}), ...body.text };
      }
      if (body.shot !== undefined) {
        if (!isObj(body.shot) || !Object.values(body.shot).every((v) => isObj(v) && typeof v.c === 'string')) return sendError(res, 400, 'shot must be an object of {c: clipId, in: seconds}');
        project.shot = { ...(project.shot || {}), ...body.shot };
      }
      if (body.style !== undefined) {
        if (!isObj(body.style)) return sendError(res, 400, 'style must be an object');
        project.style = { ...(project.style || {}), ...body.style };
      }
      if (body.deck !== undefined && body.carousel !== undefined) {
        return sendError(res, 400, 'deck and carousel cannot both be set');
      }
      if (body.deck !== undefined) {
        // Deck replaces wholesale; tl is re-derived server-side and any
        // body tl is ignored — the server derivation wins.
        const v = validateDeck(body.deck);
        if (!v.ok) return sendError(res, 400, v.error);
        project.deck = v.deck;
        project.kind = 'deck';
        project.tpl = 'free';
        project.tl = deckToTL(v.deck, project.brand);
        delete project.carousel;
      } else if (body.carousel !== undefined) {
        // Carousel replaces wholesale; no tl is derived or stored and any
        // body tl is ignored — a carousel has no timeline.
        const v = validateCarousel(body.carousel);
        if (!v.ok) return sendError(res, 400, v.error);
        project.carousel = v.carousel;
        project.kind = 'carousel';
        project.tpl = 'free';
        delete project.tl;
        delete project.deck;
      } else if (body.tl !== undefined) {
        if (!validTl(body.tl)) return sendError(res, 400, 'tl must be an object with a main array');
        project.tl = body.tl;
      }
      project.updatedAt = new Date().toISOString();
      docs[key] = project;
      await putDb({ docs });
      return sendJson(res, 200, { project });
    }
    return sendError(res, 405, 'method not allowed');
  } catch (e) {
    console.error('project route:', e);
    return sendError(res, 500, 'project failed');
  }
}
