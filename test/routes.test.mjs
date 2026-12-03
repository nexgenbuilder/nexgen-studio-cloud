// Route tests for the NexGen Studio cloud deployment. No real R2, no network:
// a real S3Client with fake credentials has its `send` patched to an
// in-memory store, so presigned-URL generation (pure HMAC signing) is
// genuinely exercised while storage ops hit the fake.
// Run: npm test   (or: node test/routes.test.mjs)
import { createHash } from 'node:crypto';
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command, HeadObjectCommand } from '@aws-sdk/client-s3';

process.env.R2_ACCOUNT_ID = 'test-account';
process.env.R2_ACCESS_KEY_ID = 'test-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
process.env.R2_BUCKET = 'test-bucket';
process.env.STUDIO_PASSWORD = 'test-password';
process.env.NX_OPERATOR_KEY = 'test-operator-key';

// ---- in-memory fake R2 -------------------------------------------------
const store = new Map(); // key -> { body: Buffer, contentType: string }
const s3 = new S3Client({
  region: 'auto',
  endpoint: 'https://test-account.r2.cloudflarestorage.com',
  credentials: { accessKeyId: 'test-key', secretAccessKey: 'test-secret' },
});
s3.send = async (cmd) => {
  const input = cmd.input || {};
  if (cmd instanceof PutObjectCommand) {
    const body = Buffer.isBuffer(input.Body) ? input.Body : Buffer.from(String(input.Body ?? ''));
    store.set(input.Key, { body, contentType: input.ContentType || '' });
    return { $metadata: { httpStatusCode: 200 } };
  }
  if (cmd instanceof GetObjectCommand) {
    const obj = store.get(input.Key);
    if (!obj) { const e = new Error('NoSuchKey'); e.name = 'NoSuchKey'; e.$metadata = { httpStatusCode: 404 }; throw e; }
    return { Body: { transformToString: async () => obj.body.toString('utf8') }, ContentType: obj.contentType };
  }
  if (cmd instanceof DeleteObjectCommand) { store.delete(input.Key); return {}; }
  if (cmd instanceof HeadObjectCommand) {
    const obj = store.get(input.Key);
    if (!obj) { const e = new Error('NotFound'); e.name = 'NotFound'; e.$metadata = { httpStatusCode: 404 }; throw e; }
    return { ContentLength: obj.body.length };
  }
  if (cmd instanceof ListObjectsV2Command) {
    const contents = [...store.keys()]
      .filter((k) => k.startsWith(input.Prefix || ''))
      .map((k) => ({ Key: k, Size: store.get(k).body.length }));
    return { Contents: contents, IsTruncated: false };
  }
  throw new Error('unexpected command ' + cmd.constructor.name);
};
globalThis.__NX_R2_OVERRIDE__ = s3;

// ---- mock req/res -------------------------------------------------------
function mockRes() {
  const res = { statusCode: 200, headers: {}, body: '' };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.end = (data) => { res.body = data || ''; };
  return res;
}
function req({ method = 'GET', cookie = '', query = {}, body = undefined, bearer = '' } = {}) {
  const headers = { cookie };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  return { method, headers, query, body };
}
const sha = (s) => createHash('sha256').update(s).digest('hex');
const authCookie = `nx-auth=${sha('test-password')}`;
const authed = (extra = {}) => req({ cookie: authCookie, ...extra });
const oper = (extra = {}) => req({ bearer: 'test-operator-key', ...extra });

// ---- tiny test runner ---------------------------------------------------
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' — ' + (e && e.message)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assert failed'); }
function assertEq(a, b, msg) { if (a !== b) throw new Error(`${msg || 'not equal'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`); }

const db = (await import('../api/db.js')).default;
const up = (await import('../api/up.js')).default;
const assets = (await import('../api/assets.js')).default;
const blob = (await import('../api/blob.js')).default;
const login = (await import('../api/login.js')).default;
const projects = (await import('../api/projects.js')).default;
const projectOne = (await import('../api/projects/[id].js')).default;
const exportsList = (await import('../api/exports.js')).default;
const exportOne = (await import('../api/exports/[id].js')).default;
const exportFile = (await import('../api/exports/[id]/file.js')).default;
const importBatch = (await import('../api/import-batch.js')).default;
const storage = (await import('../api/storage.js')).default;
const { validateDeck, deckToTL } = await import('../api/_lib/deck.js');
const { validateCarousel, cardToSlot, resolveCarouselSizes } = await import('../api/_lib/carousel.js');
const { isAuthorized } = await import('../middleware.js');
const middlewareDefault = (await import('../middleware.js')).default;

console.log('db route');
await t('GET /_db unauthenticated -> 401', async () => {
  const res = mockRes(); await db(req(), res);
  assertEq(res.statusCode, 401);
});
await t('GET /_db empty store -> {docs:{}, tombstones:[]}', async () => {
  const res = mockRes(); await db(authed(), res);
  assertEq(res.statusCode, 200); assertEq(res.body, JSON.stringify({ docs: {}, tombstones: [] }));
});
await t('POST /_db then GET returns the docs', async () => {
  const docs = { 'projects/p1': { id: 'p1', name: 'Job Walkthrough' }, 'clips/c1': { id: 'c1', asset: 'a123' } };
  let res = mockRes(); await db(authed({ method: 'POST', body: { docs } }), res);
  assertEq(res.statusCode, 200);
  res = mockRes(); await db(authed(), res);
  assertEq(JSON.parse(res.body).docs['projects/p1'].name, 'Job Walkthrough');
});
await t('POST /_db with garbage body stores empty docs (fail safe)', async () => {
  const res = mockRes(); await db(authed({ method: 'POST', body: { nope: 1 } }), res);
  assertEq(res.statusCode, 200);
  const get = mockRes(); await db(authed(), get);
  assertEq(JSON.stringify(JSON.parse(get.body).docs), '{}');
});

