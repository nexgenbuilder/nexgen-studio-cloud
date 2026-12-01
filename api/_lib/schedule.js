// Schedule model for the content scheduling system (DESIGN.md §6).
// Pure functions, no I/O. Server is the authority: POST with a `doc`
// body validates wholesale via validateScheduleItem().
//
// A scheduled item is a db doc, key `schedule/<id>` (NOT a project).
// v1 is SCHEDULING + TRACKING only — no auto-posting.
export const SCHEDULE_CHANNELS = ['tiktok', 'instagram', 'facebook', 'youtube', 'x'];
export const SCHEDULE_OUTPUT_TYPES = ['video', 'deck', 'still'];
export const SCHEDULE_STATUSES = ['draft', 'scheduled', 'posted'];

const MAX_TITLE = 120;
const MAX_OUTPUT_ID = 120;
const MAX_NOTES = 280;
// ISO 8601 date-time: YYYY-MM-DDTHH:MM[:SS[.fff]][Z|±HH:MM]
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/;

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function isStr(v) { return typeof v === 'string'; }
function validDateTime(s) {
  return isStr(s) && DATETIME_RE.test(s) && Number.isFinite(Date.parse(s));
}

// Validate + normalize a schedule item. Returns { ok: true, item } with
// defaults filled in, or { ok: false, error }.
//  - brand matches the projects regex (/^[a-z0-9-]{1,32}$/), default 'dpg'.
//  - channel in tiktok | instagram | facebook | youtube | x.
//    outputType in video | deck | still.
//  - outputId string ≤ 120 when set (shape only — the server does NOT
//    verify the project exists). outputName 1–120 when set.
//  - title 1–120 chars. scheduledAt valid ISO 8601 date-time.
//  - status in draft | scheduled | posted. When status becomes `posted`
//    and postedAt is empty, the server stamps postedAt = now (pass `now`
//    as an ISO string for determinism in tests; defaults to now).
//  - notes ≤ 280.
export function validateScheduleItem(input, now) {
  if (!isObj(input)) return { ok: false, error: 'schedule item must be an object' };
  const brand = input.brand === undefined ? 'dpg' : input.brand;
  if (!isStr(brand) || !/^[a-z0-9-]{1,32}$/.test(brand)) return { ok: false, error: 'bad brand' };
  const channel = input.channel;
  if (!SCHEDULE_CHANNELS.includes(channel)) {
    return { ok: false, error: `channel must be one of ${SCHEDULE_CHANNELS.join(', ')}` };
  }
  const outputType = input.outputType;
  if (!SCHEDULE_OUTPUT_TYPES.includes(outputType)) {
    return { ok: false, error: `outputType must be one of ${SCHEDULE_OUTPUT_TYPES.join(', ')}` };
  }
  let outputId = '';
  if (input.outputId !== undefined && input.outputId !== null) {
    if (!isStr(input.outputId) || input.outputId.length > MAX_OUTPUT_ID) {
      return { ok: false, error: `outputId must be a string ≤ ${MAX_OUTPUT_ID} chars` };
    }
    outputId = input.outputId;
  }
  let outputName = '';
  if (input.outputName !== undefined && input.outputName !== null && input.outputName !== '') {
    if (!isStr(input.outputName) || input.outputName.length > MAX_TITLE) {
      return { ok: false, error: `outputName must be 1–${MAX_TITLE} chars` };
    }
    outputName = input.outputName;
  }
  if (!isStr(input.title) || !input.title.trim() || input.title.length > MAX_TITLE) {
    return { ok: false, error: 'title must be 1–120 chars' };
  }
  if (!validDateTime(input.scheduledAt)) {
    return { ok: false, error: 'scheduledAt must be a valid ISO 8601 date-time' };
  }
  const status = input.status === undefined ? 'draft' : input.status;
  if (!SCHEDULE_STATUSES.includes(status)) {
    return { ok: false, error: `status must be one of ${SCHEDULE_STATUSES.join(', ')}` };
  }
  if (input.notes !== undefined && (!isStr(input.notes) || input.notes.length > MAX_NOTES)) {
    return { ok: false, error: `notes must be a string ≤ ${MAX_NOTES} chars` };
  }
  let postedAt = null;
  if (input.postedAt !== undefined && input.postedAt !== null && input.postedAt !== '') {
    if (!validDateTime(input.postedAt)) return { ok: false, error: 'postedAt must be a valid ISO 8601 date-time' };
    postedAt = input.postedAt;
  }
  if (status === 'posted' && !postedAt) {
    postedAt = isStr(now) && now ? now : new Date().toISOString();
  }
  const item = {
    brand, channel, outputType, outputId, outputName,
    title: input.title.trim(), scheduledAt: input.scheduledAt,
    status, notes: input.notes === undefined ? '' : input.notes,
    postedAt, sample: input.sample === true,
  };
  if (isStr(input.id) && input.id) item.id = input.id;
  if (isStr(input.createdAt) && input.createdAt) item.createdAt = input.createdAt;
  if (isStr(input.updatedAt) && input.updatedAt) item.updatedAt = input.updatedAt;
  return { ok: true, item };
}
