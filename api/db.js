// GET /_db  -> { docs: {...}, tombstones: [...] }   (empty when the db object does not exist yet)
// POST /_db { docs: {...} } -> {} (last write wins; see README.md)
// POST /_db { deleted: [...] } -> { ok, deleted, restored } — records
// server-side tombstones for the keys AND drops them from the stored db,
// so a stale device can never push them back (the Dec 2 Joan resurrection:
// the phone's union merge kept the deleted projects and its next full-db
// persist re-uploaded them). `deleted` keys are validated against the known
// doc prefixes; anything else is ignored, never stored.
// POST /_db { restored: [...] } -> { ok, deleted, restored } — clears the
// tombstone for a key (the doc itself must be re-added via `docs` in the
// same call or a later put-db). A plain { docs } POST never creates
// tombstones: a device that has not seen a key yet must not delete it by
// omission.
//
// Collection CRUD (ads + scheduling, DESIGN.md §7) — extends the same
// route, no new route files (12-function Hobby cap is exact):
//   GET  /api/db?collection=campaigns&brand=&status=&platform=
//        -> { campaigns: [doc + metrics, ...] } (newest first)
//   GET  /api/db?collection=campaigns&id=<id>
//        -> { campaign, metrics } (metrics include the progress series)
//   GET  /api/db?collection=schedule&brand=&channel=&status=&from=&to=
//        -> { schedule: [...] } (newest first; from/to are YYYY-MM-DD,
//        compared against scheduledAt)
//   GET  /api/db?collection=schedule&id=<id> -> { schedule: doc }
//   POST /api/db { collection, doc } -> create (no doc.id, 201, server
//        assigns id) or replace (with doc.id, validated wholesale).
//        Unknown collection -> 400. No delete in v1 (campaigns end via
//        status 'ended').
// Collection writes are getDb -> mutate one key -> putDb, exactly the
// projects.js pattern (same race profile — one writer at a time).
import { getDb, putDb, getTombstones, addTombstones, removeTombstones, isAuthenticated, unauthorized, sendJson, sendError } from './_lib/r2.js';
import { validateCampaign, computeCampaignMetrics } from './_lib/ads.js';
import { validateScheduleItem } from './_lib/schedule.js';

const COLLECTIONS = ['campaigns', 'schedule'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Doc keys a tombstone may name: the prefixes the db actually stores.
const KEY_RE = /^(projects|clips|brands|campaigns|schedule)\/[A-Za-z0-9_-]+$/;
function normKeyList(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const k of v) if (typeof k === 'string' && KEY_RE.test(k) && !out.includes(k)) out.push(k);
  return out;
}

function newId(prefix) { return prefix + Math.random().toString(36).slice(2, 14); }
function newestFirst(a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); }

function campaignRows(docs, query) {
  const brand = String(query.brand || '');
  const status = String(query.status || '');
  const platform = String(query.platform || '');
  return Object.entries(docs)
    .filter(([k, d]) => k.startsWith('campaigns/') && d && typeof d === 'object' && d.id)
    .map(([, d]) => d)
    .filter((d) => (!brand || d.brand === brand) && (!status || d.status === status) && (!platform || d.platform === platform))
    .sort(newestFirst)
    .map((d) => ({ ...d, metrics: computeCampaignMetrics(d) }));
}

function scheduleRows(docs, query) {
  const brand = String(query.brand || '');
  const channel = String(query.channel || '');
  const status = String(query.status || '');
  const from = String(query.from || '');
  const to = String(query.to || '');
  if ((from && !DATE_RE.test(from)) || (to && !DATE_RE.test(to))) return { error: 'from/to must be YYYY-MM-DD' };
  return Object.entries(docs)
    .filter(([k, d]) => k.startsWith('schedule/') && d && typeof d === 'object' && d.id)
    .map(([, d]) => d)
    .filter((d) => {
      if (brand && d.brand !== brand) return false;
      if (channel && d.channel !== channel) return false;
      if (status && d.status !== status) return false;
      const day = String(d.scheduledAt || '').slice(0, 10);
      if (from && day < from) return false;
      if (to && day > to) return false;
      return true;
    })
    .sort(newestFirst);
}