console.log('tombstones (Dec 2 Joan resurrection)');
await t('POST /_db {deleted} drops the docs and lists the tombstones', async () => {
  let res = mockRes();
  await db(authed({ method: 'POST', body: { docs: { 'projects/pa': { id: 'pa', name: 'A' }, 'projects/pb': { id: 'pb', name: 'B' }, 'clips/c1': { id: 'c1' } } } }), res);
  assertEq(res.statusCode, 200);
  res = mockRes();
  await db(authed({ method: 'POST', body: { deleted: ['projects/pa', 'projects/pb'] } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.deleted.length, 2);
  res = mockRes(); await db(authed(), res);
  const got = JSON.parse(res.body);
  assert(!got.docs['projects/pa'] && !got.docs['projects/pb'], 'deleted projects gone from GET');
  assert(got.docs['clips/c1'], 'untouched clip stays');
  assert(got.tombstones.includes('projects/pa') && got.tombstones.includes('projects/pb'), 'tombstones listed');
});
await t('a stale full-db POST cannot resurrect a tombstoned project', async () => {
  // The phone's next persist after the delete: its local copy still has pa.
  const res = mockRes();
  await db(authed({ method: 'POST', body: { docs: { 'projects/pa': { id: 'pa', name: 'A' }, 'projects/pb': { id: 'pb', name: 'B' }, 'clips/c1': { id: 'c1' } } } }), res);
  assertEq(res.statusCode, 200);
  const get = mockRes(); await db(authed(), get);
  const got = JSON.parse(get.body);
  assert(!got.docs['projects/pa'] && !got.docs['projects/pb'], 'stale upload stripped on write');
  assert(got.docs['clips/c1'], 'live clip survives the stale upload');
});
await t('GET strips a tombstoned doc written straight to the store (race)', async () => {
  // Stale upload landed BEFORE the tombstone was recorded.
  store.set('db.json', { body: Buffer.from(JSON.stringify({ docs: { 'projects/pa': { id: 'pa', name: 'A' }, 'clips/c1': { id: 'c1' } } })), contentType: 'application/json' });
  const res = mockRes(); await db(authed(), res);
  const got = JSON.parse(res.body);
  assert(!got.docs['projects/pa'], 'tombstoned doc never served');
  assert(got.docs['clips/c1'], 'other docs still served');
  // A later write through putDb drops it for good.
  const w = mockRes();
  await db(authed({ method: 'POST', body: { docs: { 'projects/pa': { id: 'pa', name: 'A' }, 'clips/c1': { id: 'c1' } } } }), w);
  const stored = JSON.parse(store.get('db.json').body.toString('utf8'));
  assert(!stored.docs['projects/pa'], 'putDb strips tombstoned keys');
});
await t('POST /_db {deleted} with a bad key ignores it; {restored} lets the doc live again', async () => {
  let res = mockRes();
  await db(authed({ method: 'POST', body: { deleted: ['bogus', 'projects/pa', 42] } }), res);
  assertEq(res.statusCode, 200);
  assertEq(JSON.parse(res.body).deleted.length, 1);
  res = mockRes();
  await db(authed({ method: 'POST', body: { restored: ['projects/pa'], docs: { 'projects/pa': { id: 'pa', name: 'A restored' }, 'clips/c1': { id: 'c1' } } } }), res);
  assertEq(res.statusCode, 200);
  const get = mockRes(); await db(authed(), get);
  const got = JSON.parse(get.body);
  assertEq(got.docs['projects/pa'].name, 'A restored');
  assert(!got.tombstones.includes('projects/pa'), 'tombstone cleared');
});

console.log('up route');
await t('POST /_up unauthenticated -> 401', async () => {
  const res = mockRes(); await up(req({ method: 'POST', body: { name: 'x.mp4', type: 'video/mp4', size: 100 } }), res);
  assertEq(res.statusCode, 401);
});
await t('POST /_up rejects non media type', async () => {
  const res = mockRes(); await up(authed({ method: 'POST', body: { name: 'x.exe', type: 'application/octet-stream', size: 100 } }), res);
  assertEq(res.statusCode, 400);
});
await t('POST /_up accepts 200 MB (cap is 1 GB now)', async () => {
  const res = mockRes(); await up(authed({ method: 'POST', body: { name: 'x.mp4', type: 'video/mp4', size: 200 * 1024 * 1024 } }), res);
  assertEq(res.statusCode, 200);
});
await t('POST /_up rejects over 1 GB', async () => {
  const res = mockRes(); await up(authed({ method: 'POST', body: { name: 'x.mp4', type: 'video/mp4', size: 2 * 1024 * 1024 * 1024 } }), res);
  assertEq(res.statusCode, 400);
});
let assetId;
await t('POST /_up returns id + presigned PUT url + stable /_blob url', async () => {
  const res = mockRes();
  await up(authed({ method: 'POST', body: { name: 'my clip.mp4', type: 'video/mp4', size: 12345678 } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assert(/^a[0-9a-z]+$/.test(j.id), 'id shape ' + j.id);
  assert(j.uploadUrl.includes('test-account.r2.cloudflarestorage.com'), 'upload url host');
  assert(j.uploadUrl.includes('X-Amz-Signature='), 'upload url is signed');
  assert(j.uploadUrl.includes('assets%2F' + j.id + '-') || j.uploadUrl.includes('assets/' + j.id + '-'), 'upload url key');
  assertEq(j.url, '/_blob/' + j.id);
  assetId = j.id;
});

console.log('assets + blob routes');
// Simulate the browser completing the PUT: the object now exists in R2.
store.set(`assets/${assetId}-my_clip.mp4`, { body: Buffer.alloc(12345678, 0), contentType: 'video/mp4' });
await t('GET /_assets lists the uploaded asset', async () => {
  const res = mockRes(); await assets(authed(), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.assets.length, 1);
  assertEq(j.assets[0].id, assetId);
  assertEq(j.assets[0].name, 'my_clip.mp4');
  assertEq(j.assets[0].size, 12345678);
  assertEq(j.assets[0].url, '/_blob/' + assetId);
});
await t('GET /_blob/<id> 302s to a signed R2 GET url', async () => {
  const res = mockRes(); await blob(authed({ query: { id: assetId } }), res);
  assertEq(res.statusCode, 302);
  assert(res.headers.location.includes('test-account.r2.cloudflarestorage.com'), 'redirect host');
  assert(res.headers.location.includes('X-Amz-Signature='), 'redirect is signed');
});
await t('GET /_blob/<missing> -> 404', async () => {
  const res = mockRes(); await blob(authed({ query: { id: 'anope' } }), res);
  assertEq(res.statusCode, 404);
});
await t('DELETE /_blob/<id> removes it, then GET 404s', async () => {
  let res = mockRes(); await blob(authed({ method: 'DELETE', query: { id: assetId } }), res);
  assertEq(res.statusCode, 200); assertEq(res.body, 'ok');
  res = mockRes(); await blob(authed({ query: { id: assetId } }), res);
  assertEq(res.statusCode, 404);
});

console.log('login route');
await t('wrong password -> 302 back to login with error', async () => {
  const res = mockRes(); await login(req({ method: 'POST', body: { password: 'nope' } }), res);
  assertEq(res.statusCode, 302);
  assertEq(res.headers.location, '/login.html?error=1');
  assert(!res.headers['set-cookie'], 'no cookie on failure');
});
await t('right password (JSON) -> 302 to / with auth cookie', async () => {
  const res = mockRes(); await login(req({ method: 'POST', body: { password: 'test-password' } }), res);
  assertEq(res.statusCode, 302);
  assertEq(res.headers.location, '/');
  assert(res.headers['set-cookie'].includes('nx-auth=' + sha('test-password')), 'cookie is sha256, not raw password');
  assert(res.headers['set-cookie'].includes('HttpOnly'), 'HttpOnly flag');
});
await t('right password (urlencoded form stream) -> 302 to /', async () => {
  const res = mockRes();
  const streamReq = { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: undefined };
  streamReq.on = (ev, cb) => {
    if (ev === 'data') cb('password=test-password');
    if (ev === 'end') cb();
  };
  await login(streamReq, res);
  assertEq(res.statusCode, 302); assertEq(res.headers.location, '/');
});

console.log('middleware auth check');
await t('isAuthorized: no cookie -> false', async () => {
  assertEq(await isAuthorized(new Request('https://studio.example/')), false);
});
await t('isAuthorized: wrong cookie -> false', async () => {
  assertEq(await isAuthorized(new Request('https://studio.example/', { headers: { cookie: 'nx-auth=deadbeef' } })), false);
});
await t('isAuthorized: correct cookie -> true', async () => {
  assertEq(await isAuthorized(new Request('https://studio.example/', { headers: { cookie: authCookie } })), true);
});
await t('isAuthorized: no password configured -> false (fail closed)', async () => {
  const saved = process.env.STUDIO_PASSWORD; delete process.env.STUDIO_PASSWORD;
  try { assertEq(await isAuthorized(new Request('https://studio.example/', { headers: { cookie: authCookie } })), false); }
  finally { process.env.STUDIO_PASSWORD = saved; }
});

console.log('operator auth (Bearer) on existing routes');
await t('db GET with valid Bearer -> 200', async () => {
  const res = mockRes(); await db(oper(), res);
  assertEq(res.statusCode, 200);
});
await t('db GET with wrong Bearer -> 401', async () => {
  const res = mockRes(); await db(oper({ bearer: 'wrong-key' }), res);
  assertEq(res.statusCode, 401);
});
await t('db GET with Bearer but no operator key configured -> 401', async () => {
  const saved = process.env.NX_OPERATOR_KEY; delete process.env.NX_OPERATOR_KEY;
  try { const res = mockRes(); await db(oper(), res); assertEq(res.statusCode, 401); }
  finally { process.env.NX_OPERATOR_KEY = saved; }
});

console.log('projects API');
let projectId;
await t('POST /api/projects without templateId -> 400', async () => {
  const res = mockRes(); await projects(oper({ method: 'POST', body: {} }), res);
  assertEq(res.statusCode, 400);
});
await t('POST /api/projects creates a project mirroring the studio shape', async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { templateId: 'walkx_h', name: 'Test Walk', text: { sub: 'Hello' } } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assert(/^p[0-9a-z]+$/.test(j.project.id), 'id shape ' + j.project.id);
  assertEq(j.project.tpl, 'walkx_h');
  assertEq(j.project.brand, 'dpg');
  assertEq(j.project.name, 'Test Walk');
  assertEq(JSON.stringify(j.project.text), JSON.stringify({ sub: 'Hello' }));
  assertEq(JSON.stringify(j.project.shot), '{}');
  assertEq(j.project.saved, true);
  projectId = j.project.id;
});
await t('GET /api/projects lists it (cookie auth also works)', async () => {
  const res = mockRes(); await projects(authed(), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assert(j.projects.some((p) => p.id === projectId && p.tpl === 'walkx_h'), 'project in list');
});
await t('GET /api/projects/<id> returns the full doc', async () => {
  const res = mockRes(); await projectOne(oper({ query: { id: projectId } }), res);
  assertEq(res.statusCode, 200);
  assertEq(JSON.parse(res.body).project.id, projectId);
});
await t('GET /api/projects/<missing> -> 404', async () => {
  const res = mockRes(); await projectOne(oper({ query: { id: 'pnope123' } }), res);
  assertEq(res.statusCode, 404);
});
await t('PATCH merges text/shot per-key without wiping the rest', async () => {
  let res = mockRes();
  await projectOne(oper({ method: 'PATCH', query: { id: projectId }, body: { shot: { s1: { c: 'clip123', in: 0 } }, text: { cta: 'Book now' } } }), res);
  assertEq(res.statusCode, 200);
  let j = JSON.parse(res.body);
  assertEq(j.project.text.sub, 'Hello');
  assertEq(j.project.text.cta, 'Book now');
  assertEq(j.project.shot.s1.c, 'clip123');
  res = mockRes();
  await projectOne(oper({ method: 'PATCH', query: { id: projectId }, body: { text: { sub: 'Changed' } } }), res);
  j = JSON.parse(res.body);
  assertEq(j.project.text.sub, 'Changed');
  assertEq(j.project.text.cta, 'Book now');
  assertEq(j.project.shot.s1.c, 'clip123');
});
await t('PATCH with a bad shot value -> 400', async () => {
  const res = mockRes();
  await projectOne(oper({ method: 'PATCH', query: { id: projectId }, body: { shot: { s1: 'not-an-object' } } }), res);
  assertEq(res.statusCode, 400);
});

console.log('exports API');
let jobId;
await t('POST /api/exports with unknown project -> 404', async () => {
  const res = mockRes(); await exportsList(oper({ method: 'POST', body: { projectId: 'pnope123' } }), res);
  assertEq(res.statusCode, 404);
});
await t('POST /api/exports queues a job', async () => {
  const res = mockRes(); await exportsList(oper({ method: 'POST', body: { projectId } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assert(/^x[0-9a-z]+$/.test(j.job.id), 'job id shape');
  assertEq(j.job.status, 'queued');
  assertEq(j.job.projectId, projectId);
  jobId = j.job.id;
});
await t('GET /api/exports lists the queued job', async () => {
  const res = mockRes(); await exportsList(oper({ query: { status: 'queued' } }), res);
  assertEq(res.statusCode, 200);
  assert(JSON.parse(res.body).jobs.some((j) => j.id === jobId), 'job in list');
});
await t('GET /api/exports/<id> returns the job without downloadUrl while queued', async () => {
  const res = mockRes(); await exportOne(oper({ query: { id: jobId } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body).job;
  assertEq(j.status, 'queued');
  assert(!j.downloadUrl, 'no downloadUrl before done');
});
await t('GET /api/exports/<id>/file while queued -> 409', async () => {
  const res = mockRes(); await exportFile(oper({ query: { id: jobId } }), res);
  assertEq(res.statusCode, 409);
});
let uploadUrl;
await t("POST action 'upload-url' returns a presigned PUT for the MP4", async () => {
  const res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobId }, body: { action: 'upload-url' } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assert(j.uploadUrl.includes('test-account.r2.cloudflarestorage.com'), 'upload host');
  assert(j.uploadUrl.includes('X-Amz-Signature='), 'upload is signed');
  assertEq(j.key, `exports/${jobId}.mp4`);
  uploadUrl = j.uploadUrl;
  assert(uploadUrl.includes('exports%2F' + jobId + '.mp4') || uploadUrl.includes(`exports/${jobId}.mp4`), 'upload key');
});
await t("POST action 'complete' before any file -> 409", async () => {
  const res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobId }, body: { action: 'complete' } }), res);
  assertEq(res.statusCode, 409);
});
// Simulate the renderer PUTting the finished MP4 to R2.
store.set(`exports/${jobId}.mp4`, { body: Buffer.alloc(1234567, 0), contentType: 'video/mp4' });
await t("POST action 'complete' after upload -> done with downloadUrl", async () => {
  const res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobId }, body: { action: 'complete' } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body).job;
  assertEq(j.status, 'done');
  assertEq(j.fileSize, 1234567);
  assertEq(j.downloadUrl, `/api/exports/${jobId}/file`);
});
await t('GET /api/exports/<id>/file when done -> 302 to signed R2 GET', async () => {
  const res = mockRes(); await exportFile(oper({ query: { id: jobId } }), res);
  assertEq(res.statusCode, 302);
  assert(res.headers.location.includes('test-account.r2.cloudflarestorage.com'), 'file host');
  assert(res.headers.location.includes('X-Amz-Signature='), 'file url is signed');
});
await t("POST action 'fail' marks a job failed", async () => {
  let res = mockRes(); await exportsList(oper({ method: 'POST', body: { projectId } }), res);
  const jid = JSON.parse(res.body).job.id;
  res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jid }, body: { action: 'fail', error: 'browser crashed' } }), res);
  assertEq(res.statusCode, 200);
  assertEq(JSON.parse(res.body).job.status, 'failed');
  assertEq(JSON.parse(res.body).job.error, 'browser crashed');
});

