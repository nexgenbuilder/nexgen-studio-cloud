// Campaign model + metrics for the Ads platform (DESIGN.md §5).
// Pure functions, no I/O. Server is the authority: POST with a `doc`
// body validates wholesale via validateCampaign(); GET responses carry
// server-computed metrics from computeCampaignMetrics(). The editor
// displays the server-computed metrics; it never computes its own
// for the record.
//
// A campaign is a db doc, key `campaigns/<id>` (NOT a project).
// Money is rounded to 2dp, ratios to 4dp. Ratios are null when their
// denominator is 0.
export const CAMPAIGN_PLATFORMS = ['meta', 'tiktok', 'google'];
export const CAMPAIGN_STATUSES = ['draft', 'active', 'paused', 'ended'];
export const CAMPAIGN_OBJECTIVES = ['leads', 'traffic', 'calls', 'awareness'];
export const META_PLACEMENTS = ['facebook', 'instagram'];

const MAX_VARIANTS = 10;
const MAX_NAME = 120;
const MAX_VARIANT_NAME = 80;
const MAX_NOTES = 280;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function isStr(v) { return typeof v === 'string'; }
function uid(prefix) { return prefix + Math.random().toString(36).slice(2, 14); }
function round2(n) { return Math.round(n * 100) / 100; }
function round4(n) { return Math.round(n * 10000) / 10000; }

