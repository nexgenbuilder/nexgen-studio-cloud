'use strict';
/* NexGen Studio — Advertising campaigns, editor (Chunk 4, DESIGN.md §9).
   Ads dashboard + campaign detail. Follows the nx-deck.js pattern: no
   nx-editor.js rewrite, no nx-app.js change — the nav buttons get their
   setView() handler from nx-app.js at load, and this module re-renders on
   the same click (its listener is registered after nx-app.js, so setView
   runs first). Every edit goes through the operator API
   (POST /api/db { collection: 'campaigns', doc }); there is no local-only
   state the server never sees. Metrics shown are the SERVER-computed ones
   from GET responses (DESIGN.md §5); the add-entry form shows a live
   preview only, labelled as such, and the server figures replace it on save.
   Auth on the live site is the studio password cookie (same-origin fetch);
   the local harness answers /api/db without auth. */
(() => {
  const A = NX.app; if (!A || !A.el) return;
  const el = A.el, S = A.S;
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const PLATFORMS = [['meta', 'Meta'], ['tiktok', 'TikTok'], ['google', 'Google Ads']];
  const STATUSES = [['draft', 'Draft'], ['active', 'Active'], ['paused', 'Paused'], ['ended', 'Ended']];
  const OBJECTIVES = [['leads', 'Leads'], ['traffic', 'Traffic'], ['calls', 'Calls'], ['awareness', 'Awareness']];
  const platName = p => (PLATFORMS.find(x => x[0] === p) || [p, p])[1];
  const statusName = s => (STATUSES.find(x => x[0] === s) || [s, s])[1];
  const money = n => (n == null || isNaN(+n)) ? '—' : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const mult = n => (n == null || isNaN(+n)) ? '—' : Number(n).toFixed(2) + '×';
  const pct = n => (n == null || isNaN(+n)) ? '—' : (Number(n) * 100).toFixed(1) + '%';
  const num = n => (n == null || isNaN(+n)) ? '—' : Number(n).toLocaleString('en-US');
  const day = iso => { try { return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); } catch (e) { return iso || ''; } };

  // ------------------------------------------------------------ API (operator API, collection POST)
  async function apiGet(qs) {
    const r = await fetch('/api/db' + qs, { credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('Ads failed to load (' + r.status + ')'));
    return j;
  }
  async function apiPost(doc) {
    const r = await fetch('/api/db', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ collection: 'campaigns', doc }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('Save failed (' + r.status + ')'));
    return j;
  }
  const authNote = 'Sign in to the studio (password gate) to load Ads — the API needs the studio session.';

  // ------------------------------------------------------------ state
  const st = { brand: (S.brand && S.brand.id) || 'dpg', status: '', platform: '', detailId: null, list: [], err: '' };

  function brandOptions() {
    const ids = (S.brands || []).map(b => b.id);
    const out = [];
    for (const id of ['dpg', 'webflix']) if (ids.indexOf(id) < 0) out.push([id, id === 'dpg' ? 'DPG Outdoor Living' : 'Webflix']);
    for (const b of (S.brands || [])) out.push([b.id, b.name || b.id]);
    return out;
  }
  function brandSelect(onChange) {
    const sel = el('select'); sel.setAttribute('aria-label', 'Brand');
    for (const [id, name] of brandOptions()) { const o = el('option', null, name); o.value = id; if (id === st.brand) o.selected = true; sel.appendChild(o); }
    sel.onchange = () => onChange(sel.value);
    return sel;
  }
  async function pickBrand(id) {
    st.brand = id; st.detailId = null;
    const has = (S.brands || []).some(b => b.id === id);
    if (has && S.brand && S.brand.id !== id) { try { await A.switchBrand(id); } catch (e) { console.warn('ads brand switch', e); } }
    render();
  }
  function sampleBadge(doc) { return doc.sample ? el('span', 'badge-sample', 'SAMPLE') : null; }
  function chip(txt) { return el('span', 'chip', txt); }

  // ------------------------------------------------------------ list
  async function loadList() {
    const q = new URLSearchParams({ collection: 'campaigns', brand: st.brand });
    if (st.status) q.set('status', st.status);
    if (st.platform) q.set('platform', st.platform);
    const j = await apiGet('?' + q.toString());
    st.list = j.campaigns || [];
  }
  function metricGrid(m) {
    const g = el('div', 'ads-grid');
    const cells = [
      [money(m.totalSpend), 'Total spend'], [num(m.totalLeads), 'Leads'], [money(m.totalRevenue), 'Revenue'],
      [money(m.costPerLead), 'Cost per lead'], [mult(m.roas), 'ROAS'], [pct(m.roi), 'ROI'], [pct(m.ctr), 'CTR'],
      [num(m.totalClicks) + ' / ' + num(m.totalImpressions), 'Clicks / impressions'],
    ];
    for (const [v, l] of cells) { const d = el('div', 'metric'); d.appendChild(el('b', null, v)); d.appendChild(el('span', null, l)); g.appendChild(d); }
    return g;
  }
  function renderList(root) {
    const head = el('div', 'lib-head');
    head.appendChild(el('h1', null, 'Ads'));
    head.appendChild(el('span', 'grow'));
    const brandSel = brandSelect(id => pickBrand(id)); head.appendChild(brandSel);
    const stSel = el('select'); stSel.setAttribute('aria-label', 'Status filter');
    stSel.appendChild(Object.assign(el('option', null, 'All statuses'), { value: '' }));
    for (const [v, l] of STATUSES) { const o = el('option', null, l); o.value = v; if (v === st.status) o.selected = true; stSel.appendChild(o); }
    stSel.onchange = () => { st.status = stSel.value; render(); };
    head.appendChild(stSel);
    const plSel = el('select'); plSel.setAttribute('aria-label', 'Platform filter');
    plSel.appendChild(Object.assign(el('option', null, 'All platforms'), { value: '' }));
    for (const [v, l] of PLATFORMS) { const o = el('option', null, l); o.value = v; if (v === st.platform) o.selected = true; plSel.appendChild(o); }
    plSel.onchange = () => { st.platform = plSel.value; render(); };
    head.appendChild(plSel);
    const nb = el('button', 'btn primary', '+ New campaign'); nb.type = 'button';
    nb.onclick = () => { st.detailId = '__new'; render(); };
    head.appendChild(nb);
    root.appendChild(head);
    root.appendChild(el('p', 'ads-note', 'Campaigns are manual input + server-computed metrics (DESIGN.md §5). No live ad-account pulls in v1. Sample rows are labelled SAMPLE and are not real results.'));
    if (st.err) root.appendChild(el('p', 'ads-err', st.err));
    if (!st.list.length) { root.appendChild(el('p', 'ads-note', 'No campaigns for this brand yet.')); return; }
    for (const c of st.list) {
      const m = c.metrics || {};
      const card = el('div', 'ads-card'); card.tabIndex = 0; card.setAttribute('role', 'button');
      const open = () => { st.detailId = c.id; render(); };
      card.onclick = open;
      card.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
      const h = el('h3', null, c.name); card.appendChild(h);
      const meta = el('div', 'ads-meta');
      meta.appendChild(chip(statusName(c.status))); meta.appendChild(chip(platName(c.platform)));
      if (c.budget && c.budget.monthly != null) meta.appendChild(chip('Budget ' + money(c.budget.monthly) + '/mo'));
      const sb = sampleBadge(c); if (sb) meta.appendChild(sb);
      card.appendChild(meta);
      card.appendChild(el('p', null, 'Spend ' + money(m.totalSpend) + ' · ' + num(m.totalLeads) + ' leads · CPL ' + money(m.costPerLead) + ' · ROAS ' + mult(m.roas)));
      root.appendChild(card);
    }
  }

  // ------------------------------------------------------------ new campaign
  function renderNew(root) {
    const back = el('button', 'btn sm', '← All campaigns'); back.type = 'button'; back.onclick = () => { st.detailId = null; render(); };
    root.appendChild(back);
    const f = el('form', 'ads-form'); f.appendChild(el('h3', null, 'New campaign'));
    const row = (label, input) => { const d = el('div', 'fld'); const l = el('label', null, label); d.appendChild(l); d.appendChild(input); return d; };
    const grid = el('div', 'frow');
    const name = el('input'); name.required = true; name.maxLength = 120; name.placeholder = 'Backyard Season Push';
    const platform = el('select'); for (const [v, l] of PLATFORMS) { const o = el('option', null, l); o.value = v; platform.appendChild(o); }
    const objective = el('select'); for (const [v, l] of OBJECTIVES) { const o = el('option', null, l); o.value = v; objective.appendChild(o); }
    const status = el('select'); for (const [v, l] of STATUSES) { const o = el('option', null, l); o.value = v; if (v === 'draft') o.selected = true; status.appendChild(o); }
    const budget = el('input'); budget.type = 'number'; budget.min = '0'; budget.step = '0.01'; budget.placeholder = '2500';
    const start = el('input'); start.type = 'date';
    const end = el('input'); end.type = 'date';
    const vA = el('input'); vA.maxLength = 80; vA.placeholder = 'A — Pool hero photo';
    const vB = el('input'); vB.maxLength = 80; vB.placeholder = 'B — Patio + pavilion video (optional)';
    grid.appendChild(row('Name', name)); grid.appendChild(row('Platform', platform)); grid.appendChild(row('Objective', objective));
    grid.appendChild(row('Status', status)); grid.appendChild(row('Monthly budget (USD)', budget));
    grid.appendChild(row('Start date', start)); grid.appendChild(row('End date', end));
    grid.appendChild(row('Variant A name', vA)); grid.appendChild(row('Variant B name', vB));
    f.appendChild(grid);
    const msg = el('p', 'ads-err'); f.appendChild(msg);
    const save = el('button', 'btn primary', 'Create campaign'); save.type = 'submit';
    f.appendChild(save);
    f.onsubmit = async e => {
      e.preventDefault(); msg.textContent = '';
      if (!name.value.trim()) { msg.textContent = 'Type a campaign name.'; name.focus(); return; }
      const variants = [];
      if (vA.value.trim()) variants.push({ name: vA.value.trim() });
      if (vB.value.trim()) variants.push({ name: vB.value.trim() });
      save.disabled = true;
      try {
        const j = await apiPost({
          brand: st.brand, name: name.value.trim(), platform: platform.value, objective: objective.value,
          status: status.value, budget: { monthly: budget.value === '' ? 0 : +budget.value },
          startDate: start.value || null, endDate: end.value || null, variants, entries: [], sample: false,
        });
        A.toast('Campaign created.');
        st.detailId = j.campaign && j.campaign.id; render();
      } catch (err) { msg.textContent = err.message; save.disabled = false; }
    };
    root.appendChild(f);
  }

  // ------------------------------------------------------------ detail
  function table(headers, rows) {
    const t = el('table', 'ads-table');
    const thead = el('thead'); const tr = el('tr');
    for (const h of headers) { const th = el('th', h.num ? 'num' : null, h.label); tr.appendChild(th); }
    thead.appendChild(tr); t.appendChild(thead);
    const tb = el('tbody');
    for (const r of rows) { const row = el('tr'); for (const c of r) { const td = el('td', c.num ? 'num' : null, c.text); row.appendChild(td); } tb.appendChild(row); }
    t.appendChild(tb); return t;
  }
  function entryPreview(form, totals) {
    // Live preview only: mirrors the formulas, labelled preview (DESIGN.md §5).
    // The record figures are the server's, shown after save.
    const spend = +form.spend.value || 0, leads = +form.leads.value || 0, rev = +form.revenue.value || 0;
    const cpl = leads > 0 ? spend / leads : null;
    const roas = spend > 0 ? rev / spend : null;
    return 'Preview only — the server recomputes after save: this entry’s CPL ' + money(cpl) + ' · ROAS ' + mult(roas) +
      ' · new totals would be ' + money((totals.totalSpend || 0) + spend) + ' spend, ' + num((totals.totalLeads || 0) + leads) + ' leads.';
  }
  async function renderDetail(root, id) {
    let j;
    try { j = await apiGet('?collection=campaigns&id=' + encodeURIComponent(id)); }
    catch (e) { st.err = e.message.indexOf('401') >= 0 ? authNote : e.message; st.detailId = null; render(); return; }
    const c = j.campaign, m = j.metrics || {};
    const back = el('button', 'btn sm', '← All campaigns'); back.type = 'button'; back.onclick = () => { st.detailId = null; render(); };
    root.appendChild(back);
    const head = el('div', 'lib-head');
    head.appendChild(el('h1', null, c.name));
    head.appendChild(el('span', 'grow'));
    const sb = sampleBadge(c); if (sb) head.appendChild(sb);
    root.appendChild(head);
    const meta = el('div', 'ads-meta');
    meta.appendChild(chip(statusName(c.status))); meta.appendChild(chip(platName(c.platform)));
    meta.appendChild(chip((c.objective || '') + ' · ' + (c.placements || []).join(', ') || c.objective || ''));
    if (c.budget && c.budget.monthly != null) meta.appendChild(chip('Budget ' + money(c.budget.monthly) + '/mo'));
    if (c.startDate) meta.appendChild(chip('From ' + c.startDate));
    if (c.endDate) meta.appendChild(chip('to ' + c.endDate));
    root.appendChild(meta);
    // Status move (wholesale replace through the API).
    const stRow = el('div', 'ads-meta');
    stRow.appendChild(el('span', 'chip', 'Status:'));
    const stSel = el('select'); stSel.setAttribute('aria-label', 'Campaign status');
    for (const [v, l] of STATUSES) { const o = el('option', null, l); o.value = v; if (v === c.status) o.selected = true; stSel.appendChild(o); }
    stSel.onchange = async () => {
      try { await apiPost(Object.assign({}, c, { status: stSel.value, entries: c.entries || [], variants: c.variants || [] })); A.toast('Status updated.'); render(); }
      catch (e) { A.toast('Couldn’t update status: ' + e.message, 6000); stSel.value = c.status; }
    };
    stRow.appendChild(stSel);
    root.appendChild(stRow);
    root.appendChild(el('h3', null, 'Totals — server-computed'));
    root.appendChild(metricGrid(m));
    // A/B winner callout (computed by the server, never stored).
    const win = el('div', 'winner');
    if (m.winner) {
      const v = (c.variants || []).find(x => x.id === m.winner);
      const vm = (m.variants || []).find(x => x.variantId === m.winner);
      win.textContent = '🏆 A/B winner: ' + (v ? v.name : m.winner) + ' — ' + (m.winnerReason || 'lowest cost per lead') +
        ' (CPL ' + money(vm && vm.costPerLead) + ', ' + num(vm && vm.totalLeads) + ' leads, ' + money(vm && vm.totalSpend) + ' spend).';
    } else {
      win.textContent = 'No A/B winner yet — not enough data (a variant needs at least 1 lead and spend over $0).';
    }
    root.appendChild(win);
    // Variants with per-variant server metrics.
    root.appendChild(el('h3', null, 'Variants'));
    const vrows = (c.variants || []).map(v => {
      const vm = (m.variants || []).find(x => x.variantId === v.id) || {};
      const isWin = m.winner === v.id;
      return [
        { text: (isWin ? '🏆 ' : '') + v.name + (v.creative ? ' · creative: ' + v.creative : '') + (v.notes ? ' · ' + v.notes : '') },
        { text: money(vm.totalSpend), num: true }, { text: num(vm.totalLeads), num: true }, { text: money(vm.totalRevenue), num: true },
        { text: money(vm.costPerLead), num: true }, { text: mult(vm.roas), num: true }, { text: pct(vm.roi), num: true }, { text: pct(vm.ctr), num: true },
      ];
    });
    root.appendChild(table(
      [{ label: 'Variant' }, { label: 'Spend', num: true }, { label: 'Leads', num: true }, { label: 'Revenue', num: true },
       { label: 'CPL', num: true }, { label: 'ROAS', num: true }, { label: 'ROI', num: true }, { label: 'CTR', num: true }],
      vrows.length ? vrows : [[{ text: 'No variants yet.' }]]));
    // Progress (cumulative spend/leads by date, server series).
    root.appendChild(el('h3', null, 'Progress'));
    const prows = (m.progress || []).map(p => [
      { text: p.date }, { text: money(p.spend), num: true }, { text: num(p.leads), num: true },
      { text: money(p.cumulativeSpend), num: true }, { text: num(p.cumulativeLeads), num: true },
    ]);
    root.appendChild(table(
      [{ label: 'Date' }, { label: 'Spend', num: true }, { label: 'Leads', num: true }, { label: 'Cumulative spend', num: true }, { label: 'Cumulative leads', num: true }],
      prows.length ? prows : [[{ text: 'No entries yet.' }]]));
    // Entries table.
    root.appendChild(el('h3', null, 'Entries'));
    const vName = vid => { const v = (c.variants || []).find(x => x.id === vid); return v ? v.name : (vid ? vid : '— campaign total —'); };
    const erows = (c.entries || []).slice().sort((a, b) => String(a.date).localeCompare(String(b.date))).map(e => [
      { text: e.date }, { text: vName(e.variantId) }, { text: money(e.spend), num: true }, { text: num(e.leads), num: true },
      { text: money(e.revenue), num: true }, { text: num(e.impressions), num: true }, { text: num(e.clicks), num: true }, { text: e.notes || '' },
    ]);
    root.appendChild(table(
      [{ label: 'Date' }, { label: 'Variant' }, { label: 'Spend', num: true }, { label: 'Leads', num: true }, { label: 'Revenue', num: true },
       { label: 'Impressions', num: true }, { label: 'Clicks', num: true }, { label: 'Notes' }],
      erows.length ? erows : [[{ text: 'No entries yet — add the first one below.' }]]));
    // Add-entry form (get → append → wholesale replace through the API).
    const f = el('form', 'ads-form'); f.appendChild(el('h3', null, 'Add an entry'));
    const grid = el('div', 'frow');
    const mk = (label, input) => { const d = el('div', 'fld'); d.appendChild(el('label', null, label)); d.appendChild(input); return d; };
    const date = el('input'); date.type = 'date'; date.required = true; date.value = new Date().toISOString().slice(0, 10);
    const variant = el('select');
    variant.appendChild(Object.assign(el('option', null, 'Campaign total (no variant)'), { value: '' }));
    for (const v of (c.variants || [])) { const o = el('option', null, v.name); o.value = v.id; variant.appendChild(o); }
    const spend = el('input'); spend.type = 'number'; spend.min = '0'; spend.step = '0.01'; spend.required = true; spend.value = '0';
    const leads = el('input'); leads.type = 'number'; leads.min = '0'; leads.step = '1'; leads.required = true; leads.value = '0';
    const revenue = el('input'); revenue.type = 'number'; revenue.min = '0'; revenue.step = '0.01'; revenue.value = '0';
    const impressions = el('input'); impressions.type = 'number'; impressions.min = '0'; impressions.step = '1'; impressions.value = '0';
    const clicks = el('input'); clicks.type = 'number'; clicks.min = '0'; clicks.step = '1'; clicks.value = '0';
    const notes = el('input'); notes.maxLength = 280; notes.placeholder = 'Notes (optional)';
    grid.appendChild(mk('Date', date)); grid.appendChild(mk('Variant', variant)); grid.appendChild(mk('Spend (USD)', spend));
    grid.appendChild(mk('Leads', leads)); grid.appendChild(mk('Revenue (USD)', revenue)); grid.appendChild(mk('Impressions', impressions));
    grid.appendChild(mk('Clicks', clicks)); grid.appendChild(mk('Notes', notes));
    f.appendChild(grid);
    const prev = el('p', 'ads-note', entryPreview({ spend, leads, revenue }, m)); f.appendChild(prev);
    const updPrev = () => { prev.textContent = entryPreview({ spend, leads, revenue }, m); };
    [spend, leads, revenue].forEach(i => i.addEventListener('input', updPrev));
    const msg = el('p', 'ads-err'); f.appendChild(msg);
    const save = el('button', 'btn primary', 'Add entry'); save.type = 'submit'; f.appendChild(save);
    f.onsubmit = async e => {
      e.preventDefault(); msg.textContent = ''; save.disabled = true;
      const entry = {
        date: date.value, variantId: variant.value || null,
        spend: +spend.value || 0, leads: Math.round(+leads.value || 0), revenue: +revenue.value || 0,
        impressions: Math.round(+impressions.value || 0), clicks: Math.round(+clicks.value || 0), notes: notes.value.trim(),
      };
      try {
        await apiPost(Object.assign({}, c, { entries: (c.entries || []).concat([entry]) }));
        A.toast('Entry added — figures are the server’s.');
        render();
      } catch (err) { msg.textContent = err.message; save.disabled = false; }
    };
    root.appendChild(f);
    root.appendChild(el('p', 'ads-note', 'Created ' + day(c.createdAt) + (c.updatedAt ? ' · updated ' + day(c.updatedAt) : '') + '.'));
  }

  // ------------------------------------------------------------ render + hooks
  async function render() {
    const root = document.getElementById('adsRoot'); if (!root) return;
    root.textContent = '';
    st.err = '';
    if (st.detailId === '__new') { renderNew(root); return; }
    if (st.detailId) { await renderDetail(root, st.detailId); return; }
    try { await loadList(); } catch (e) { st.err = e.message.indexOf('401') >= 0 ? authNote : e.message; }
    renderList(root);
  }
  // Re-render when the Ads view opens (nx-app.js already wired setView to
  // these buttons; this listener runs after it) and when the brand switches.
  document.querySelectorAll('.nav [data-view="ads"]').forEach(b => b.addEventListener('click', () => setTimeout(render, 0)));
  if (A.switchBrand && !A.switchBrand.__nxAdsWrapped) {
    const orig = A.switchBrand;
    const wrapped = async (...args) => { const r = await orig(...args); if (document.body.classList.contains('view-ads')) render(); return r; };
    wrapped.__nxAdsWrapped = true; A.switchBrand = wrapped;
  }

  NX.ads = { render, refresh: render, state: st };
})();