console.log('deck model + stills exports');
const deck3 = {
  move: 'ring', size: 'tall', crad: 24,
  slides: [
    { headline: 'Backyards, built right', hi: 'built right', body: 'Design-build outdoor living.', kicker: 'DPG OUTDOOR LIVING', image: 'cabc', spot: 2 },
    { headline: 'Pools and patios', body: 'Second slide.', spot: 3 },
    { headline: 'Book a consult', body: 'Call us.', kicker: 'DPG', spot: 5 },
  ],
};
await t('validateDeck: valid deck normalizes defaults', async () => {
  const v = validateDeck({ slides: [{ headline: 'Hi' }] });
  assertEq(v.ok, true);
  assertEq(v.deck.move, 'slide');
  assertEq(v.deck.size, 'small');
  assertEq(v.deck.crad, 48);
  assertEq(v.deck.slides[0].spot, 3);
  assertEq(v.deck.slides[0].id, 's1');
  assertEq(v.deck.slides[0].bg, 'ink');
});
await t('validateDeck: rejects bad decks', async () => {
  const bad = [
    { slides: [] },
    { slides: Array.from({ length: 21 }, () => ({ headline: 'x' })) },
    { move: 'spin', slides: [{ headline: 'x' }] },
    { size: 'huge', slides: [{ headline: 'x' }] },
    { crad: 121, slides: [{ headline: 'x' }] },
    { slides: [{ headline: 'x'.repeat(91) }] },
    { slides: [{ headline: 'x', body: 'y'.repeat(281) }] },
    { slides: [{ headline: 'x', kicker: 'k'.repeat(41) }] },
    { slides: [{ headline: 'x', spot: 0.4 }] },
    { slides: [{ headline: 'x', spot: 31 }] },
    { slides: [{ headline: 'x', image: 123 }] },
    { slides: [{ headline: 'x', bg: 'neon' }] },
    { slides: [{ headline: 'x', fit: 'zoom' }] },
    'not-an-object',
  ];
  for (const d of bad) {
    const v = validateDeck(d);
    assertEq(v.ok, false, 'should reject ' + JSON.stringify(d).slice(0, 60));
    assert(typeof v.error === 'string' && v.error.length > 0, 'error message present');
  }
});
await t('validateDeck: hi kept when a substring, dropped otherwise', async () => {
  const v = validateDeck({ slides: [{ headline: 'Backyards, built right', hi: 'built right' }, { headline: 'Plain', hi: 'missing' }] });
  assertEq(v.ok, true);
  assertEq(v.deck.slides[0].hi, 'built right');
  assertEq(v.deck.slides[1].hi, '');
});
await t('deckToTL: one carousel container + kinetic end card + logobug', async () => {
  const tl = deckToTL(validateDeck(deck3).deck, 'dpg');
  assertEq(tl.v, 1);
  assertEq(tl.main.length, 2);
  const c = tl.main[0];
  assertEq(c.type, 'container'); assertEq(c.layout, 'carousel');
  assertEq(c.ctype, 'ring'); assertEq(c.csize, 'tall'); assertEq(c.crad, 24);
  assertEq(c.d, 10); // 2 + 3 + 5
  assertEq(c.zones.length, 3);
  assert(c.zones.every((z) => z.kind === 'slide'), 'all zones are slides');
  assertEq(c.zones[0].spot, 2); assertEq(c.zones[2].spot, 5);
  assertEq(c.zones[0].headline, 'Backyards, built right');
  assertEq(tl.main[1].type, 'end'); assertEq(tl.main[1].style, 'kinetic'); assertEq(tl.main[1].d, 4);
  assertEq(tl.layers.length, 1);
  assertEq(tl.layers[0].type, 'logobug'); assertEq(tl.layers[0].t0, 0); assertEq(tl.layers[0].d, 10);
  assertEq(tl.music.bed, 'lounge');
});
await t("deckToTL: image slides fit 'blur'; 'fill' only off-DPG when explicit", async () => {
  const withImg = validateDeck({ slides: [{ headline: 'A', image: 'cabc' }, { headline: 'B', image: 'cdef', fit: 'fill' }] }).deck;
  const dpg = deckToTL(withImg, 'dpg');
  assertEq(dpg.main[0].zones[0].fit, 'blur');
  assertEq(dpg.main[0].zones[1].fit, 'blur'); // DPG: explicit fill is overridden
  const web = deckToTL(withImg, 'webflix');
  assertEq(web.main[0].zones[1].fit, 'fill');
  const noImg = deckToTL(validateDeck({ slides: [{ headline: 'A' }] }).deck, 'dpg');
  assert(!('fit' in noImg.main[0].zones[0]), 'no fit on text-only slide');
});
let deckProjectId;
await t('POST /api/projects with deck -> 201, kind deck, tpl free, tl derived', async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { deck: deck3, brand: 'dpg', name: 'Deck · Test' } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assertEq(j.project.kind, 'deck');
  assertEq(j.project.tpl, 'free');
  assertEq(j.project.brand, 'dpg');
  assertEq(j.project.name, 'Deck · Test');
  assertEq(j.project.tl.main[0].ctype, 'ring');
  assertEq(j.project.tl.main[0].zones.length, 3);
  assertEq(j.project.tl.main[0].d, 10);
  assertEq(j.project.deck.slides.length, 3);
  deckProjectId = j.project.id;
});
await t('POST /api/projects with deck + tl -> body tl is ignored', async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { deck: deck3, tl: { main: [{ id: 'fake', type: 'clip' }] } } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assertEq(j.project.tl.main[0].layout, 'carousel');
  assertEq(j.project.tl.main[0].zones.length, 3);
});
await t('POST /api/projects with bad deck -> 400', async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { deck: { move: 'spin', slides: [{ headline: 'x' }] } } }), res);
  assertEq(res.statusCode, 400);
});
await t('POST /api/projects with tl only -> tl stored', async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { templateId: 'free', tl: { v: 1, main: [{ id: 'a', type: 'clip', d: 5 }] } } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assertEq(j.project.tl.main[0].id, 'a');
  assert(!j.project.kind, 'no kind on plain free project');
});
await t('POST /api/projects with bad tl -> 400', async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { templateId: 'free', tl: { v: 1 } } }), res);
  assertEq(res.statusCode, 400);
});
await t('PATCH deck replaces deck + re-derives tl, body tl ignored', async () => {
  const deck2 = { move: 'fade', size: 'wide', crad: 0, slides: [{ headline: 'One', spot: 4 }, { headline: 'Two', spot: 6 }] };
  const res = mockRes();
  await projectOne(oper({ method: 'PATCH', query: { id: deckProjectId }, body: { deck: deck2, tl: { main: [{ id: 'fake' }] } } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.project.kind, 'deck');
  assertEq(j.project.tl.main[0].ctype, 'fade');
  assertEq(j.project.tl.main[0].csize, 'wide');
  assertEq(j.project.tl.main[0].d, 10);
  assertEq(j.project.tl.main[0].zones.length, 2);
  assertEq(j.project.deck.slides.length, 2);
});
await t('PATCH tl replaces tl on a plain project', async () => {
  const res = mockRes();
  await projectOne(oper({ method: 'PATCH', query: { id: projectId }, body: { tl: { v: 1, main: [{ id: 'b', type: 'clip', d: 2 }] } } }), res);
  assertEq(res.statusCode, 200);
  assertEq(JSON.parse(res.body).project.tl.main[0].id, 'b');
});
await t('PATCH with bad deck -> 400, deck unchanged', async () => {
  const res = mockRes();
  await projectOne(oper({ method: 'PATCH', query: { id: deckProjectId }, body: { deck: { slides: [] } } }), res);
  assertEq(res.statusCode, 400);
  const get = mockRes(); await projectOne(oper({ query: { id: deckProjectId } }), get);
  assertEq(JSON.parse(get.body).project.deck.slides.length, 2);
});
await t('GET /api/projects?kind=deck lists only deck projects', async () => {
  const res = mockRes(); await projects(oper({ query: { kind: 'deck' } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assert(j.projects.length >= 1, 'at least one deck');
  assert(j.projects.every((p) => p.kind === 'deck'), 'all rows are decks');
  assert(j.projects.some((p) => p.id === deckProjectId), 'deck project in list');
});
let stillsJobId;
await t("POST /api/exports kind 'stills' -> job with slides count + empty files", async () => {
  const res = mockRes();
  await exportsList(oper({ method: 'POST', body: { projectId: deckProjectId, kind: 'stills' } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assertEq(j.job.kind, 'stills');
  assertEq(j.job.status, 'queued');
  assertEq(j.job.slides, 2); // deck was patched to 2 slides
  assertEq(JSON.stringify(j.job.files), '[]');
  stillsJobId = j.job.id;
});
await t("POST /api/exports kind 'stills' on a non-deck project -> 400", async () => {
  const res = mockRes();
  await exportsList(oper({ method: 'POST', body: { projectId, kind: 'stills' } }), res);
  assertEq(res.statusCode, 400);
});
await t("POST /api/exports kind 'bogus' -> 400", async () => {
  const res = mockRes();
  await exportsList(oper({ method: 'POST', body: { projectId, kind: 'bogus' } }), res);
  assertEq(res.statusCode, 400);
});
await t("stills upload-url: slide 0 -> presigned PNG PUT, records the slide entry", async () => {
  const res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: stillsJobId }, body: { action: 'upload-url', slide: 0 } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.key, `exports/${stillsJobId}-s0.png`);
  assertEq(j.slide, 0);
  assert(j.uploadUrl.includes('X-Amz-Signature='), 'upload is signed');
  const get = mockRes(); await exportOne(oper({ query: { id: stillsJobId } }), get);
  const job = JSON.parse(get.body).job;
  assertEq(job.files.length, 1);
  assertEq(job.files[0].slide, 0);
  assertEq(job.files[0].key, `exports/${stillsJobId}-s0.png`);
});
await t('stills upload-url: out-of-range slide -> 400; slide on video job -> 400', async () => {
  let res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: stillsJobId }, body: { action: 'upload-url', slide: 2 } }), res);
  assertEq(res.statusCode, 400);
  res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: stillsJobId }, body: { action: 'upload-url', slide: -1 } }), res);
  assertEq(res.statusCode, 400);
  res = mockRes(); await exportsList(oper({ method: 'POST', body: { projectId } }), res);
  const vidJob = JSON.parse(res.body).job.id;
  res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: vidJob }, body: { action: 'upload-url', slide: 0 } }), res);
  assertEq(res.statusCode, 400);
});
await t("stills 'complete' with a missing slide -> 409", async () => {
  // Slide 0's upload-url was issued but no PNG was PUT yet.
  const res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: stillsJobId }, body: { action: 'complete' } }), res);
  assertEq(res.statusCode, 409);
  assert(JSON.parse(res.body).error.includes('0'), 'missing slide 0 named');
});
await t("stills 'complete' after all slide PNGs -> done with downloadUrls", async () => {
  store.set(`exports/${stillsJobId}-s0.png`, { body: Buffer.alloc(1111, 0), contentType: 'image/png' });
  store.set(`exports/${stillsJobId}-s1.png`, { body: Buffer.alloc(2222, 0), contentType: 'image/png' });
  const res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: stillsJobId }, body: { action: 'complete' } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body).job;
  assertEq(j.status, 'done');
  assertEq(j.fileSize, 3333);
  assertEq(j.downloadUrls.length, 2);
  assertEq(j.downloadUrls[0], `/api/exports/${stillsJobId}/file?slide=0`);
  const get = mockRes(); await exportOne(oper({ query: { id: stillsJobId } }), get);
  assertEq(JSON.parse(get.body).job.downloadUrls.length, 2);
});
await t('stills file: ?slide=1 -> 302 to signed PNG GET; no slide -> downloadUrls[]', async () => {
  let res = mockRes(); await exportFile(oper({ query: { id: stillsJobId, slide: '1' } }), res);
  assertEq(res.statusCode, 302);
  assert(res.headers.location.includes('X-Amz-Signature='), 'slide url is signed');
  assert(res.headers.location.includes(`exports%2F${stillsJobId}-s1.png`) || res.headers.location.includes(`exports/${stillsJobId}-s1.png`), 'slide 1 key');
  res = mockRes(); await exportFile(oper({ query: { id: stillsJobId } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.downloadUrls.length, 2);
  assert(j.downloadUrls[0].includes('X-Amz-Signature='), 'downloadUrls are signed');
});
await t('stills file: ?slide=9 -> 400', async () => {
  const res = mockRes(); await exportFile(oper({ query: { id: stillsJobId, slide: '9' } }), res);
  assertEq(res.statusCode, 400);
});
await t("stills 'fail' marks the job failed", async () => {
  let res = mockRes(); await exportsList(oper({ method: 'POST', body: { projectId: deckProjectId, kind: 'stills' } }), res);
  const jid = JSON.parse(res.body).job.id;
  res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jid }, body: { action: 'fail', error: 'renderer timed out' } }), res);
  assertEq(res.statusCode, 200);
  assertEq(JSON.parse(res.body).job.status, 'failed');
  assertEq(JSON.parse(res.body).job.error, 'renderer timed out');
});

