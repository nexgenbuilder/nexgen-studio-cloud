// Ads + scheduling API tests (DESIGN.md §5–§7). No real R2, no network:
// same fake-R2 pattern as test/routes.test.mjs — a real S3Client with
// fake credentials has its `send` patched to an in-memory store.
// Run: node test/ads-schedule.test.mjs   (npm test stays routes-only)
import { createHash } from 'node:crypto';
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

process.env.R2_ACCOUNT_ID = 'test-account';
process.env.R2_ACCESS_KEY_ID = 'test-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
process.env.R2_BUCKET = 'test-bucket';
process.env.STUDIO_PASSWORD = 'test-password';
process.env.NX_OPERATOR_KEY = 'test-operator-key';

// ---- in-memory fake R2 -------------------------------------------------
const store = new Map();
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
function assertDeep(a, b, msg) { assertEq(JSON.stringify(a), JSON.stringify(b), msg); }

const db = (await import('../api/db.js')).default;
const { validateCampaign, computeCampaignMetrics } = await import('../api/_lib/ads.js');
const { validateScheduleItem } = await import('../api/_lib/schedule.js');

const goodCampaign = () => ({
  brand: 'dpg', name: 'Backyard Season Push', platform: 'meta',
  placements: ['facebook', 'instagram'], status: 'active', objective: 'leads',
  budget: { monthly: 2500 }, startDate: '2026-12-01', endDate: null,
  variants: [
    { id: 'vA', name: 'A — Pool hero photo' },
    { id: 'vB', name: 'B — Patio + pavilion video' },
  ],
  entries: [
    { id: 'e1', date: '2026-12-07', variantId: 'vA', spend: 120.50, leads: 4, revenue: 0, impressions: 12000, clicks: 320 },
    { id: 'e2', date: '2026-12-08', variantId: 'vB', spend: 100, leads: 5, revenue: 5000, impressions: 9000, clicks: 450 },
    { id: 'e3', date: '2026-12-09', variantId: null, spend: 10, leads: 0, revenue: 0, impressions: 500, clicks: 10 },
  ],
});

