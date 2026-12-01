// Stills sizes (stills fix, ads/scheduling DESIGN.md §4). No real R2, no
// network: same fake-R2 pattern as test/routes.test.mjs (a real S3Client
// with fake credentials has `send` patched to an in-memory store, so
// presigned-URL generation is genuinely exercised while storage ops hit
// the fake). Run: node test/stills-sizes.test.mjs
// (npm test still names only routes.test.mjs; Chunk 5 wires this file in.)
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
function req({ method = 'GET', query = {}, body = undefined, bearer = '' } = {}) {
  const headers = {};
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  return { method, headers, query, body };
}
const oper = (extra = {}) => req({ bearer: 'test-operator-key', ...extra });

// ---- tiny test runner ---------------------------------------------------
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' — ' + (e && e.message)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assert failed'); }
function assertEq(a, b, msg) { if (a !== b) throw new Error(`${msg || 'not equal'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`); }

const projects = (await import('../api/projects.js')).default;
const exportsList = (await import('../api/exports.js')).default;
const exportOne = (await import('../api/exports/[id].js')).default;
const exportFile = (await import('../api/exports/[id]/file.js')).default;
const { validateDeck, STILL_SIZES, STILL_SIZE_DIMS, stillSizeKey, resolveStillSizes } = await import('../api/_lib/deck.js');
const { validateCarousel, resolveCarouselSizes } = await import('../api/_lib/carousel.js');

async function makeDeck(stillSize) {
  const deck = { slides: [{ headline: 'One', spot: 2 }, { headline: 'Two', spot: 3 }] };
  if (stillSize !== undefined) deck.stillSize = stillSize;
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { deck, brand: 'dpg', name: 'Deck · Sizes' } }), res);
  assertEq(res.statusCode, 201, 'deck project created: ' + res.body);
  return JSON.parse(res.body).project.id;
}
async function queueStills(projectId, extra = {}) {
  const res = mockRes();
  await exportsList(oper({ method: 'POST', body: { projectId, kind: 'stills', ...extra } }), res);
  return { res, job: res.statusCode === 201 ? JSON.parse(res.body).job : null };
}

console.log('deck stillSize validation');
await t('validateDeck: stillSize kept when given, rejected when bad', async () => {
  assertEq(validateDeck({ stillSize: 'all', slides: [{ headline: 'x' }] }).deck.stillSize, 'all');
  assertEq(validateDeck({ stillSize: 'ig-square', slides: [{ headline: 'x' }] }).deck.stillSize, 'ig-square');
  assertEq(validateDeck({ stillSize: 'bogus', slides: [{ headline: 'x' }] }).ok, false);
  assertEq(validateDeck({ stillSize: 3, slides: [{ headline: 'x' }] }).ok, false);
});
await t('validateDeck: no stillSize in -> no stillSize out (legacy deck)', async () => {
  const v = validateDeck({ slides: [{ headline: 'x' }] });
  assertEq(v.ok, true);
  assert(!('stillSize' in v.deck), 'stillSize must not be injected');
});