console.log('carousel model + API');
const carousel3 = {
  exportSize: 'tiktok',
  cards: [
    { id: 's1', headline: 'El arte de la belleza', hi: 'belleza', body: 'Experiencia, pasión y elegancia.', kicker: 'JOAN COCOO · ESTILISTA', image: 'cabc', bg: 'paper' },
    { id: 's2', headline: 'Nuestros servicios', body: 'Diseño de imagen · Maquillaje profesional.', kicker: 'JOAN COCOO', bg: 'paper' },
    { id: 's3', headline: 'Agenda tu cita', body: '618 159 6480.', kicker: 'JOAN COCOO', bg: 'ink' },
  ],
};
await t('validateCarousel: valid carousel normalizes defaults', async () => {
  const v = validateCarousel({ cards: [{ headline: 'Hi' }] });
  assertEq(v.ok, true);
  assertEq(v.carousel.exportSize, 'tiktok');
  assertEq(v.carousel.cards[0].id, 's1');
  assertEq(v.carousel.cards[0].bg, 'ink');
  assertEq(v.carousel.cards[0].hi, '');
  assert(!('spot' in v.carousel.cards[0]), 'no spot on a card');
});
await t('validateCarousel: hi kept when a substring, dropped otherwise; empty image dropped; deck fields dropped', async () => {
  const v = validateCarousel({ cards: [
    { headline: 'Backyards, built right', hi: 'built right', image: '', spot: 3, move: 'ring', size: 'tall', crad: 24 },
    { headline: 'Plain', hi: 'missing' },
  ] });
  assertEq(v.ok, true);
  assertEq(v.carousel.cards[0].hi, 'built right');
  assertEq(v.carousel.cards[1].hi, '');
  assert(!('image' in v.carousel.cards[0]), 'empty image is no photo');
  assert(!('spot' in v.carousel.cards[0]), 'spot dropped');
  assert(!('move' in v.carousel.cards[0]), 'move dropped');
  assert(!('size' in v.carousel.cards[0]), 'size dropped');
  assert(!('crad' in v.carousel.cards[0]), 'crad dropped');
});
await t('validateCarousel: rejects bad carousels', async () => {
  const bad = [
    { cards: [] },
    { cards: Array.from({ length: 21 }, () => ({ headline: 'x' })) },
    { exportSize: 'all', cards: [{ headline: 'x' }] },
    { exportSize: 'ig-square', cards: [{ headline: 'x' }] },
    { exportSize: 'landscape', cards: [{ headline: 'x' }] },
    { cards: [{ headline: 'x'.repeat(91) }] },
    { cards: [{ headline: 'x', body: 'y'.repeat(281) }] },
    { cards: [{ headline: 'x', kicker: 'k'.repeat(41) }] },
    { cards: [{ headline: 'x', image: 123 }] },
    { cards: [{ headline: 'x', bg: 'neon' }] },
    { cards: [{ headline: 'x', fit: 'zoom' }] },
    'not-an-object',
  ];
  for (const d of bad) {
    const v = validateCarousel(d);
    assertEq(v.ok, false, 'should reject ' + JSON.stringify(d).slice(0, 60));
    assert(typeof v.error === 'string' && v.error.length > 0, 'error message present');
  }
});
await t("cardToSlot: image cards fit 'blur'; 'fill' only off-DPG when explicit", async () => {
  const withImg = validateCarousel({ cards: [{ headline: 'A', image: 'cabc' }, { headline: 'B', image: 'cdef', fit: 'fill' }] }).carousel;
  const dpg = withImg.cards.map((c) => cardToSlot(c, 'dpg'));
  assertEq(dpg[0].fit, 'blur');
  assertEq(dpg[1].fit, 'blur'); // DPG: explicit fill is overridden
  assertEq(dpg[0].kind, 'slide');
  const web = withImg.cards.map((c) => cardToSlot(c, 'webflix'));
  assertEq(web[1].fit, 'fill');
  const noImg = cardToSlot(validateCarousel({ cards: [{ headline: 'A' }] }).carousel.cards[0], 'dpg');
  assert(!('fit' in noImg), 'no fit on text-only card');
});
await t('resolveCarouselSizes: exportSize -> [it]; absent -> [tiktok]; explicit wins', async () => {
  assertEq(JSON.stringify(resolveCarouselSizes({ exportSize: 'ig-portrait' }).sizes), '["ig-portrait"]');
  assertEq(JSON.stringify(resolveCarouselSizes({}).sizes), '["tiktok"]');
  assertEq(JSON.stringify(resolveCarouselSizes(null).sizes), '["tiktok"]');
  assertEq(JSON.stringify(resolveCarouselSizes({ exportSize: 'tiktok' }, ['ig-square']).sizes), '["ig-square"]');
  assertEq(resolveCarouselSizes(null, ['bogus']).ok, false);
  assertEq(resolveCarouselSizes(null, []).ok, false);
});
let carouselProjectId;
await t("POST /api/projects with carousel -> 201, kind carousel, tpl free, NO tl", async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { carousel: carousel3, brand: 'joan-cocco', name: 'Carousel · JC-001 · El arte de la belleza' } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assertEq(j.project.kind, 'carousel');
  assertEq(j.project.tpl, 'free');
  assertEq(j.project.brand, 'joan-cocco');
  assertEq(j.project.name, 'Carousel · JC-001 · El arte de la belleza');
  assertEq(j.project.carousel.cards.length, 3);
  assertEq(j.project.carousel.exportSize, 'tiktok');
  assert(!('tl' in j.project), 'a carousel stores no timeline');
  carouselProjectId = j.project.id;
});
await t('POST /api/projects with carousel + tl -> body tl is ignored', async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { carousel: carousel3, tl: { main: [{ id: 'fake', type: 'clip' }] } } }), res);
  assertEq(res.statusCode, 201);
  assert(!('tl' in JSON.parse(res.body).project), 'body tl ignored on a carousel');
});
await t('POST /api/projects with carousel + deck -> 400', async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { deck: deck3, carousel: carousel3 } }), res);
  assertEq(res.statusCode, 400);
});
await t('POST /api/projects with bad carousel -> 400', async () => {
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { carousel: { exportSize: 'all', cards: [{ headline: 'x' }] } } }), res);
  assertEq(res.statusCode, 400);
});
await t('PATCH carousel replaces carousel wholesale, body tl ignored, no tl stored', async () => {
  const car2 = { exportSize: 'ig-portrait', cards: [{ id: 's1', headline: 'One', bg: 'paper' }, { id: 's2', headline: 'Two', bg: 'ink' }] };
  const res = mockRes();
  await projectOne(oper({ method: 'PATCH', query: { id: carouselProjectId }, body: { carousel: car2, tl: { main: [{ id: 'fake' }] } } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.project.kind, 'carousel');
  assertEq(j.project.carousel.exportSize, 'ig-portrait');
  assertEq(j.project.carousel.cards.length, 2);
  assert(!('tl' in j.project), 'no tl after a carousel patch');
});
await t('PATCH with bad carousel -> 400, carousel unchanged', async () => {
  const res = mockRes();
  await projectOne(oper({ method: 'PATCH', query: { id: carouselProjectId }, body: { carousel: { cards: [] } } }), res);
  assertEq(res.statusCode, 400);
  const get = mockRes(); await projectOne(oper({ query: { id: carouselProjectId } }), get);
  assertEq(JSON.parse(get.body).project.carousel.cards.length, 2);
});
await t('GET /api/projects?kind=carousel lists only carousel projects', async () => {
  const res = mockRes(); await projects(oper({ query: { kind: 'carousel' } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assert(j.projects.length >= 1, 'at least one carousel');
  assert(j.projects.every((p) => p.kind === 'carousel'), 'all rows are carousels');
  assert(j.projects.some((p) => p.id === carouselProjectId), 'carousel project in list');
});
await t("POST /api/exports kind 'stills' on a carousel -> job with card count + one size", async () => {
  const res = mockRes();
  await exportsList(oper({ method: 'POST', body: { projectId: carouselProjectId, kind: 'stills' } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assertEq(j.job.kind, 'stills');
  assertEq(j.job.status, 'queued');
  assertEq(j.job.slides, 2); // carousel was patched to 2 cards
  assertEq(JSON.stringify(j.job.sizes), '["ig-portrait"]'); // patched exportSize
  assertEq(JSON.stringify(j.job.files), '[]');
});
await t("POST /api/exports kind 'stills' on a carousel with explicit sizes -> explicit wins", async () => {
  const res = mockRes();
  await exportsList(oper({ method: 'POST', body: { projectId: carouselProjectId, kind: 'stills', sizes: ['tiktok'] } }), res);
  assertEq(res.statusCode, 201);
  assertEq(JSON.stringify(JSON.parse(res.body).job.sizes), '["tiktok"]');
});
await t("POST /api/exports kind 'stills' on a plain project -> 400 (still)", async () => {
  const res = mockRes();
  await exportsList(oper({ method: 'POST', body: { projectId, kind: 'stills' } }), res);
  assertEq(res.statusCode, 400);
});

console.log('middleware default export (operator + api 401)');
await t('middleware: /api/projects without auth -> 401 JSON (not a redirect)', async () => {
  const r = await middlewareDefault(new Request('https://studio.example/api/projects'));
  assertEq(r.status, 401);
  assertEq(JSON.parse(await r.text()).error, 'unauthorized');
});
await t('middleware: /api/projects with Bearer -> passes through', async () => {
  const r = await middlewareDefault(new Request('https://studio.example/api/projects', { headers: { authorization: 'Bearer test-operator-key' } }));
  assert(r.status !== 302 && r.status !== 401, 'status ' + r.status);
});
await t('middleware: / with Bearer -> passes through', async () => {
  const r = await middlewareDefault(new Request('https://studio.example/', { headers: { authorization: 'Bearer test-operator-key' } }));
  assert(r.status !== 302, 'status ' + r.status);
});

console.log('import-batch / storage / delete-assets (bulk import system)');
store.clear();
store.set('assets/abc123-photo.jpg', { body: Buffer.alloc(1000, 0), contentType: 'image/jpeg' });
store.set('assets/def456-clip.mp4', { body: Buffer.alloc(2000, 0), contentType: 'video/mp4' });
store.set('assets/ghi789-new.jpg', { body: Buffer.alloc(500, 0), contentType: 'image/jpeg' });
store.set('assets/jkl012-orphan.png', { body: Buffer.alloc(300, 0), contentType: 'image/png' });
store.set('exports/old.mp4', { body: Buffer.alloc(3000, 0), contentType: 'video/mp4' });
store.set('db.json', { body: Buffer.from(JSON.stringify({ docs: {
  'clips/cabc': { id: 'cabc', asset: 'abc123', brand: 'dpg', name: 'Driveway', still: true, w: 100, h: 100, n: 9000 },
  'clips/cdef': { id: 'cdef', asset: 'def456', brand: 'webflix', name: 'Reveal', still: false, w: 1920, h: 1080, n: 300 },
  'projects/pp1': { id: 'pp1', name: 'Poolside Living', brand: 'dpg', tpl: 'walkx_h', shot: { s1: { c: 'cabc', in: 0 } } },
} })), contentType: 'application/json' });
async function readDocs() {
  const res = mockRes(); await db(authed(), res);
  return JSON.parse(res.body).docs;
}
await t('POST /api/import-batch unauthenticated -> 401', async () => {
  const res = mockRes(); await importBatch(req({ method: 'POST', body: { clips: [] } }), res);
  assertEq(res.statusCode, 401);
});
await t('POST /api/import-batch empty clips -> 400', async () => {
  const res = mockRes(); await importBatch(oper({ method: 'POST', body: { clips: [] } }), res);
  assertEq(res.statusCode, 400);
});
await t('POST /api/import-batch unknown asset -> 400', async () => {
  const res = mockRes();
  await importBatch(oper({ method: 'POST', body: { clips: [{ asset: 'nope99', name: 'X', kind: 'photo', w: 10, h: 10, n: 9000 }] } }), res);
  assertEq(res.statusCode, 400);
});
await t('POST /api/import-batch bad kind -> 400', async () => {
  const res = mockRes();
  await importBatch(oper({ method: 'POST', body: { clips: [{ asset: 'ghi789', name: 'X', kind: 'audio', w: 10, h: 10, n: 9000 }] } }), res);
  assertEq(res.statusCode, 400);
});
await t('POST /api/import-batch creates 1, skips 1 already_exists, one db write', async () => {
  const res = mockRes();
  await importBatch(oper({ method: 'POST', body: { clips: [
    { asset: 'ghi789', name: 'New Photo', kind: 'photo', brand: 'dpg', w: 800, h: 600, n: 9000 },
    { asset: 'def456', name: 'Reveal', kind: 'video', brand: 'webflix', w: 1920, h: 1080, n: 300 },
  ] } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.created.length, 1); assertEq(j.created[0].asset, 'ghi789');
  assertEq(j.skipped.length, 1); assertEq(j.skipped[0].asset, 'def456'); assertEq(j.skipped[0].reason, 'already_exists');
  const docs = await readDocs();
  const row = Object.values(docs).find((v) => v && v.asset === 'ghi789');
  assert(row, 'created clip row present');
  assertEq(row.still, true); assertEq(row.hw, 800); assertEq(row.hh, 600);
  assertEq(row.project, 'NEW_PHOTO'); assertEq(row.segs[0][1], 8999);
});
await t('POST /api/import-batch twice -> second call skips both', async () => {
  const res = mockRes();
  await importBatch(oper({ method: 'POST', body: { clips: [
    { asset: 'ghi789', name: 'New Photo', kind: 'photo', brand: 'dpg', w: 800, h: 600, n: 9000 },
    { asset: 'def456', name: 'Reveal', kind: 'video', brand: 'webflix', w: 1920, h: 1080, n: 300 },
  ] } }), res);
  const j = JSON.parse(res.body);
  assertEq(j.created.length, 0); assertEq(j.skipped.length, 2);
});
await t('GET /api/storage unauthenticated -> 401', async () => {
  const res = mockRes(); await storage(req(), res);
  assertEq(res.statusCode, 401);
});
await t('GET /api/storage returns real totals matching the store', async () => {
  const res = mockRes(); await storage(oper(), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  let total = 0; for (const v of store.values()) total += v.body.length;
  assertEq(j.usedBytes, total);
  assertEq(j.fileCount, store.size);
  assertEq(j.limitBytes, 10 * 1024 ** 3);
  assertEq(j.warn, false);
  assertEq(j.pctUsed, Math.round((total / (10 * 1024 ** 3)) * 1000) / 10);
  assertEq(j.byPrefix.assets.bytes, 3800);
  assertEq(j.byPrefix.exports.bytes, 3000);
  assertEq(j.byType.image.bytes, 1800);
  assertEq(j.byType.video.bytes, 5000);
  assertEq(j.byBrand.dpg.bytes, 1500);
  assertEq(j.byBrand.webflix.bytes, 2000);
  assertEq(j.byBrand.unassigned.bytes, 300);
});
await t('DELETE /api/assets/<id> in use -> 409 naming the project', async () => {
  const res = mockRes(); await assets(oper({ method: 'DELETE', query: { id: 'abc123' } }), res);
  assertEq(res.statusCode, 409);
  const j = JSON.parse(res.body);
  assertEq(j.error, 'in_use');
  assert(j.projects.includes('Poolside Living'), 'projects ' + JSON.stringify(j.projects));
  assert(store.has('assets/abc123-photo.jpg'), 'object still there after blocked delete');
});
await t('DELETE /api/assets/<id>?force=1 removes R2 object + clip row', async () => {
  const res = mockRes(); await assets(oper({ method: 'DELETE', query: { id: 'abc123', force: '1' } }), res);
  assertEq(res.statusCode, 200);
  assert(!store.has('assets/abc123-photo.jpg'), 'R2 object gone');
  const docs = await readDocs();
  assert(!docs['clips/cabc'], 'clip row gone');
});
await t('DELETE /api/assets bulk removes objects + rows', async () => {
  const res = mockRes(); await assets(oper({ method: 'DELETE', body: { ids: ['def456', 'jkl012'] } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.deleted.length, 2);
  assert(!store.has('assets/def456-clip.mp4'), 'video object gone');
  assert(!store.has('assets/jkl012-orphan.png'), 'orphan object gone');
  const docs = await readDocs();
  assert(!docs['clips/cdef'], 'clip row gone');
});
await t('DELETE /api/assets/<id> unknown -> 404', async () => {
  const res = mockRes(); await assets(oper({ method: 'DELETE', query: { id: 'nope99' } }), res);
  assertEq(res.statusCode, 404);
});
await t('DELETE /api/assets empty ids -> 400', async () => {
  const res = mockRes(); await assets(oper({ method: 'DELETE', body: { ids: [] } }), res);
  assertEq(res.statusCode, 400);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
