// Operator API — download a finished export.
//   GET /api/exports/<id>/file -> 302 to a short-lived presigned R2 GET URL (1h)
// Only when the job is 'done'. Otherwise 409 (not ready) or 404 (no such job).
// The bucket stays private: no permanent public URL for any finished video.
// Stills jobs: ?slide=N[&size=<size>] -> 302 to that slide's PNG at that
// size (size defaults to 'tiktok'); without ?slide=, 200 JSON
// { job, downloadUrls } — one presigned GET per slide × size.
// Auth: browser password cookie OR `Authorization: Bearer <NX_OPERATOR_KEY>`.
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { isAuthenticated, unauthorized, sendJson, sendError, presignGet, getS3, bucket } from '../../_lib/r2.js';
import { getJob, jobFileKey, jobFileExists } from '../../_lib/jobs.js';
import { STILL_SIZES, stillSizeKey } from '../../_lib/deck.js';

// The sizes this job renders. Jobs queued before the sizes feature have no
// `sizes` field — they are legacy single-size (tiktok) jobs.
function jobSizes(job) {
  return Array.isArray(job.sizes) && job.sizes.length ? job.sizes : ['tiktok'];
}

// HeadObject for one slide × size PNG (see api/exports/[id].js —
// api/_lib/jobs.js only knows the legacy tiktok key).
async function stillFileExists(id, i, size) {
  const client = getS3();
  try {
    const h = await client.send(new HeadObjectCommand({ Bucket: bucket(), Key: stillSizeKey(id, i, size) }));
    return { exists: true, size: h.ContentLength || 0 };
  } catch (e) {
    if (e && (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404)) return { exists: false, size: 0 };
    throw e;
  }
}

export default async function handler(req, res) {
  if (!isAuthenticated(req)) return unauthorized(res);
  const id = String((req.query && req.query.id) || '');
  if (!/^x[a-z0-9]+$/.test(id)) return sendError(res, 404, 'job not found');
  if (req.method !== 'GET') return sendError(res, 405, 'method not allowed');
  try {
    const job = await getJob(id);
    if (!job) return sendError(res, 404, 'job not found');
    if (job.status !== 'done') {
      res.statusCode = 409;
      return sendJson(res, 409, { error: `export not ready (status: ${job.status})` });
    }
    if (job.kind === 'stills') {
      const n = job.slides || 0;
      const sizes = jobSizes(job);
      const sizeRaw = req.query && req.query.size;
      const size = sizeRaw === undefined || sizeRaw === '' ? 'tiktok' : String(sizeRaw);
      if (!STILL_SIZES.includes(size)) return sendError(res, 400, `size must be one of ${STILL_SIZES.join(', ')}`);
      if (!sizes.includes(size)) return sendError(res, 400, `size ${size} is not in this job's sizes (${sizes.join(', ')})`);
      const slideRaw = req.query && req.query.slide;
      if (slideRaw !== undefined && slideRaw !== '') {
        const i = Number(slideRaw);
        if (!Number.isInteger(i) || i < 0 || i >= n) return sendError(res, 400, `slide must be an integer 0–${n - 1}`);
        const found = await stillFileExists(id, i, size);
        if (!found.exists) return sendError(res, 404, 'slide file missing');
        const url = await presignGet(stillSizeKey(id, i, size), 3600);
        res.statusCode = 302;
        res.setHeader('location', url);
        res.setHeader('cache-control', 'no-store');
        return res.end();
      }
      // No ?slide= — return one presigned GET per slide × size.
      const downloadUrls = [];
      for (let i = 0; i < n; i++) {
        for (const s of sizes) {
          const found = await stillFileExists(id, i, s);
          if (!found.exists) return sendError(res, 404, `slide file missing for slide ${i} (${s})`);
          downloadUrls.push(await presignGet(stillSizeKey(id, i, s), 3600));
        }
      }
      return sendJson(res, 200, { job, downloadUrls });
    }
    const found = await jobFileExists(id);
    if (!found.exists) return sendError(res, 404, 'finished file missing');
    const url = await presignGet(jobFileKey(id), 3600);
    res.statusCode = 302;
    res.setHeader('location', url);
    res.setHeader('cache-control', 'no-store');
    return res.end();
  } catch (e) {
    console.error('export file route:', e);
    return sendError(res, 500, 'export file failed');
  }
}
