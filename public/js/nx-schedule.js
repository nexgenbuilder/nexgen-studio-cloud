'use strict';
/* NexGen Studio — Content scheduling, editor (Chunk 4, DESIGN.md §9).
   Week calendar of scheduled studio outputs. Follows the nx-deck.js
   pattern: no nx-editor.js rewrite, no nx-app.js change — the nav buttons
   get their setView() handler from nx-app.js at load, and this module
   re-renders on the same click (its listener is registered after
   nx-app.js, so setView runs first). Every edit goes through the operator
   API (POST /api/db { collection: 'schedule', doc }); there is no
   local-only state the server never sees. Marking posted goes through the
   same POST; the server stamps postedAt. A scheduled item links to its
   studio output: clicking opens it when the id resolves to a project,
   otherwise the item shows "output missing". Auth on the live site is the
   studio password cookie (same-origin fetch); the local harness answers
   /api/db without auth. */
(() => {
  const A = NX.app; if (!A || !A.el) return;
  const el = A.el, S = A.S;
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const CHANNELS = [['tiktok', 'TikTok'], ['instagram', 'Instagram'], ['facebook', 'Facebook'], ['youtube', 'YouTube'], ['x', 'X']];
  const OUTPUT_TYPES = [['video', 'Video'], ['deck', 'Deck'], ['still', 'Still']];
  const STATUSES = [['draft', 'Draft'], ['scheduled', 'Scheduled'], ['posted', 'Posted']];
  const chanName = c => (CHANNELS.find(x => x[0] === c) || [c, c])[1];
  const typeName = t => (OUTPUT_TYPES.find(x => x[0] === t) || [t, t])[1];
  const statusName = s => (STATUSES.find(x => x[0] === s) || [s, s])[1];
  const dayName = iso => { try { return new Date(iso + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }); } catch (e) { return iso || ''; } };
  const timeOf = iso => { try { return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); } catch (e) { return ''; } };
  const dateOf = iso => String(iso || '').slice(0, 10);
  const toLocalInput = iso => { if (!iso) return ''; const d = new Date(iso); if (isNaN(d)) return ''; const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()); };

  // ------------------------------------------------------------ API (operator API, collection POST)
  async function apiGet(qs) {
    const r = await fetch('/api/db' + qs, { credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('Schedule failed to load (' + r.status + ')'));
    return j;
  }
  async function apiPost(doc) {
    const r = await fetch('/api/db', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ collection: 'schedule', doc }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('Save failed (' + r.status + ')'));
    return j;
  }
  const authNote = 'Sign in to the studio (password gate) to load Schedule — the API needs the studio session.';

  // ------------------------------------------------------------ state
  function mondayOf(d) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; }
  const isoDay = d => { const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); };
  const st = { brand: (S.brand && S.brand.id) || 'dpg', channel: '', weekOffset: 0, items: [], err: '', editId: null, missing: {} };

  function brandOptions() {
    const ids = (S.brands || []).map(b => b.id);
    const out = [];
    for (const id of ['dpg', 'webflix']) if (ids.indexOf(id) < 0) out.push([id, id === 'dpg' ? 'DPG Outdoor Living' : 'Webflix']);
    for (const b of (S.brands || [])) out.push([b.id, b.name || b.id]);
    return out;
  }
  async function pickBrand(id) {
    st.brand = id; st.editId = null;
    const has = (S.brands || []).some(b => b.id === id);
    if (has && S.brand && S.brand.id !== id) { try { await A.switchBrand(id); } catch (e) { console.warn('schedule brand switch', e); } }
    render();
  }
  function chip(txt) { return el('span', 'chip', txt); }

  // ------------------------------------------------------------ output resolution
  function resolveOutput(item) {
    if (!item.outputId) return null;
    const fromList = (S.projects || []).find(p => p.id === item.outputId);
    if (fromList) return fromList;
    if (S.proj && S.proj.id === item.outputId) return S.proj;
    return null;
  }
  function openOutput(item, noteEl) {
    const proj = resolveOutput(item);
    if (!proj) { if (noteEl) noteEl.textContent = 'output missing — no studio project with id ' + item.outputId + '.'; A.toast('Output missing: no studio project with that id.', 5000); return; }
    if (noteEl) noteEl.textContent = '';
    A.openProject(proj);
  }

  // ------------------------------------------------------------ week load
  async function loadWeek() {
    const mon = mondayOf(new Date()); mon.setDate(mon.getDate() + st.weekOffset * 7);
    const sun = new Date(mon); sun.setDate(sun.getDate() + 6);
    const q = new URLSearchParams({ collection: 'schedule', brand: st.brand, from: isoDay(mon), to: isoDay(sun) });
    if (st.channel) q.set('channel', st.channel);
    const j = await apiGet('?' + q.toString());
    st.items = j.schedule || [];
    st.week = { mon: isoDay(mon), sun: isoDay(sun) };
  }

  // ------------------------------------------------------------ item form
  function itemForm(root, item) {
    const editing = !!item;
    const f = el('form', 'ads-form');
    f.appendChild(el('h3', null, editing ? 'Edit scheduled item' : 'New scheduled item'));
    const grid = el('div', 'frow');
    const mk = (label, input) => { const d = el('div', 'fld'); d.appendChild(el('label', null, label)); d.appendChild(input); return d; };
    const title = el('input'); title.required = true; title.maxLength = 120; title.value = (item && item.title) || ''; title.placeholder = 'Backyard Stories — slide set';
    const channel = el('select'); for (const [v, l] of CHANNELS) { const o = el('option', null, l); o.value = v; if (item && item.channel === v) o.selected = true; channel.appendChild(o); }
    const outputType = el('select'); for (const [v, l] of OUTPUT_TYPES) { const o = el('option', null, l); o.value = v; if (item && item.outputType === v) o.selected = true; outputType.appendChild(o); }
    const outputId = el('input'); outputId.maxLength = 120; outputId.value = (item && item.outputId) || ''; outputId.placeholder = 'Project id (e.g. pdeck1)';
    const outputName = el('input'); outputName.maxLength = 120; outputName.value = (item && item.outputName) || ''; outputName.placeholder = 'Deck · Backyard Stories';
    const when = el('input'); when.type = 'datetime-local'; when.required = true; when.value = item ? toLocalInput(item.scheduledAt) : '';
    const status = el('select'); for (const [v, l] of STATUSES) { const o = el('option', null, l); o.value = v; if (item && item.status === v) o.selected = true; if (!item && v === 'scheduled') o.selected = true; status.appendChild(o); }
    const notes = el('input'); notes.maxLength = 280; notes.value = (item && item.notes) || ''; notes.placeholder = 'Notes (optional)';
    grid.appendChild(mk('Title', title)); grid.appendChild(mk('Channel', channel)); grid.appendChild(mk('Output type', outputType));
    grid.appendChild(mk('Output id', outputId)); grid.appendChild(mk('Output name', outputName)); grid.appendChild(mk('Date & time', when));
    grid.appendChild(mk('Status', status)); grid.appendChild(mk('Notes', notes));
    f.appendChild(grid);
    f.appendChild(el('p', 'ads-note', 'Scheduling + tracking only in v1 — no auto-posting. The output link opens the studio project when the id resolves; otherwise it shows “output missing”.'));
    const msg = el('p', 'ads-err'); f.appendChild(msg);
    const save = el('button', 'btn primary', editing ? 'Save changes' : 'Schedule item'); save.type = 'submit'; f.appendChild(save);
    if (editing) {
      const cancel = el('button', 'btn', 'Cancel'); cancel.type = 'button'; cancel.onclick = () => { st.editId = null; render(); };
      f.appendChild(cancel);
    }
    f.onsubmit = async e => {
      e.preventDefault(); msg.textContent = ''; save.disabled = true;
      const doc = {
        brand: st.brand, title: title.value.trim(), channel: channel.value, outputType: outputType.value,
        outputId: outputId.value.trim(), outputName: outputName.value.trim(),
        scheduledAt: new Date(when.value).toISOString(), status: status.value, notes: notes.value.trim(),
      };
      if (editing) { doc.id = item.id; doc.createdAt = item.createdAt; doc.postedAt = item.postedAt || null; }
      try {
        await apiPost(doc);
        A.toast(editing ? 'Item updated.' : 'Item scheduled.');
        st.editId = null; render();
      } catch (err) { msg.textContent = err.message; save.disabled = false; }
    };
    root.appendChild(f);
  }

  // ------------------------------------------------------------ render
  async function render() {
    const root = document.getElementById('schedRoot'); if (!root) return;
    root.textContent = '';
    st.err = '';
    const head = el('div', 'lib-head');
    head.appendChild(el('h1', null, 'Schedule'));
    head.appendChild(el('span', 'grow'));
    const brandSel = el('select'); brandSel.setAttribute('aria-label', 'Brand');
    for (const [id, name] of brandOptions()) { const o = el('option', null, name); o.value = id; if (id === st.brand) o.selected = true; brandSel.appendChild(o); }
    brandSel.onchange = () => pickBrand(brandSel.value);
    head.appendChild(brandSel);
    const chSel = el('select'); chSel.setAttribute('aria-label', 'Channel filter');
    chSel.appendChild(Object.assign(el('option', null, 'All channels'), { value: '' }));
    for (const [v, l] of CHANNELS) { const o = el('option', null, l); o.value = v; if (v === st.channel) o.selected = true; chSel.appendChild(o); }
    chSel.onchange = () => { st.channel = chSel.value; render(); };
    head.appendChild(chSel);
    root.appendChild(head);
    root.appendChild(el('p', 'ads-note', 'Week view — one group per day. Draft → scheduled → posted. Marking posted stamps the posted time on the server.'));
    if (st.err) root.appendChild(el('p', 'ads-err', st.err));
    // Week navigation.
    const nav = el('div', 'ads-meta');
    const prev = el('button', 'btn sm', '← Previous week'); prev.type = 'button'; prev.onclick = () => { st.weekOffset--; render(); };
    const next = el('button', 'btn sm', 'Next week →'); next.type = 'button'; next.onclick = () => { st.weekOffset++; render(); };
    const today = el('button', 'btn sm', 'This week'); today.type = 'button'; today.onclick = () => { st.weekOffset = 0; render(); };
    nav.appendChild(prev); nav.appendChild(next); nav.appendChild(today);
    root.appendChild(nav);
    try { await loadWeek(); } catch (e) { st.err = e.message.indexOf('401') >= 0 ? authNote : e.message; root.appendChild(el('p', 'ads-err', st.err)); }
    if (st.week) root.appendChild(el('h3', null, 'Week of ' + st.week.mon + ' – ' + st.week.sun));
    // Day groups.
    const days = [];
    if (st.week) { const d = new Date(st.week.mon + 'T12:00:00'); for (let i = 0; i < 7; i++) { days.push(isoDay(d)); d.setDate(d.getDate() + 1); } }
    for (const d of days) {
      const group = el('div', 'day-group');
      group.appendChild(el('h3', null, dayName(d)));
      const items = st.items.filter(it => dateOf(it.scheduledAt) === d)
        .sort((a, b) => String(a.scheduledAt).localeCompare(String(b.scheduledAt)));
      if (!items.length) { group.appendChild(el('p', 'ads-note', 'Nothing scheduled.')); root.appendChild(group); continue; }
      for (const it of items) {
        const card = el('div', 'sched-item');
        card.appendChild(el('h4', null, it.title + ' · ' + timeOf(it.scheduledAt)));
        const meta = el('div', 'ads-meta');
        meta.appendChild(chip(chanName(it.channel))); meta.appendChild(chip(typeName(it.outputType))); meta.appendChild(chip(statusName(it.status)));
        if (it.sample) meta.appendChild(el('span', 'badge-sample', 'SAMPLE'));
        card.appendChild(meta);
        if (it.outputName || it.outputId) card.appendChild(el('p', null, 'Output: ' + (it.outputName || it.outputId || '')));
        if (it.notes) card.appendChild(el('p', null, it.notes));
        if (it.postedAt) card.appendChild(el('p', null, 'Posted ' + new Date(it.postedAt).toLocaleString()));
        const noteEl = el('p', 'ads-err'); card.appendChild(noteEl);
        const row = el('div', 'row');
        if (it.outputId) {
          const open = el('button', 'btn sm', 'Open output'); open.type = 'button'; open.onclick = () => openOutput(it, noteEl);
          row.appendChild(open);
        }
        if (it.status === 'draft') {
          const sched = el('button', 'btn sm', 'Mark scheduled'); sched.type = 'button';
          sched.onclick = async () => { try { await apiPost(Object.assign({}, it, { status: 'scheduled' })); A.toast('Item scheduled.'); render(); } catch (e) { A.toast('Couldn’t update: ' + e.message, 6000); } };
          row.appendChild(sched);
        }
        if (it.status === 'scheduled') {
          const post = el('button', 'btn sm primary', 'Mark posted'); post.type = 'button';
          post.onclick = async () => { try { await apiPost(Object.assign({}, it, { status: 'posted' })); A.toast('Marked posted — the server stamped the time.'); render(); } catch (e) { A.toast('Couldn’t update: ' + e.message, 6000); } };
          row.appendChild(post);
        }
        const edit = el('button', 'btn sm', 'Edit'); edit.type = 'button'; edit.onclick = () => { st.editId = it.id; render(); };
        row.appendChild(edit);
        card.appendChild(row);
        if (st.missing[it.id]) noteEl.textContent = st.missing[it.id];
        group.appendChild(card);
      }
      root.appendChild(group);
    }
    // Item form (edit mode shows the item, otherwise a blank new-item form).
    const editing = st.editId ? st.items.find(i => i.id === st.editId) : null;
    itemForm(root, editing || null);
  }

  // Re-render when the Schedule view opens (nx-app.js already wired setView
  // to these buttons; this listener runs after it) and when the brand switches.
  document.querySelectorAll('.nav [data-view="schedule"]').forEach(b => b.addEventListener('click', () => setTimeout(render, 0)));
  if (A.switchBrand && !A.switchBrand.__nxSchedWrapped) {
    const orig = A.switchBrand;
    const wrapped = async (...args) => { const r = await orig(...args); if (document.body.classList.contains('view-schedule')) render(); return r; };
    wrapped.__nxSchedWrapped = true; A.switchBrand = wrapped;
  }

  NX.schedule = { render, refresh: render, state: st, resolveOutput, openOutput };
})();