console.log('validateCampaign');
await t('valid campaign normalizes defaults + keeps ids', async () => {
  const v = validateCampaign(goodCampaign());
  assertEq(v.ok, true);
  assertEq(v.campaign.brand, 'dpg');
  assertEq(v.campaign.status, 'active');
  assertEq(v.campaign.budget.monthly, 2500);
  assertEq(v.campaign.variants.length, 2);
  assertEq(v.campaign.entries.length, 3);
  assertEq(v.campaign.entries[2].variantId, null);
});
await t('defaults: status draft, objective leads, empty variants/entries/placements', async () => {
  const v = validateCampaign({ name: 'X', platform: 'tiktok' });
  assertEq(v.ok, true);
  assertEq(v.campaign.status, 'draft');
  assertEq(v.campaign.objective, 'leads');
  assertDeep(v.campaign.variants, []);
  assertDeep(v.campaign.entries, []);
  assertDeep(v.campaign.placements, []);
  assertEq(v.campaign.brand, 'dpg');
  assertEq(v.campaign.startDate, null);
  assertEq(v.campaign.sample, false);
});
await t('server assigns variant + entry ids when missing', async () => {
  const v = validateCampaign({ name: 'X', platform: 'google', variants: [{ name: 'A' }], entries: [{ date: '2026-12-01', spend: 5, leads: 1 }] });
  assertEq(v.ok, true);
  assert(/^v[0-9a-z]+$/.test(v.campaign.variants[0].id), 'variant id shape ' + v.campaign.variants[0].id);
  assert(/^e[0-9a-z]+$/.test(v.campaign.entries[0].id), 'entry id shape ' + v.campaign.entries[0].id);
  assertEq(v.campaign.entries[0].variantId, null);
  assertEq(v.campaign.entries[0].leads, 1);
});
await t('money rounded to 2dp on budget + spend', async () => {
  const v = validateCampaign({ name: 'X', platform: 'meta', budget: { monthly: 100.005 }, entries: [{ date: '2026-12-01', spend: 10.126 }] });
  assertEq(v.ok, true);
  assertEq(v.campaign.budget.monthly, 100.01);
  assertEq(v.campaign.entries[0].spend, 10.13);
});
await t('rejects bad campaigns (each bad case)', async () => {
  const bad = [
    'not-an-object',
    { name: 'X', platform: 'meta', brand: 'BAD BRAND' },
    { name: '', platform: 'meta' },
    { name: 'x'.repeat(121), platform: 'meta' },
    { name: 'X' }, // no platform
    { name: 'X', platform: 'linkedin' },
    { name: 'X', platform: 'meta', status: 'running' },
    { name: 'X', platform: 'meta', objective: 'sales' },
    { name: 'X', platform: 'meta', placements: ['facebook', 'tiktok'] },
    { name: 'X', platform: 'tiktok', placements: ['facebook'] }, // placements meta only
    { name: 'X', platform: 'meta', placements: 'facebook' },
    { name: 'X', platform: 'meta', budget: { monthly: -1 } },
    { name: 'X', platform: 'meta', budget: '2500' },
    { name: 'X', platform: 'meta', startDate: '12/01/2026' },
    { name: 'X', platform: 'meta', startDate: '2026-02-30' },
    { name: 'X', platform: 'meta', startDate: '2026-12-10', endDate: '2026-12-01' },
    { name: 'X', platform: 'meta', variants: Array.from({ length: 11 }, (_, i) => ({ name: 'V' + i })) },
    { name: 'X', platform: 'meta', variants: [{ name: '' }] },
    { name: 'X', platform: 'meta', variants: [{ name: 'n'.repeat(81) }] },
    { name: 'X', platform: 'meta', variants: [{ name: 'A', notes: 'n'.repeat(281) }] },
    { name: 'X', platform: 'meta', variants: [{ id: 'v1', name: 'A' }, { id: 'v1', name: 'B' }] },
    { name: 'X', platform: 'meta', variants: 'nope' },
    { name: 'X', platform: 'meta', entries: [{ date: '2026-13-01', spend: 1 }] },
    { name: 'X', platform: 'meta', variants: [{ id: 'vA', name: 'A' }], entries: [{ date: '2026-12-01', variantId: 'vZZ', spend: 1 }] },
    { name: 'X', platform: 'meta', entries: [{ date: '2026-12-01', spend: -5 }] },
    { name: 'X', platform: 'meta', entries: [{ date: '2026-12-01', spend: '5' }] },
    { name: 'X', platform: 'meta', entries: [{ date: '2026-12-01', leads: 1.5 }] },
    { name: 'X', platform: 'meta', entries: [{ date: '2026-12-01', leads: -1 }] },
    { name: 'X', platform: 'meta', entries: [{ date: '2026-12-01', revenue: -1 }] },
    { name: 'X', platform: 'meta', entries: [{ date: '2026-12-01', impressions: 1.5 }] },
    { name: 'X', platform: 'meta', entries: [{ date: '2026-12-01', clicks: -2 }] },
    { name: 'X', platform: 'meta', entries: [{ date: '2026-12-01', notes: 'n'.repeat(281) }] },
    { name: 'X', platform: 'meta', entries: [{ id: 'e1', date: '2026-12-01' }, { id: 'e1', date: '2026-12-02' }] },
    { name: 'X', platform: 'meta', entries: 'nope' },
  ];
  for (const c of bad) {
    const v = validateCampaign(c);
    assertEq(v.ok, false, 'should reject ' + JSON.stringify(c).slice(0, 80));
    assert(typeof v.error === 'string' && v.error.length > 0, 'error message present');
  }
});
await t('entry with only a date is valid (numeric fields default 0)', async () => {
  const v = validateCampaign({ name: 'X', platform: 'meta', entries: [{ date: '2026-12-01' }] });
  assertEq(v.ok, true);
  assertEq(v.campaign.entries[0].spend, 0);
  assertEq(v.campaign.entries[0].leads, 0);
});

