// Operator API — one export job.
//   GET  /api/exports/<id>
//        -> { job } — when status is 'done', job.downloadUrl is
//           /api/exports/<id>/file (a 302 to a presigned R2 GET URL) for a
//           video job; for a stills job job.downloadUrls is one
//           /api/exports/<id>/file?slide=<i>[&size=<size>] URL per
//           slide × size (the tiktok size omits &size= — it is the default).
//   POST /api/exports/<id> { action: 'upload-url' }
//        -> { uploadUrl, key } — presigned R2 PUT for the finished MP4.
//           The renderer PUTs the MP4 bytes straight to R2 (video/mp4),
//           never through this function (4.5 MB serverless body cap).
//        { action: 'upload-url', slide: i, size? } on a stills job
//        -> { uploadUrl, key, slide, size } — presigned R2 PUT for slide
//           i's PNG at that size (image/png); the slide entry is recorded
//           on the job. size defaults to 'tiktok' and must be one of the
//           job's sizes. Keys: exports/<id>-s<i>.png for tiktok (the
//           legacy key), exports/<id>-s<i>-<size>.png for the other sizes
//           — see api/_lib/deck.js stillSizeKey.
//   POST /api/exports/<id> { action: 'complete' }
//        -> verifies the MP4 object exists in R2 (video job) or that ALL
//           slide × size PNGs exist (stills job), then status 'done'.
//   POST /api/exports/<id> { action: 'fail', error? }
//        -> status 'failed' (render crashed, was cancelled, timed out).
//
// The render step itself is NOT here: it happens in a browser. The honest
// split is: API queues + records + serves finished files; a browser renders.
// See README.md "Operator API" for who renders and how.
// Auth: browser password cookie OR `Authorization: Bearer <NX_OPERATOR_KEY>`.
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { isAuthenticated, unauthorized, sendJson, sendError, readJsonBody, presignPut, getS3, bucket } from '../_lib/r2.js';
import { getJob, putJob, jobFileKey, jobFileExists } from '../_lib/jobs.js';
import { STILL_SIZES, stillSizeKey } from '../_lib/deck.js';

// The sizes this job renders. Jobs queued before the sizes feature have no
// `sizes` field — they are legacy single-size (tiktok) jobs.
function jobSizes(job) {
  return Array.isArray(job.sizes) && job.sizes.length ? job.sizes : ['tiktok'];
}

// HeadObject for one slide × size PNG. (api/_lib/jobs.js only knows the
// legacy tiktok key, so the sized check lives here, next to its use.)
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

function slideUrls(id, n, sizes) {
  const out = [];
  for (let i = 0; i < n; i++) {
    for (const size of sizes) {
      out.push(`/api/exports/${id}/file?slide=${i}` + (size === 'tiktok' ? '' : `&size=${size}`));
    }
  }
  return out;
}

export default async function handler(req, res) {
  if (!isAuthenticated(req)) return unauthorized(res);
  const id = String((req.query && req.query.id) || '');
  if (!/^x[a-z0-9]+$/.test(id)) return sendError(res, 404, 'job not found');
  try {
    const job = await getJob(id);
    if (!job) return sendError(res, 404, 'job not found');
    if (req.method === 'GET') {
      const out = { ...job };
      if (job.status === 'done' && job.kind === 'stills') out.downloadUrls = slideUrls(id, job.slides || 0, jobSizes(job));
      else if (job.status === 'done') out.downloadUrl = `/api/exports/${id}/file`;
      return sendJson(res, 200, { job: out });
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      const action = String(body.action || '');
      if (action === 'upload-url') {
        if (job.status === 'done') return sendError(res, 409, 'job already done');
        if (body.slide !== undefined) {
          if (job.kind !== 'stills') return sendError(res, 400, 'slide upload-url is only for stills jobs');
          const i = body.slide;
          if (!Number.isInteger(i) || i < 0 || i >= (job.slides || 0)) {
            return sendError(res, 400, `slide must be an integer 0–${(job.slides || 0) - 1}`);
          }
          const size = body.size === undefined ? 'tiktok' : String(body.size);
          if (!STILL_SIZES.includes(size)) return sendError(res, 400, `size must be one of ${STILL_SIZES.join(', ')}`);
          const sizes = jobSizes(job);
          if (!sizes.includes(size)) return sendError(res, 400, `size ${size} is not in this job's sizes (${sizes.join(', ')})`);
          const key = stillSizeKey(id, i, size);
          const uploadUrl = await presignPut(key, 'image/png', 3600);
          // Record the slide entry on the job (re-issuing replaces it).
          job.files = (job.files || []).filter((f) => !(f.slide === i && (f.size || 'tiktok') === size));
          job.files.push({ slide: i, size, key, uploadedAt: new Date().toISOString() });
          job.files.sort((a, b) => (a.slide - b.slide) || String(a.size || '').localeCompare(String(b.size || '')));
          await putJob(job);
          return sendJson(res, 200, { uploadUrl, key, slide: i, size });
        }
        const uploadUrl = await presignPut(jobFileKey(id), 'video/mp4', 3600);
        return sendJson(res, 200, { uploadUrl, key: jobFileKey(id) });
      }
      if (action === 'complete') {
        if (job.kind === 'stills') {
          const sizes = jobSizes(job);
          const missing = [];
          let total = 0;
          for (let i = 0; i < (job.slides || 0); i++) {
            for (const size of sizes) {
              const found = await stillFileExists(id, i, size);
              if (!found.exists) missing.push(`slide ${i} (${size})`);
              else total += found.size;
            }
          }
          if (missing.length) return sendError(res, 409, `slide PNGs missing for: ${missing.join(', ')} — PUT each to its upload-url first`);
          job.status = 'done';
          job.fileSize = total;
          await putJob(job);
          return sendJson(res, 200, { job: { ...job, downloadUrls: slideUrls(id, job.slides, sizes) } });
        }
        const found = await jobFileExists(id);
        if (!found.exists) return sendError(res, 409, 'no finished file uploaded yet — PUT the MP4 to the upload-url first');
        job.status = 'done';
        job.fileSize = found.size;
        await putJob(job);
        return sendJson(res, 200, { job: { ...job, downloadUrl: `/api/exports/${id}/file` } });
      }
      if (action === 'fail') {
        job.status = 'failed';
        if (typeof body.error === 'string' && body.error) job.error = body.error.slice(0, 500);
        await putJob(job);
        return sendJson(res, 200, { job });
      }
      return sendError(res, 400, "action must be 'upload-url', 'complete' or 'fail'");
    }
    return sendError(res, 405, 'method not allowed');
  } catch (e) {
    console.error('export job route:', e);
    return sendError(res, 500, 'export job failed');
  }
}