console.log('resolveStillSizes + stillSizeKey');
await t('stillSizeKey: tiktok keeps the legacy key, others are suffixed', async () => {
  assertEq(stillSizeKey('xabc', 0, 'tiktok'), 'exports/xabc-s0.png');
  assertEq(stillSizeKey('xabc', 1, 'ig-square'), 'exports/xabc-s1-ig-square.png');
  assertEq(stillSizeKey('xabc', 2, 'ig-portrait'), 'exports/xabc-s2-ig-portrait.png');
  assertEq(stillSizeKey('xabc', 0, 'landscape'), 'exports/xabc-s0-landscape.png');
});
await t('STILL_SIZE_DIMS: the four channel-native sizes', async () => {
  assertEq(JSON.stringify(STILL_SIZE_DIMS.tiktok), '[1080,1920]');
  assertEq(JSON.stringify(STILL_SIZE_DIMS['ig-square']), '[1080,1080]');
  assertEq(JSON.stringify(STILL_SIZE_DIMS['ig-portrait']), '[1080,1350]');
  assertEq(JSON.stringify(STILL_SIZE_DIMS.landscape), '[1920,1080]');
  assertEq(STILL_SIZES.length, 4);
});
await t('resolveStillSizes: explicit sizes canonical order + dedupe; bad rejected', async () => {
  assertEq(JSON.stringify(resolveStillSizes(null, ['ig-portrait', 'tiktok', 'tiktok']).sizes), '["tiktok","ig-portrait"]');
  assertEq(resolveStillSizes(null, ['bogus']).ok, false);
  assertEq(resolveStillSizes(null, []).ok, false);
  assertEq(resolveStillSizes(null, 'tiktok').ok, false);
});
await t("resolveStillSizes: deck 'all' -> all four; single -> [it]; absent -> ['tiktok']", async () => {
  assertEq(JSON.stringify(resolveStillSizes({ stillSize: 'all' }).sizes), '["tiktok","ig-square","ig-portrait","landscape"]');
  assertEq(JSON.stringify(resolveStillSizes({ stillSize: 'ig-portrait' }).sizes), '["ig-portrait"]');
  assertEq(JSON.stringify(resolveStillSizes({ stillSize: 'landscape' }).sizes), '["landscape"]');
  assertEq(JSON.stringify(resolveStillSizes({}).sizes), '["tiktok"]');
  assertEq(JSON.stringify(resolveStillSizes(null).sizes), '["tiktok"]');
});

console.log('carousel exportSize resolution');
await t('validateCarousel: exportSize kept when given, default tiktok, rejected when bad', async () => {
  assertEq(validateCarousel({ exportSize: 'ig-portrait', cards: [{ headline: 'x' }] }).carousel.exportSize, 'ig-portrait');
  assertEq(validateCarousel({ cards: [{ headline: 'x' }] }).carousel.exportSize, 'tiktok');
  assertEq(validateCarousel({ exportSize: 'all', cards: [{ headline: 'x' }] }).ok, false);
  assertEq(validateCarousel({ exportSize: 'ig-square', cards: [{ headline: 'x' }] }).ok, false);
  assertEq(validateCarousel({ exportSize: 3, cards: [{ headline: 'x' }] }).ok, false);
});
await t("resolveCarouselSizes: exportSize -> [it]; absent -> ['tiktok']; explicit wins", async () => {
  assertEq(JSON.stringify(resolveCarouselSizes({ exportSize: 'ig-portrait' }).sizes), '["ig-portrait"]');
  assertEq(JSON.stringify(resolveCarouselSizes({ exportSize: 'tiktok' }).sizes), '["tiktok"]');
  assertEq(JSON.stringify(resolveCarouselSizes({}).sizes), '["tiktok"]');
  assertEq(JSON.stringify(resolveCarouselSizes(null).sizes), '["tiktok"]');
  assertEq(JSON.stringify(resolveCarouselSizes({ exportSize: 'tiktok' }, ['landscape']).sizes), '["landscape"]');
  assertEq(JSON.stringify(resolveCarouselSizes(null, ['ig-portrait', 'tiktok', 'tiktok']).sizes), '["tiktok","ig-portrait"]');
  assertEq(resolveCarouselSizes(null, ['bogus']).ok, false);
  assertEq(resolveCarouselSizes(null, []).ok, false);
  assertEq(resolveCarouselSizes(null, 'tiktok').ok, false);
});
async function makeCarousel(exportSize) {
  const carousel = { cards: [{ headline: 'One', image: 'cabc' }, { headline: 'Two' }, { headline: 'Three' }] };
  if (exportSize !== undefined) carousel.exportSize = exportSize;
  const res = mockRes();
  await projects(oper({ method: 'POST', body: { carousel, brand: 'joan-cocco', name: 'Carousel · Sizes' } }), res);
  assertEq(res.statusCode, 201, 'carousel project created: ' + res.body);
  return JSON.parse(res.body).project.id;
}