console.log('computeCampaignMetrics');
await t('totals + ratios on the good campaign', async () => {
  const m = computeCampaignMetrics(validateCampaign(goodCampaign()).campaign);
  assertEq(m.totalSpend, 230.5);
  assertEq(m.totalLeads, 9);
  assertEq(m.totalRevenue, 5000);
  assertEq(m.totalImpressions, 21500);
  assertEq(m.totalClicks, 780);
  assertEq(m.costPerLead, 25.6111); // 230.5 / 9
  assertEq(m.roas, 21.692); // 5000 / 230.5
  assertEq(m.roi, 20.692);
  assertEq(m.ctr, 0.0363); // 780 / 21500
});
await t('null denominators: no entries -> all ratios null', async () => {
  const m = computeCampaignMetrics(validateCampaign({ name: 'X', platform: 'meta' }).campaign);
  assertEq(m.totalSpend, 0); assertEq(m.totalLeads, 0);
  assertEq(m.costPerLead, null); assertEq(m.roas, null); assertEq(m.roi, null); assertEq(m.ctr, null);
  assertEq(m.winner, null); assertEq(m.winnerReason, 'not enough data');
  assertDeep(m.progress, []);
});
await t('null denominators: spend 0 -> roas/roi null; impressions 0 -> ctr null', async () => {
  const m = computeCampaignMetrics(validateCampaign({
    name: 'X', platform: 'meta',
    variants: [{ id: 'vA', name: 'A' }],
    entries: [{ date: '2026-12-01', variantId: 'vA', spend: 0, leads: 2, revenue: 100, impressions: 0, clicks: 0 }],
  }).campaign);
  assertEq(m.costPerLead, 0); // spend 0 / leads 2
  assertEq(m.roas, null); assertEq(m.roi, null); assertEq(m.ctr, null);
});
await t('per-variant isolation: null variantId counts toward totals only', async () => {
  const m = computeCampaignMetrics(validateCampaign(goodCampaign()).campaign);
  assertEq(m.variants.length, 2);
  const a = m.variants.find((v) => v.variantId === 'vA');
  const b = m.variants.find((v) => v.variantId === 'vB');
  assertEq(a.totalSpend, 120.5); assertEq(a.totalLeads, 4); assertEq(a.costPerLead, 30.125);
  assertEq(b.totalSpend, 100); assertEq(b.totalLeads, 5); assertEq(b.costPerLead, 20);
  assertEq(b.roas, 50); // 5000 / 100
  assertEq(m.totalSpend, 230.5); // includes the 10 from the null-variant entry
});
await t('winner: lowest costPerLead wins (B beats A)', async () => {
  const m = computeCampaignMetrics(validateCampaign(goodCampaign()).campaign);
  assertEq(m.winner, 'vB');
  assertEq(m.winnerReason, 'lowest cost per lead');
});
await t('winner tie-break: equal CPL -> highest roas wins', async () => {
  const m = computeCampaignMetrics(validateCampaign({
    name: 'X', platform: 'meta',
    variants: [{ id: 'vA', name: 'A' }, { id: 'vB', name: 'B' }],
    entries: [
      { date: '2026-12-01', variantId: 'vA', spend: 100, leads: 5, revenue: 100 },
      { date: '2026-12-02', variantId: 'vB', spend: 100, leads: 5, revenue: 300 },
    ],
  }).campaign);
  assertEq(m.winner, 'vB');
});
await t('winner not-enough-data: no leads, or leads with zero spend', async () => {
  const noLeads = computeCampaignMetrics(validateCampaign({
    name: 'X', platform: 'meta',
    variants: [{ id: 'vA', name: 'A' }],
    entries: [{ date: '2026-12-01', variantId: 'vA', spend: 50, leads: 0 }],
  }).campaign);
  assertEq(noLeads.winner, null); assertEq(noLeads.winnerReason, 'not enough data');
  const noSpend = computeCampaignMetrics(validateCampaign({
    name: 'X', platform: 'meta',
    variants: [{ id: 'vA', name: 'A' }],
    entries: [{ date: '2026-12-01', variantId: 'vA', spend: 0, leads: 3 }],
  }).campaign);
  assertEq(noSpend.winner, null); assertEq(noSpend.winnerReason, 'not enough data');
});
await t('progress series: sorted by date, cumulative spend/leads', async () => {
  const m = computeCampaignMetrics(validateCampaign({
    name: 'X', platform: 'meta',
    entries: [
      { date: '2026-12-03', spend: 30, leads: 1 },
      { date: '2026-12-01', spend: 10, leads: 2 },
      { date: '2026-12-02', spend: 20, leads: 0 },
    ],
  }).campaign);
  assertDeep(m.progress, [
    { date: '2026-12-01', spend: 10, leads: 2, cumulativeSpend: 10, cumulativeLeads: 2 },
    { date: '2026-12-02', spend: 20, leads: 0, cumulativeSpend: 30, cumulativeLeads: 2 },
    { date: '2026-12-03', spend: 30, leads: 1, cumulativeSpend: 60, cumulativeLeads: 3 },
  ]);
});