export default async function handler(req, res) {
  if (!isAuthenticated(req)) return unauthorized(res);
  try {
    if (req.method === 'GET') {
      const collection = String((req.query && req.query.collection) || '');
      if (!collection) {
        res.setHeader('content-type', 'application/json');
        const { docs } = await getDb();
        const tombs = await getTombstones();
        return res.end(JSON.stringify({ docs, tombstones: Object.keys(tombs).sort() }));
      }
      if (!COLLECTIONS.includes(collection)) return sendError(res, 400, 'unknown collection');
      const { docs } = await getDb();
      const id = String((req.query && req.query.id) || '');
      if (id) {
        const doc = docs[collection + '/' + id];
        if (!doc) return sendError(res, 404, collection === 'campaigns' ? 'campaign not found' : 'schedule item not found');
        if (collection === 'campaigns') {
          return sendJson(res, 200, { campaign: doc, metrics: computeCampaignMetrics(doc) });
        }
        return sendJson(res, 200, { schedule: doc });
      }
      if (collection === 'campaigns') {
        return sendJson(res, 200, { campaigns: campaignRows(docs, req.query || {}) });
      }
      const rows = scheduleRows(docs, req.query || {});
      if (rows && rows.error) return sendError(res, 400, rows.error);
      return sendJson(res, 200, { schedule: rows });
    }
    if (req.method === 'POST') {
      const body = typeof req.body === 'object' && req.body !== null ? req.body : JSON.parse(req.body || '{}');
      if (!body.collection) {
        const deleted = normKeyList(body.deleted);
        const restored = normKeyList(body.restored);
        if (deleted.length || restored.length) {
          // Explicit deletes only: record the tombstones first, then drop
          // the docs. A plain docs-only POST below never does this.
          if (restored.length) await removeTombstones(restored);
          if (deleted.length) await addTombstones(deleted);
          const { docs: cur } = await getDb();
          for (const k of deleted) delete cur[k];
          await putDb({ docs: cur });
          let stripped = [];
          if (body.docs && typeof body.docs === 'object') {
            // A full replace in the same call: putDb strips tombstoned keys.
            const saved = await putDb({ docs: body.docs });
            stripped = Object.keys(body.docs).filter(k => !(k in saved.docs));
          }
          return sendJson(res, 200, { ok: true, deleted, restored, stripped });
        }
        await putDb(body);
        res.setHeader('content-type', 'application/json');
        return res.end('{}');
      }
      const collection = String(body.collection);
      if (!COLLECTIONS.includes(collection)) return sendError(res, 400, 'unknown collection');
      const doc = body.doc;
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return sendError(res, 400, 'doc must be an object');
      const isCampaign = collection === 'campaigns';
      const prefix = collection + '/';
      const now = new Date().toISOString();
      const { docs } = await getDb();
      if (doc.id) {
        // Replace wholesale (validated, like patch-deck).
        const id = String(doc.id);
        if (!/^[cs][a-z0-9]+$/.test(id)) return sendError(res, 400, 'bad id');
        const existing = docs[prefix + id];
        if (!existing) return sendError(res, 404, isCampaign ? 'campaign not found' : 'schedule item not found');
        const v = isCampaign ? validateCampaign(doc) : validateScheduleItem(doc);
        if (!v.ok) return sendError(res, 400, v.error);
        const saved = isCampaign ? v.campaign : v.item;
        saved.id = id;
        saved.createdAt = existing.createdAt || saved.createdAt || now;
        saved.updatedAt = now;
        docs[prefix + id] = saved;
        await putDb({ docs });
        if (isCampaign) return sendJson(res, 200, { campaign: saved, metrics: computeCampaignMetrics(saved) });
        return sendJson(res, 200, { schedule: saved });
      }
      // Create (server assigns id).
      const v = isCampaign ? validateCampaign(doc) : validateScheduleItem(doc);
      if (!v.ok) return sendError(res, 400, v.error);
      const saved = isCampaign ? v.campaign : v.item;
      saved.id = newId(isCampaign ? 'c' : 's');
      saved.createdAt = now;
      saved.updatedAt = null;
      docs[prefix + saved.id] = saved;
      await putDb({ docs });
      if (isCampaign) return sendJson(res, 201, { campaign: saved, metrics: computeCampaignMetrics(saved) });
      return sendJson(res, 201, { schedule: saved });
    }
    res.statusCode = 405;
    return res.end('method not allowed');
  } catch (e) {
    console.error('db route:', e);
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ error: 'db failed' }));
  }
}