console.log('queue-stills sizes');
let jobAll, jobOne, jobLegacy;
await t("queue-stills: deck stillSize 'all' -> job.sizes all four", async () => {
  const pid = await makeDeck('all');
  const { res, job } = await queueStills(pid);
  assertEq(res.statusCode, 201, res.body);
  assertEq(JSON.stringify(job.sizes), '["tiktok","ig-square","ig-portrait","landscape"]');
  assertEq(job.slides, 2);
  jobAll = job.id;
});
await t("queue-stills: deck stillSize 'ig-portrait' -> job.sizes [it]", async () => {
  const pid = await makeDeck('ig-portrait');
  const { res, job } = await queueStills(pid);
  assertEq(res.statusCode, 201, res.body);
  assertEq(JSON.stringify(job.sizes), '["ig-portrait"]');
  jobOne = job.id;
});
await t("queue-stills: deck without stillSize -> legacy ['tiktok'] job", async () => {
  const pid = await makeDeck(undefined);
  const { res, job } = await queueStills(pid);
  assertEq(res.statusCode, 201, res.body);
  assertEq(JSON.stringify(job.sizes), '["tiktok"]');
  jobLegacy = job.id;
});
await t('queue-stills: explicit sizes override the deck; bad sizes -> 400', async () => {
  const pid = await makeDeck('all');
  let r = await queueStills(pid, { sizes: ['ig-square'] });
  assertEq(r.res.statusCode, 201, r.res.body);
  assertEq(JSON.stringify(r.job.sizes), '["ig-square"]');
  r = await queueStills(pid, { sizes: ['bogus'] });
  assertEq(r.res.statusCode, 400);
  r = await queueStills(pid, { sizes: [] });
  assertEq(r.res.statusCode, 400);
});
await t('queue-stills: sizes on a video job -> 400', async () => {
  const pid = await makeDeck('all');
  const res = mockRes();
  await exportsList(oper({ method: 'POST', body: { projectId: pid, kind: 'video', sizes: ['tiktok'] } }), res);
  assertEq(res.statusCode, 400);
});
await t("queue-stills: carousel exportSize 'tiktok' -> one-size job, slides = cards", async () => {
  const pid = await makeCarousel('tiktok');
  const { res, job } = await queueStills(pid);
  assertEq(res.statusCode, 201, res.body);
  assertEq(JSON.stringify(job.sizes), '["tiktok"]');
  assertEq(job.slides, 3);
});
await t("queue-stills: carousel exportSize 'ig-portrait' -> [it]; no exportSize -> legacy ['tiktok']", async () => {
  let r = await queueStills(await makeCarousel('ig-portrait'));
  assertEq(r.res.statusCode, 201, r.res.body);
  assertEq(JSON.stringify(r.job.sizes), '["ig-portrait"]');
  assertEq(r.job.slides, 3);
  r = await queueStills(await makeCarousel(undefined));
  assertEq(r.res.statusCode, 201, r.res.body);
  assertEq(JSON.stringify(r.job.sizes), '["tiktok"]');
});
await t('queue-stills: explicit sizes override the carousel exportSize', async () => {
  const pid = await makeCarousel('tiktok');
  const r = await queueStills(pid, { sizes: ['ig-portrait'] });
  assertEq(r.res.statusCode, 201, r.res.body);
  assertEq(JSON.stringify(r.job.sizes), '["ig-portrait"]');
  assertEq(r.job.slides, 3);
});