console.log('validateScheduleItem');
const goodItem = () => ({
  brand: 'dpg', channel: 'tiktok', outputType: 'deck', outputId: 'p123',
  outputName: 'Deck · Backyard Stories', title: 'Backyard Stories — slide set',
  scheduledAt: '2026-12-02T15:00:00-06:00', status: 'scheduled', notes: '',
});
await t('valid schedule item normalizes defaults', async () => {
  const v = validateScheduleItem(goodItem());
  assertEq(v.ok, true);
  assertEq(v.item.channel, 'tiktok');
  assertEq(v.item.status, 'scheduled');
  assertEq(v.item.postedAt, null);
  assertEq(v.item.sample, false);
});
await t('defaults: status draft, empty outputId/outputName/notes', async () => {
  const v = validateScheduleItem({ channel: 'x', outputType: 'still', title: 'T', scheduledAt: '2026-12-02T09:00:00Z' });
  assertEq(v.ok, true);
  assertEq(v.item.status, 'draft');
  assertEq(v.item.outputId, '');
  assertEq(v.item.outputName, '');
  assertEq(v.item.notes, '');
});
await t('posted + empty postedAt stamps now (fixed now in test)', async () => {
  const v = validateScheduleItem({ ...goodItem(), status: 'posted' }, '2026-12-02T16:00:00-06:00');
  assertEq(v.ok, true);
  assertEq(v.item.postedAt, '2026-12-02T16:00:00-06:00');
});
await t('posted + existing postedAt keeps it', async () => {
  const v = validateScheduleItem({ ...goodItem(), status: 'posted', postedAt: '2026-12-02T15:30:00-06:00' }, '2026-12-02T16:00:00-06:00');
  assertEq(v.ok, true);
  assertEq(v.item.postedAt, '2026-12-02T15:30:00-06:00');
});
await t('non-posted status never stamps postedAt', async () => {
  const v = validateScheduleItem(goodItem(), '2026-12-02T16:00:00-06:00');
  assertEq(v.ok, true);
  assertEq(v.item.postedAt, null);
});
await t('rejects bad schedule items (each bad case)', async () => {
  const bad = [
    'not-an-object',
    { ...goodItem(), brand: 'BAD BRAND' },
    { ...goodItem(), channel: 'linkedin' },
    { ...goodItem(), outputType: 'reel' },
    { ...goodItem(), outputId: 'x'.repeat(121) },
    { ...goodItem(), outputName: 'n'.repeat(121) },
    { ...goodItem(), title: '' },
    { ...goodItem(), title: 't'.repeat(121) },
    { ...goodItem(), scheduledAt: '2026-12-02' },
    { ...goodItem(), scheduledAt: 'Dec 2 2026' },
    { ...goodItem(), scheduledAt: '2026-12-02T25:00:00Z' },
    { ...goodItem(), status: 'published' },
    { ...goodItem(), notes: 'n'.repeat(281) },
    { ...goodItem(), postedAt: 'yesterday' },
    { channel: 'tiktok', outputType: 'deck', scheduledAt: '2026-12-02T15:00:00-06:00' }, // no title
    { ...goodItem(), title: 'T', scheduledAt: undefined },
  ];
  for (const s of bad) {
    const v = validateScheduleItem(s);
    assertEq(v.ok, false, 'should reject ' + JSON.stringify(s).slice(0, 80));
    assert(typeof v.error === 'string' && v.error.length > 0, 'error message present');
  }
});

