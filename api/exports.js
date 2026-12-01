// Operator API — export jobs.
//   GET  /api/exports?projectId=&status=   list jobs (newest first)
//   POST /api/exports { projectId, kind?, sizes? }  queue a render -> 201 { job }
//        kind 'video' (default): MP4 render, today's behaviour.
//        kind 'stills': one PNG per slide of the project's deck, or one
//        PNG per card of the project's carousel (project must be a deck
//        or a carousel project) -> job
//        { kind: 'stills', slides: <n>, sizes: [...], files: [] }.
//        sizes is an optional subset of 'tiktok' | 'ig-square' |
//        'ig-portrait' | 'landscape'; when omitted it resolves from the deck's
//        stillSize ('all' -> all four, one size -> [it], no stillSize
//        field -> ['tiktok'], the legacy single-size job — see
//        api/_lib/deck.js resolveStillSizes) or from the carousel's
//        exportSize (exactly one size — a carousel post is one set of
//        cards in the post size; see api/_lib/carousel.js
//        resolveCarouselSizes). sizes on a video job -> 400.
//
// What a "job" is, honestly: a record that an MP4 render was requested.
// The render itself still needs a browser (canvas + WebCodecs) — there is
// no server-side render engine. The renderer (Muse's headless Chromium, or
// Ricardo's browser) picks up a queued job, opens the project in the studio,
// exports the MP4, then finishes the job via POST /api/exports/<id>.
// See api/exports/[id].js and README.md "Operator API" for the full flow.
// Jobs live as individual R2 objects (exports/<id>.json), not in db.json,
// so a browser's whole-db write can never clobber a job status update.
// Auth: browser password cookie OR `Authorization: Bearer <NX_OPERATOR_KEY>`.
import { getDb, isAuthenticated, unauthorized, sendJson, sendError, readJsonBody } from './_lib/r2.js';
import { newJobId, putJob, listJobs } from './_lib/jobs.js';
import { resolveStillSizes } from './_lib/deck.js';
import { resolveCarouselSizes } from './_lib/carousel.js';

export default async function handler(req, res) {
  if (!isAuthenticated(req)) return unauthorized(res);
  try {
    if (req.method === 'GET') {
      const jobs = await listJobs({
        projectId: String((req.query && req.query.projectId) || '') || undefined,
        status: String((req.query && req.query.status) || '') || undefined,
      });
      return sendJson(res, 200, { jobs });
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      const projectId = String(body.projectId || '');
      if (!/^p[a-z0-9]+$/.test(projectId)) return sendError(res, 400, 'projectId required');
      const kind = body.kind === undefined ? 'video' : String(body.kind);
      if (kind !== 'video' && kind !== 'stills') return sendError(res, 400, "kind must be 'video' or 'stills'");
      if (kind === 'video' && body.sizes !== undefined) return sendError(res, 400, 'sizes is only for stills jobs');
      const { docs } = await getDb();
      const project = docs['projects/' + projectId];
      if (!project) return sendError(res, 404, 'project not found');
      const job = {
        id: newJobId(),
        projectId,
        kind,
        status: 'queued',
        createdAt: new Date().toISOString(),
        updatedAt: null,
        fileSize: 0,
      };
      if (kind === 'stills') {
        // Slide count comes from the project's deck — or, for a carousel
        // project, the card count. The server is the authority on how
        // many stills a deck/carousel has. Sizes resolve from the
        // explicit `sizes` body, else the deck's stillSize or the
        // carousel's exportSize (one size only).
        let slides = 0, r = null;
        if (project.deck && Array.isArray(project.deck.slides)) {
          slides = project.deck.slides.length;
          r = resolveStillSizes(project.deck, body.sizes);
        } else if (project.carousel && Array.isArray(project.carousel.cards)) {
          slides = project.carousel.cards.length;
          r = resolveCarouselSizes(project.carousel, body.sizes);
        }
        if (!slides) return sendError(res, 400, 'stills export requires a deck or carousel project');
        if (!r.ok) return sendError(res, 400, r.error);
        job.slides = slides;
        job.sizes = r.sizes;
        job.files = [];
      }
      await putJob(job);
      return sendJson(res, 201, { job });
    }
    return sendError(res, 405, 'method not allowed');
  } catch (e) {
    console.error('exports route:', e);
    return sendError(res, 500, 'exports failed');
  }
}