console.log('stills upload-url / complete / file with sizes');
await t('upload-url: size -> suffixed key + size in response and files entry', async () => {
  const res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobAll }, body: { action: 'upload-url', slide: 1, size: 'ig-square' } }), res);
  assertEq(res.statusCode, 200, res.body);
  const j = JSON.parse(res.body);
  assertEq(j.key, `exports/${jobAll}-s1-ig-square.png`);
  assertEq(j.slide, 1);
  assertEq(j.size, 'ig-square');
  const get = mockRes(); await exportOne(oper({ query: { id: jobAll } }), get);
  const job = JSON.parse(get.body).job;
  assertEq(job.files.length, 1);
  assertEq(job.files[0].size, 'ig-square');
  assertEq(job.files[0].key, `exports/${jobAll}-s1-ig-square.png`);
});
await t('upload-url: no size -> tiktok legacy key; size not in job -> 400; bad size -> 400', async () => {
  let res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobAll }, body: { action: 'upload-url', slide: 0 } }), res);
  assertEq(res.statusCode, 200, res.body);
  assertEq(JSON.parse(res.body).key, `exports/${jobAll}-s0.png`);
  assertEq(JSON.parse(res.body).size, 'tiktok');
  res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobOne }, body: { action: 'upload-url', slide: 0, size: 'tiktok' } }), res);
  assertEq(res.statusCode, 400); // jobOne is ig-portrait only
  res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobAll }, body: { action: 'upload-url', slide: 0, size: 'bogus' } }), res);
  assertEq(res.statusCode, 400);
});
await t("complete: missing one size -> 409 naming slide + size; all present -> done, 8 downloadUrls", async () => {
  // jobAll: 2 slides x 4 sizes. Place 7 of 8 (all but slide 1 landscape).
  store.set(`exports/${jobAll}-s0.png`, { body: Buffer.alloc(100, 0), contentType: 'image/png' });
  store.set(`exports/${jobAll}-s0-ig-square.png`, { body: Buffer.alloc(200, 0), contentType: 'image/png' });
  store.set(`exports/${jobAll}-s0-ig-portrait.png`, { body: Buffer.alloc(300, 0), contentType: 'image/png' });
  store.set(`exports/${jobAll}-s0-landscape.png`, { body: Buffer.alloc(700, 0), contentType: 'image/png' });
  store.set(`exports/${jobAll}-s1.png`, { body: Buffer.alloc(400, 0), contentType: 'image/png' });
  store.set(`exports/${jobAll}-s1-ig-square.png`, { body: Buffer.alloc(500, 0), contentType: 'image/png' });
  store.set(`exports/${jobAll}-s1-ig-portrait.png`, { body: Buffer.alloc(600, 0), contentType: 'image/png' });
  let res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobAll }, body: { action: 'complete' } }), res);
  assertEq(res.statusCode, 409);
  assert(JSON.parse(res.body).error.includes('slide 1 (landscape)'), 'missing size named: ' + res.body);
  store.set(`exports/${jobAll}-s1-landscape.png`, { body: Buffer.alloc(800, 0), contentType: 'image/png' });
  res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobAll }, body: { action: 'complete' } }), res);
  assertEq(res.statusCode, 200, res.body);
  const j = JSON.parse(res.body).job;
  assertEq(j.status, 'done');
  assertEq(j.fileSize, 3600);
  assertEq(j.downloadUrls.length, 8);
  assertEq(j.downloadUrls[0], `/api/exports/${jobAll}/file?slide=0`);
  assert(j.downloadUrls.includes(`/api/exports/${jobAll}/file?slide=0&size=ig-square`), 'ig-square url: ' + JSON.stringify(j.downloadUrls));
  assert(j.downloadUrls.includes(`/api/exports/${jobAll}/file?slide=1&size=ig-portrait`), 'ig-portrait url');
  assert(j.downloadUrls.includes(`/api/exports/${jobAll}/file?slide=0&size=landscape`), 'landscape url');
  assert(j.downloadUrls.includes(`/api/exports/${jobAll}/file?slide=1&size=landscape`), 'landscape url s1');
  const get = mockRes(); await exportOne(oper({ query: { id: jobAll } }), get);
  assertEq(JSON.parse(get.body).job.downloadUrls.length, 8);
});
await t('file: ?slide&size -> 302 to the sized key; no size -> legacy tiktok key', async () => {
  let res = mockRes(); await exportFile(oper({ query: { id: jobAll, slide: '1', size: 'ig-portrait' } }), res);
  assertEq(res.statusCode, 302);
  assert(res.headers.location.includes(`exports%2F${jobAll}-s1-ig-portrait.png`) || res.headers.location.includes(`exports/${jobAll}-s1-ig-portrait.png`), 'sized key in location');
  res = mockRes(); await exportFile(oper({ query: { id: jobAll, slide: '1' } }), res);
  assertEq(res.statusCode, 302);
  assert(res.headers.location.includes(`exports%2F${jobAll}-s1.png`) || res.headers.location.includes(`exports/${jobAll}-s1.png`), 'legacy key in location');
});
await t('file: no slide -> downloadUrls one per slide x size; bad size / size not in job -> 400', async () => {
  let res = mockRes(); await exportFile(oper({ query: { id: jobAll } }), res);
  assertEq(res.statusCode, 200);
  assertEq(JSON.parse(res.body).downloadUrls.length, 8);
  res = mockRes(); await exportFile(oper({ query: { id: jobAll, slide: '0', size: 'bogus' } }), res);
  assertEq(res.statusCode, 400);
  // jobLegacy is tiktok-only: complete it, then ig-square is not in its sizes.
  store.set(`exports/${jobLegacy}-s0.png`, { body: Buffer.alloc(111, 0), contentType: 'image/png' });
  store.set(`exports/${jobLegacy}-s1.png`, { body: Buffer.alloc(222, 0), contentType: 'image/png' });
  res = mockRes();
  await exportOne(oper({ method: 'POST', query: { id: jobLegacy }, body: { action: 'complete' } }), res);
  assertEq(res.statusCode, 200, res.body);
  res = mockRes(); await exportFile(oper({ query: { id: jobLegacy, slide: '0', size: 'ig-square' } }), res);
  assertEq(res.statusCode, 400);
});
await t('file: ?slide=9 -> 400', async () => {
  const res = mockRes(); await exportFile(oper({ query: { id: jobAll, slide: '9' } }), res);
  assertEq(res.statusCode, 400);
});