function validDate(s) {
  if (!isStr(s) || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Validate + normalize a campaign. Returns { ok: true, campaign } with
// defaults filled in and server-assigned ids for variants/entries that
// lack one, or { ok: false, error }.
//  - brand matches the projects regex (/^[a-z0-9-]{1,32}$/), default 'dpg'.
//  - name 1–120 chars; platform/status/objective from the enums above.
//  - placements (meta only) subset of facebook | instagram.
//  - budget.monthly ≥ 0 when set; startDate/endDate YYYY-MM-DD when set,
//    endDate ≥ startDate when both set.
//  - variants: array ≤ 10; each { id?, name 1–80, creative? string,
//    notes? ≤ 280 }. entries: array; each { id?, date YYYY-MM-DD,
//    variantId? (must match a variant id when set), spend ≥ 0 number,
//    leads/revenue/impressions/clicks integers ≥ 0, notes? ≤ 280 }.
//  - PATCH replaces the campaign wholesale (validated, like patch-deck).
export function validateCampaign(input) {
  if (!isObj(input)) return { ok: false, error: 'campaign must be an object' };
  const brand = input.brand === undefined ? 'dpg' : input.brand;
  if (!isStr(brand) || !/^[a-z0-9-]{1,32}$/.test(brand)) return { ok: false, error: 'bad brand' };
  if (!isStr(input.name) || !input.name.trim() || input.name.length > MAX_NAME) {
    return { ok: false, error: 'name must be 1–120 chars' };
  }
  const platform = input.platform;
  if (!CAMPAIGN_PLATFORMS.includes(platform)) {
    return { ok: false, error: `platform must be one of ${CAMPAIGN_PLATFORMS.join(', ')}` };
  }
  const status = input.status === undefined ? 'draft' : input.status;
  if (!CAMPAIGN_STATUSES.includes(status)) {
    return { ok: false, error: `status must be one of ${CAMPAIGN_STATUSES.join(', ')}` };
  }
  const objective = input.objective === undefined ? 'leads' : input.objective;
  if (!CAMPAIGN_OBJECTIVES.includes(objective)) {
    return { ok: false, error: `objective must be one of ${CAMPAIGN_OBJECTIVES.join(', ')}` };
  }
  const placements = input.placements === undefined ? [] : input.placements;
  if (!Array.isArray(placements) || placements.some((p) => !META_PLACEMENTS.includes(p))) {
    return { ok: false, error: 'placements must be a subset of facebook, instagram' };
  }
  if (platform !== 'meta' && placements.length > 0) {
    return { ok: false, error: 'placements are meta only' };
  }
  let budget = {};
  if (input.budget !== undefined && input.budget !== null) {
    if (!isObj(input.budget)) return { ok: false, error: 'budget must be an object' };
    if (input.budget.monthly !== undefined && input.budget.monthly !== null) {
      const m = input.budget.monthly;
      if (typeof m !== 'number' || !Number.isFinite(m) || m < 0) {
        return { ok: false, error: 'budget.monthly must be a number ≥ 0' };
      }
      budget = { monthly: round2(m) };
    }
  }
  const startDate = input.startDate === undefined || input.startDate === null ? null : input.startDate;
  if (startDate !== null && !validDate(startDate)) return { ok: false, error: 'startDate must be YYYY-MM-DD' };
  const endDate = input.endDate === undefined || input.endDate === null ? null : input.endDate;
  if (endDate !== null && !validDate(endDate)) return { ok: false, error: 'endDate must be YYYY-MM-DD' };
  if (startDate !== null && endDate !== null && endDate < startDate) {
    return { ok: false, error: 'endDate must be ≥ startDate' };
  }
  const rawVariants = input.variants === undefined ? [] : input.variants;
  if (!Array.isArray(rawVariants) || rawVariants.length > MAX_VARIANTS) {
    return { ok: false, error: `variants must be an array ≤ ${MAX_VARIANTS}` };
  }
  const variants = [];
  const variantIds = new Set();
  for (let i = 0; i < rawVariants.length; i++) {
    const v = rawVariants[i];
    if (!isObj(v)) return { ok: false, error: `variant ${i} must be an object` };
    if (!isStr(v.name) || !v.name.trim() || v.name.length > MAX_VARIANT_NAME) {
      return { ok: false, error: `variant ${i} name must be 1–80 chars` };
    }
    if (v.creative !== undefined && !isStr(v.creative)) {
      return { ok: false, error: `variant ${i} creative must be a string` };
    }
    if (v.notes !== undefined && (!isStr(v.notes) || v.notes.length > MAX_NOTES)) {
      return { ok: false, error: `variant ${i} notes must be a string ≤ ${MAX_NOTES} chars` };
    }
    let id = v.id;
    if (id === undefined || id === null || id === '') {
      do { id = uid('v'); } while (variantIds.has(id));
    } else if (!isStr(id)) {
      return { ok: false, error: `variant ${i} id must be a string` };
    }
    if (variantIds.has(id)) return { ok: false, error: `duplicate variant id ${id}` };
    variantIds.add(id);
    variants.push({ id, name: v.name.trim(), creative: v.creative === undefined ? '' : v.creative, notes: v.notes === undefined ? '' : v.notes });
  }
  const rawEntries = input.entries === undefined ? [] : input.entries;
  if (!Array.isArray(rawEntries)) return { ok: false, error: 'entries must be an array' };
  const entries = [];
  const entryIds = new Set();
  for (let i = 0; i < rawEntries.length; i++) {
    const e = rawEntries[i];
    if (!isObj(e)) return { ok: false, error: `entry ${i} must be an object` };
    if (!validDate(e.date)) return { ok: false, error: `entry ${i} date must be YYYY-MM-DD` };
    const variantId = e.variantId === undefined || e.variantId === null ? null : e.variantId;
    if (variantId !== null && (!isStr(variantId) || !variantIds.has(variantId))) {
      return { ok: false, error: `entry ${i} variantId must match a variant id` };
    }
    const spend = e.spend === undefined ? 0 : e.spend;
    if (typeof spend !== 'number' || !Number.isFinite(spend) || spend < 0) {
      return { ok: false, error: `entry ${i} spend must be a number ≥ 0` };
    }
    const ints = {};
    for (const f of ['leads', 'revenue', 'impressions', 'clicks']) {
      const val = e[f] === undefined ? 0 : e[f];
      if (!Number.isInteger(val) || val < 0) {
        return { ok: false, error: `entry ${i} ${f} must be an integer ≥ 0` };
      }
      ints[f] = val;
    }
    if (e.notes !== undefined && (!isStr(e.notes) || e.notes.length > MAX_NOTES)) {
      return { ok: false, error: `entry ${i} notes must be a string ≤ ${MAX_NOTES} chars` };
    }
    let id = e.id;
    if (id === undefined || id === null || id === '') {
      do { id = uid('e'); } while (entryIds.has(id));
    } else if (!isStr(id)) {
      return { ok: false, error: `entry ${i} id must be a string` };
    }
    if (entryIds.has(id)) return { ok: false, error: `duplicate entry id ${id}` };
    entryIds.add(id);
    entries.push({
      id, date: e.date, variantId,
      spend: round2(spend),
      leads: ints.leads, revenue: ints.revenue,
      impressions: ints.impressions, clicks: ints.clicks,
      notes: e.notes === undefined ? '' : e.notes,
    });
  }
  const campaign = {
    brand, name: input.name.trim(), platform, status, objective,
    placements: [...placements], budget, startDate, endDate,
    variants, entries,
    sample: input.sample === true,
  };
  if (isStr(input.id) && input.id) campaign.id = input.id;
  if (isStr(input.createdAt) && input.createdAt) campaign.createdAt = input.createdAt;
  if (isStr(input.updatedAt) && input.updatedAt) campaign.updatedAt = input.updatedAt;
  return { ok: true, campaign };
}

function sumEntries(entries) {
  const t = { spend: 0, leads: 0, revenue: 0, impressions: 0, clicks: 0 };
  for (const e of entries) {
    t.spend += e.spend || 0;
    t.leads += e.leads || 0;
    t.revenue += e.revenue || 0;
    t.impressions += e.impressions || 0;
    t.clicks += e.clicks || 0;
  }
  return t;
}

// Same formulas over a set of entries: totals + costPerLead / roas /
// roi / ctr (null when the denominator is 0). Money 2dp, ratios 4dp.
function metricsFor(entries) {
  const t = sumEntries(entries);
  const spend = round2(t.spend);
  return {
    totalSpend: spend,
    totalLeads: t.leads,
    totalRevenue: round2(t.revenue),
    totalImpressions: t.impressions,
    totalClicks: t.clicks,
    costPerLead: t.leads > 0 ? round4(spend / t.leads) : null,
    roas: spend > 0 ? round4(t.revenue / spend) : null,
    roi: spend > 0 ? round4((t.revenue - spend) / spend) : null,
    ctr: t.impressions > 0 ? round4(t.clicks / t.impressions) : null,
  };
}

// Compute a campaign's metrics (assumes a validated campaign — call
// validateCampaign() first). Returns totals + per-variant metrics +
// A/B winner + progress series. Entries with variantId null count
// toward campaign totals only, never toward a variant.
// Winner: among variants with ≥ 1 lead AND spend > 0, lowest
// costPerLead; tie-break highest roas. No qualifier → winner null,
// winnerReason 'not enough data'. Winner is computed, never stored.
export function computeCampaignMetrics(campaign) {
  const entries = Array.isArray(campaign && campaign.entries) ? campaign.entries : [];
  const variants = Array.isArray(campaign && campaign.variants) ? campaign.variants : [];
  const totals = metricsFor(entries);
  const perVariant = variants.map((v) => {
    const m = metricsFor(entries.filter((e) => e.variantId === v.id));
    return { variantId: v.id, name: v.name || '', ...m };
  });
  let winner = null;
  let winnerReason = 'not enough data';
  const qualified = perVariant.filter((m) => m.totalLeads >= 1 && m.totalSpend > 0);
  if (qualified.length) {
    qualified.sort((a, b) => {
      if (a.costPerLead !== b.costPerLead) return a.costPerLead - b.costPerLead;
      return (b.roas ?? -Infinity) - (a.roas ?? -Infinity);
    });
    winner = qualified[0].variantId;
    winnerReason = 'lowest cost per lead';
  }
  const sorted = [...entries].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  let cumulativeSpend = 0;
  let cumulativeLeads = 0;
  const progress = sorted.map((e) => {
    cumulativeSpend = round2(cumulativeSpend + (e.spend || 0));
    cumulativeLeads += e.leads || 0;
    return {
      date: e.date,
      spend: round2(e.spend || 0),
      leads: e.leads || 0,
      cumulativeSpend,
      cumulativeLeads,
    };
  });
  return { ...totals, variants: perVariant, winner, winnerReason, progress };
}