console.log('db collection CRUD');
await t('collection GET unauthenticated -> 401', async () => {
  const res = mockRes(); await db(req({ query: { collection: 'campaigns' } }), res);
  assertEq(res.statusCode, 401);
});
await t('unknown collection -> 400 (GET and POST)', async () => {
  let res = mockRes(); await db(oper({ query: { collection: 'nope' } }), res);
  assertEq(res.statusCode, 400);
  res = mockRes(); await db(oper({ method: 'POST', body: { collection: 'nope', doc: {} } }), res);
  assertEq(res.statusCode, 400);
});
await t('POST collection without doc -> 400', async () => {
  const res = mockRes(); await db(oper({ method: 'POST', body: { collection: 'campaigns' } }), res);
  assertEq(res.statusCode, 400);
});
let campaignId;
await t('POST create campaign -> 201, server id, metrics attached', async () => {
  const res = mockRes();
  await db(oper({ method: 'POST', body: { collection: 'campaigns', doc: goodCampaign() } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assert(/^c[0-9a-z]+$/.test(j.campaign.id), 'id shape ' + j.campaign.id);
  assertEq(j.campaign.name, 'Backyard Season Push');
  assert(j.campaign.createdAt, 'createdAt set');
  assertEq(j.campaign.updatedAt, null);
  assertEq(j.metrics.totalSpend, 230.5);
  assertEq(j.metrics.winner, 'vB');
  campaignId = j.campaign.id;
});
await t('POST create campaign with bad doc -> 400, nothing stored', async () => {
  const res = mockRes();
  await db(oper({ method: 'POST', body: { collection: 'campaigns', doc: { name: 'X', platform: 'linkedin' } } }), res);
  assertEq(res.statusCode, 400);
  const get = mockRes(); await db(oper({ query: { collection: 'campaigns' } }), get);
  assertEq(JSON.parse(get.body).campaigns.length, 1);
});
let scheduleId;
await t('POST create schedule item -> 201, server id', async () => {
  const res = mockRes();
  await db(oper({ method: 'POST', body: { collection: 'schedule', doc: goodItem() } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assert(/^s[0-9a-z]+$/.test(j.schedule.id), 'id shape ' + j.schedule.id);
  assertEq(j.schedule.status, 'scheduled');
  assertEq(j.schedule.postedAt, null);
  scheduleId = j.schedule.id;
});
await t('POST create schedule item with status posted -> postedAt stamped', async () => {
  const res = mockRes();
  await db(oper({ method: 'POST', body: { collection: 'schedule', doc: { ...goodItem(), status: 'posted', title: 'Posted one' } } }), res);
  assertEq(res.statusCode, 201);
  const j = JSON.parse(res.body);
  assert(j.schedule.postedAt && typeof j.schedule.postedAt === 'string', 'postedAt stamped ' + j.schedule.postedAt);
});
await t('GET list campaigns: summary + metrics, newest first', async () => {
  const res = mockRes(); await db(oper({ query: { collection: 'campaigns' } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.campaigns.length, 1);
  assertEq(j.campaigns[0].id, campaignId);
  assertEq(j.campaigns[0].metrics.totalLeads, 9);
  assertEq(j.campaigns[0].metrics.progress.length, 3);
});
await t('GET list filters: brand/status/platform', async () => {
  let res = mockRes(); await db(oper({ query: { collection: 'campaigns', brand: 'webflix' } }), res);
  assertEq(JSON.parse(res.body).campaigns.length, 0);
  res = mockRes(); await db(oper({ query: { collection: 'campaigns', status: 'paused' } }), res);
  assertEq(JSON.parse(res.body).campaigns.length, 0);
  res = mockRes(); await db(oper({ query: { collection: 'campaigns', status: 'active', platform: 'meta' } }), res);
  assertEq(JSON.parse(res.body).campaigns.length, 1);
  res = mockRes(); await db(oper({ query: { collection: 'campaigns', platform: 'tiktok' } }), res);
  assertEq(JSON.parse(res.body).campaigns.length, 0);
});
await t('GET one campaign -> doc + metrics + progress', async () => {
  const res = mockRes(); await db(oper({ query: { collection: 'campaigns', id: campaignId } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.campaign.id, campaignId);
  assertEq(j.metrics.winner, 'vB');
  assertEq(j.metrics.progress[2].cumulativeSpend, 230.5);
});
await t('GET one campaign missing -> 404', async () => {
  const res = mockRes(); await db(oper({ query: { collection: 'campaigns', id: 'cnope123' } }), res);
  assertEq(res.statusCode, 404);
});
await t('GET list schedule + channel/status/from/to filters', async () => {
  let res = mockRes(); await db(oper({ query: { collection: 'schedule' } }), res);
  assertEq(JSON.parse(res.body).schedule.length, 2);
  res = mockRes(); await db(oper({ query: { collection: 'schedule', channel: 'instagram' } }), res);
  assertEq(JSON.parse(res.body).schedule.length, 0);
  res = mockRes(); await db(oper({ query: { collection: 'schedule', status: 'posted' } }), res);
  assertEq(JSON.parse(res.body).schedule.length, 1);
  res = mockRes(); await db(oper({ query: { collection: 'schedule', from: '2026-12-02', to: '2026-12-02' } }), res);
  assertEq(JSON.parse(res.body).schedule.length, 2);
  res = mockRes(); await db(oper({ query: { collection: 'schedule', from: '2026-12-03' } }), res);
  assertEq(JSON.parse(res.body).schedule.length, 0);
  res = mockRes(); await db(oper({ query: { collection: 'schedule', to: '2026-12-01' } }), res);
  assertEq(JSON.parse(res.body).schedule.length, 0);
});
await t('GET schedule with bad from -> 400', async () => {
  const res = mockRes(); await db(oper({ query: { collection: 'schedule', from: 'Dec 2' } }), res);
  assertEq(res.statusCode, 400);
});
await t('GET one schedule item -> doc', async () => {
  const res = mockRes(); await db(oper({ query: { collection: 'schedule', id: scheduleId } }), res);
  assertEq(res.statusCode, 200);
  assertEq(JSON.parse(res.body).schedule.id, scheduleId);
  assertEq(JSON.parse(res.body).schedule.title, 'Backyard Stories — slide set');
});
await t('GET one schedule item missing -> 404', async () => {
  const res = mockRes(); await db(oper({ query: { collection: 'schedule', id: 'snope123' } }), res);
  assertEq(res.statusCode, 404);
});
await t('POST replace campaign wholesale -> 200, createdAt kept, entries replaced', async () => {
  const before = mockRes(); await db(oper({ query: { collection: 'campaigns', id: campaignId } }), before);
  const createdAt = JSON.parse(before.body).campaign.createdAt;
  const doc = { ...goodCampaign(), id: campaignId, status: 'ended', entries: [] };
  const res = mockRes();
  await db(oper({ method: 'POST', body: { collection: 'campaigns', doc } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.campaign.status, 'ended');
  assertEq(j.campaign.entries.length, 0);
  assertEq(j.campaign.createdAt, createdAt);
  assert(j.campaign.updatedAt && j.campaign.updatedAt !== createdAt, 'updatedAt bumped');
  assertEq(j.metrics.totalSpend, 0);
  assertEq(j.metrics.winner, null);
});
await t('POST replace campaign with bad doc -> 400, stored doc unchanged', async () => {
  const res = mockRes();
  await db(oper({ method: 'POST', body: { collection: 'campaigns', doc: { ...goodCampaign(), id: campaignId, platform: 'linkedin' } } }), res);
  assertEq(res.statusCode, 400);
  const get = mockRes(); await db(oper({ query: { collection: 'campaigns', id: campaignId } }), get);
  assertEq(JSON.parse(get.body).campaign.status, 'ended');
});
await t('POST replace missing campaign -> 404', async () => {
  const res = mockRes();
  await db(oper({ method: 'POST', body: { collection: 'campaigns', doc: { ...goodCampaign(), id: 'cnope123' } } }), res);
  assertEq(res.statusCode, 404);
});
await t('POST replace schedule to posted -> 200, postedAt stamped', async () => {
  const res = mockRes();
  await db(oper({ method: 'POST', body: { collection: 'schedule', doc: { ...goodItem(), id: scheduleId, status: 'posted' } } }), res);
  assertEq(res.statusCode, 200);
  const j = JSON.parse(res.body);
  assertEq(j.schedule.status, 'posted');
  assert(j.schedule.postedAt && typeof j.schedule.postedAt === 'string', 'postedAt stamped');
});
await t('whole-doc GET still returns all docs incl. campaigns + schedule', async () => {
  const res = mockRes(); await db(authed(), res);
  assertEq(res.statusCode, 200);
  const docs = JSON.parse(res.body).docs;
  assert(docs['campaigns/' + campaignId], 'campaign in whole doc');
  assert(docs['schedule/' + scheduleId], 'schedule item in whole doc');
});
await t('whole-doc POST still stores docs verbatim', async () => {
  const res = mockRes();
  await db(authed({ method: 'POST', body: { docs: { 'projects/p9': { id: 'p9', name: 'Kept' } } } }), res);
  assertEq(res.statusCode, 200);
  const get = mockRes(); await db(authed(), get);
  assertEq(JSON.parse(get.body).docs['projects/p9'].name, 'Kept');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