console.log('Fix-1: card-only stills warm the full-frame photo (blur-only regression)');
import fs from 'node:fs';
const tplFree = fs.readFileSync(new URL('../public/engine/tpl_free.js', import.meta.url), 'utf8');
const nxDeck = fs.readFileSync(new URL('../public/js/nx-deck.js', import.meta.url), 'utf8');
await t("warmSlideCard exists, is exported on FREE, and ensures the still-size collect keys", async () => {
  assert(/async function warmSlideCard\(slot, w, h\)/.test(tplFree), 'warmSlideCard defined');
  assert(/warmSlideCard/.test(tplFree.split('window.FREE =')[1]), 'warmSlideCard exported on window.FREE');
  assert(/VID\.beginCollect\(\)/.test(tplFree), 'collect pass present');
  assert(/drawSlideZone\(slot, R\)/.test(tplFree), 'collect pass draws the slide zone at the still rect');
  assert(/await VID\.ensure\(keys, false\)/.test(tplFree), 'collected keys are decoded before the card draws');
});
await t("drawInto quality tier is still area-based (the boundary the fix addresses)", async () => {
  // <= 700k px -> 'h' (carousel window 760x760 = 578k), above -> 'f' (all
  // three still sizes). The warm-up must therefore collect at still size.
  assert(/R\[2\] \* R\[3\] <= 700 \* 1000 \? 'h' : 'f'/.test(tplFree), 'quality tier line present in drawInto');
});
await t("exportStills awaits warmSlideCard after drawFrame and before slideCard", async () => {
  const body = nxDeck.split('async function exportStills')[1];
  assert(body, 'exportStills found');
  const df = body.indexOf('await A.drawFrame(t)'), warm = body.indexOf('await window.FREE.warmSlideCard(zone, 1080, 1920)'), card = body.indexOf('window.FREE.slideCard(zone, dim[0], dim[1])');
  assert(df >= 0 && warm > df && card > warm, 'order: drawFrame -> warmSlideCard -> slideCard');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
