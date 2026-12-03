'use strict';
/* NexGen Studio — Static Carousels, editor (carousel rebuild, Dec 1 2026).
   The Carousel panel for projects with kind:'carousel'. A carousel is NOT
   a video: no timeline, no moves, no end card, no music, no spotlight.
   The panel edits the CAROUSEL only (cards + export size); edits mutate
   S.proj.carousel and persist through the normal markDirty()/flush() path
   (nx-app.js saves `carousel` like `deck`). There is no tl to derive and
   no undo in v1: the video undo system snapshots tl, and a carousel has
   none — documented, not faked.

   THE FIX this file exists for: a deck card's photo could only be changed
   through a clip-name dropdown buried in a side panel, and tapping the
   carousel gave container controls, never card editing. Here the photo is
   a VISUAL grid of the brand's photos — thumbnails, tap to set. Never a
   name-only dropdown. And a carousel post exports ONE set of cards in the
   post size only (no 92-PNG waste).

   Open hook: switch the active brand to the project brand FIRST (the
   engine only resolves the ACTIVE brand's clips — skipping this rendered
   FOOTAGE REMOVED twice before). A.switchBrand re-opens the brand's last
   project, so the carousel id is pre-seeded into localStorage
   ('nx.last.<brand>') first and the switch only runs when the brand
   actually differs — the re-open then lands on this same project and the
   hook runs again with the brand already right. (switchBrand is NOT a
   global — nx-app.js is IIFE-wrapped — it is exported on NX.app.) */
(() => {
  const X = NX.editor; if (!X || !X.XT || !X.api || !NX.app) return;
  const A = NX.app, el = A.el, api = X.api, XT = X.XT, ED = X.ED, S = A.S;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const BGS = ['ink', 'accent', 'paper', 'white'];
  const EXPORT_SIZES = [['tiktok', 'TikTok · 9:16'], ['ig-portrait', 'Instagram · 4:5']];
  const EXPORT_DIMS = { tiktok: [1080, 1920], 'ig-portrait': [1080, 1350] };
  const LIM = { headline: 90, body: 280, kicker: 40, cardsMin: 1, cardsMax: 20 };
  const slug = s => String(s || '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 40) || 'card';
  const slide = s => String(s || '');
  const isCarouselProj = p => !!(p && p.kind === 'carousel');
  const curCarousel = () => (S.proj && S.proj.kind === 'carousel' ? S.proj.carousel : null);

  // ------------------------------------------------------------------ model (server mirror)
  function newCard() {
    return { id: 's' + A.uid8(), headline: 'YOUR HEADLINE', hi: '', body: '', kicker: '', bg: 'paper' };
  }
  function defaultCarousel() { return { exportSize: 'tiktok', cards: [newCard()] }; }
  function normCard(c) {   // DESIGN.md §1 limits: clamp, never silently corrupt
    c.headline = slide(c.headline).slice(0, LIM.headline);
    c.body = slide(c.body).slice(0, LIM.body);
    c.kicker = slide(c.kicker).slice(0, LIM.kicker);
    // hi counts only when it is a substring of the headline (server rule)
    c.hi = slide(c.hi).slice(0, LIM.headline);
    if (!c.hi || c.headline.indexOf(c.hi) < 0) c.hi = '';
    if (BGS.indexOf(c.bg) < 0) c.bg = 'paper';
    if (c.image !== undefined && (typeof c.image !== 'string' || !c.image)) delete c.image;
    if (c.fit !== undefined && c.fit !== 'blur' && c.fit !== 'fill') delete c.fit;
    delete c.spot; delete c.move; delete c.size; delete c.crad;
    return c;
  }
  function normCarousel(c) {
    c.exportSize = EXPORT_SIZES.some(x => x[0] === c.exportSize) ? c.exportSize : 'tiktok';
    if (!Array.isArray(c.cards) || !c.cards.length) c.cards = [newCard()];
    c.cards = c.cards.slice(0, LIM.cardsMax).map((s, i) => normCard(Object.assign({ id: 's' + A.uid8() }, s)));
    return c;
  }
  // Mirror of api/_lib/carousel.js cardToSlot: fit 'blur' unless the card
  // explicitly sets 'fill' AND the brand is not DPG.
  function cardToSlot(card, brand) {
    const slot = {
      kind: 'slide', id: card.id,
      headline: card.headline || '', hi: card.hi || '', body: card.body || '',
      kicker: card.kicker || '', bg: card.bg || 'ink',
    };
    if (card.image) {
      slot.image = card.image;
      slot.fit = (card.fit === 'fill' && brand !== 'dpg') ? 'fill' : 'blur';
    }
    return slot;
  }
  function ensureCarousel(p) {
    if (!p.carousel || !Array.isArray(p.carousel.cards)) p.carousel = defaultCarousel();
    else normCarousel(p.carousel);
    if (p.kind !== 'carousel') p.kind = 'carousel';
  }

  // ------------------------------------------------------------------ CSS: carousel mode hides the video studio
  const css = document.createElement('style'); css.textContent = `
#carouselStrip { display: none; }
body.carousel-mode #screen, body.carousel-mode .transport, body.carousel-mode #tlx, body.carousel-mode #exportBtn, body.carousel-mode #toEditBtn, body.carousel-mode #insp { display: none !important; }
body.carousel-mode #carouselStrip { display: flex; gap: 12px; overflow-x: auto; padding: 16px; align-items: flex-start; }
@media (max-width: 700px) { body.carousel-mode #carouselStrip { flex-direction: row; overflow-x: auto; overflow-y: hidden; align-items: flex-start; padding: 10px 12px; gap: 8px; } .cs-card canvas { width: 96px !important; height: 170px !important; } body.carousel-mode .screen { height: 26vh; height: 26dvh; } }
.cs-card { flex: 0 0 auto; cursor: pointer; border: 3px solid transparent; border-radius: 12px; padding: 4px; background: transparent; }
.cs-card.sel { border-color: var(--accent); }
.cs-card.missing { border-color: #e5484d; }
.cs-card canvas { display: block; border-radius: 8px; max-width: 100%; height: auto; }
.cs-card span { display: block; text-align: center; font-size: 12px; color: var(--dim); margin-top: 6px; }
.cs-warn { font-size: 12.5px; color: #e5484d; margin: 6px 0 0; }
.cs-meta { font-size: 12px; color: var(--dim); margin: 0 0 10px; }
.cs-status { font-size: 12.5px; color: var(--mute); margin: 8px 0 0; }
.cs-status.ok { color: var(--ok); }
.cs-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 6px; max-height: 320px; overflow-y: auto; }
.cs-tile { border: 2px solid var(--line); border-radius: 10px; padding: 0; overflow: hidden; cursor: pointer; background: var(--surface); text-align: left; }
.cs-tile.sel { border-color: var(--accent); }
.cs-tile img { display: block; width: 100%; aspect-ratio: 9 / 16; object-fit: cover; background: #000; }
.cs-tile span { display: block; font-size: 11px; color: var(--dim); padding: 4px 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cs-tile.none img { aspect-ratio: auto; height: 0; }
.cs-tile.none { display: flex; align-items: center; justify-content: center; min-height: 64px; font-size: 13px; color: var(--dim); }
.cs-tile { position: relative; }
/* Quick carousel sheet (Canva-fast create): pick photos in order, add a
   line each, export. One screen, no timeline, no template. */
.qc2-body { flex: 1; min-height: 0; overflow-y: auto; padding: 16px 22px 24px; }
.qc2-sec { font: 700 10px/1 var(--f-mono); letter-spacing: .16em; text-transform: uppercase; color: var(--dim); margin: 16px 0 8px; }
.qc2-sec:first-child { margin-top: 2px; }
.qc2-seg { display: flex; gap: 6px; }
.qc2-seg button[aria-pressed="true"] { background: var(--fg); color: var(--inv); border-color: var(--fg); }
.cs-tile .ord { position: absolute; right: 6px; top: 6px; width: 24px; height: 24px; border-radius: 99px; background: var(--accent); color: var(--accent-ink); display: grid; place-items: center; font-size: 13px; font-weight: 800; z-index: 1; }
.qc2-row { display: flex; gap: 10px; align-items: flex-start; margin-top: 10px; }
.qc2-row img { width: 54px; aspect-ratio: 9 / 16; object-fit: cover; border-radius: 6px; background: #000; flex: 0 0 auto; }
.qc2-row .qc2-fields { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.qc2-row input { width: 100%; border: 1px solid var(--line-2); border-radius: 8px; padding: 8px 10px; font: 500 14px/1.3 var(--f-ui); background: var(--surface); color: var(--fg); box-sizing: border-box; }
`; document.head.appendChild(css);

  // ------------------------------------------------------------------ card strip preview
  let sel = 0;   // selected card index, panel-local
  let stripTok = 0;
  const stage = document.querySelector('#stage');
  const strip = el('div', ''); strip.id = 'carouselStrip'; strip.setAttribute('aria-label', 'Carousel cards');
  if (stage) { const scr = stage.querySelector('.screen'); if (scr) stage.insertBefore(strip, scr); else stage.appendChild(strip); }
  function stripDims() {
    const c = curCarousel();
    return (c && c.exportSize === 'ig-portrait') ? [270, 338] : [270, 480];
  }
  // Strip previews render at the FULL export size and let the browser
  // scale them down: the engine's text layout (letter-spacing, fit sizes)
  // is tuned for the export rect, and a 270px render clips the kicker
  // and headline at the edges. The preview must show the true export.
  function stripRenderDims() {
    const c = curCarousel();
    return (c && c.exportSize === 'ig-portrait') ? [1080, 1350] : [1080, 1920];
  }
  let stripTimer = 0;
  function scheduleStrip() { clearTimeout(stripTimer); stripTimer = setTimeout(renderStrip, 250); }
  async function renderStrip() {
    if (!strip || !isCarouselProj(S.proj)) return;
    const car = curCarousel(); if (!car) return;
    const tok = ++stripTok;
    const [pw, ph] = stripDims();
    const [rw, rh] = stripRenderDims();
    const brandId = (S.proj && S.proj.brand) || (A.B() && A.B().id) || 'dpg';
    strip.textContent = '';
    // Progressive: each card appends as its photo decodes, so a slow
    // photo never blocks the other cards (or the whole strip).
    car.cards.forEach((card, i) => {
      const b = el('button', 'cs-card'); b.type = 'button';
      if (i === sel) b.classList.add('sel');
      const missing = card.image && !(window.NX && NX.meta ? NX.meta(card.image) : NX.CLIPS.get(card.image));
      if (missing) b.classList.add('missing');
      b.onclick = () => { sel = i; renderStrip(); scrollToCard(i); };
      b.setAttribute('aria-label', 'Card ' + (i + 1) + ': ' + (card.headline || ''));
      b.appendChild(el('span', '', 'Card ' + (i + 1) + (missing ? ' · photo missing' : '')));
      strip.appendChild(b);
      (async () => {
        const slot = cardToSlot(card, brandId);
        let cv = null;
        try {
          if (window.FREE && window.FREE.warmSlideCard) await window.FREE.warmSlideCard(slot, rw, rh);
          if (window.FREE && window.FREE.slideCard) cv = window.FREE.slideCard(slot, rw, rh);
        } catch (e) { console.warn('carousel strip', e); }
        if (tok !== stripTok || !cv) return;
        cv.style.width = pw + 'px'; cv.style.height = ph + 'px';
        b.insertBefore(cv, b.firstChild);
      })();
    });
  }
  function scrollToCard(i) {
    const g = document.querySelector('[data-car-card="' + i + '"]');
    if (g && g.scrollIntoView) g.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ------------------------------------------------------------------ edits
  function carEdit(mut, structural) {
    const car = curCarousel(); if (!car) return;
    mut(car); normCarousel(car);
    A.markDirty();
    if (structural) { renderStrip(); if (ED.on) api.renderPanel(); }
    else { scheduleStrip(); paintMeta(); }
  }
  function paintMeta() {   // refresh counts without rebuilding the DOM (keeps focus)
    const car = curCarousel(); if (!car) return;
    document.querySelectorAll('[data-car-meta]').forEach(n => { n.textContent = totalsLine(); });
  }
  function totalsLine() {
    const car = curCarousel(); if (!car) return '';
    const size = car.exportSize === 'ig-portrait' ? 'Instagram 4:5 · 1080×1350' : 'TikTok 9:16 · 1080×1920';
    return car.cards.length + ' card' + (car.cards.length === 1 ? '' : 's') + ' · ' + size + ' · one PNG per card';
  }
  // Photos for the grid: the ACTIVE brand's still clips (thumbnails via
  // /_blob/<asset>). If the active brand has none but the db holds clip
  // rows for the project brand, fall back to those rows and say so —
  // the brand switch may have failed silently.
  function gridPhotos() {
    const clips = NX.brandClips ? NX.brandClips() : [];
    const stills = clips.filter(r => r.still);
    if (stills.length) return { photos: stills, fallback: false };
    const brandId = S.proj && S.proj.brand;
    const rows = [...(NX.CLIPS ? NX.CLIPS.values() : [])].filter(r => r.brand === brandId && r.still);
    return { photos: rows, fallback: rows.length > 0 };
  }

  // ------------------------------------------------------------------ the panel
  function panel(box, h) {
    const car = curCarousel();
    if (!car) { h.sec('Carousel'); h.note('This project isn’t a carousel. Open a carousel project to edit its cards here.'); return; }
    sel = clamp(sel, 0, car.cards.length - 1);
    api.head(box, 'Carousel', totalsLine());
    const metaP = box.querySelector('.ei-head p'); if (metaP) metaP.dataset.carMeta = '1';
    box.appendChild(el('p', 'cs-meta', 'One set of cards, one post size. Tap a card above to edit it. Carousel edits save with the project but can’t be undone in v1.'));
    // Export size — the post size. One size only: this kills the 92-PNG waste.
    const g0 = api.grp(box, 'Post size');
    g0.appendChild(api.segRow('Export size', EXPORT_SIZES, car.exportSize, v => { carEdit(c => { c.exportSize = v; }, true); }));
    g0.appendChild(el('p', 'hint', 'TikTok 9:16 (1080×1920) first — the house way. Instagram 4:5 (1080×1350) when the post needs it. No square, no landscape unless the owner asks.'));
    // Export images — FIRST, not buried under every card: on a phone the
    // panel used to run ~22,000px tall (a full photo grid per card) and the
    // export button sat at the very bottom, past where anyone scrolls.
    const gx = api.grp(box, 'Export');
    gx.appendChild(el('p', 'note', 'One PNG per card, in the post size only — the card alone, full-frame. Saved one at a time: the save prompt is rate-limited, so each save waits for the last.'));
    const st = el('p', 'cs-status', ''); st.id = 'carStillStatus'; gx.appendChild(st);
    api.acts(gx, [['Export images (PNGs)', () => exportImages(st)]]);
    // Cards
    h.sec('Cards');
    const { photos, fallback } = gridPhotos();
    if (fallback) box.appendChild(el('p', 'cs-warn', 'Showing this brand’s photos from the library — the brand switch didn’t take. If photos look wrong, reopen the project.'));
    if (!photos.length) box.appendChild(el('p', 'cs-warn', 'This brand has no photos yet — add photos to the brand library first, then pick them here.'));
    car.cards.forEach((c, i) => {
      const g = api.grp(box, 'Card ' + (i + 1) + (c.headline ? ' · ' + c.headline.slice(0, 28) : ''));
      g.dataset.carCard = String(i);
      g.appendChild(api.textRow('Headline', c.headline || '', v => carEdit(cc => { cc.cards[i].headline = v; }), { up: true, max: LIM.headline, lint: true, hint: 'Max ' + LIM.headline + ' characters. The words the card shouts.' }));
      const hiHint = (c.hi && c.headline.indexOf(c.hi) < 0) ? 'Highlight must appear in the headline, or it is left out of the card.' : 'The words of the headline drawn in the brand colour. Leave empty for one colour.';
      g.appendChild(api.textRow('Highlight part', c.hi || '', v => carEdit(cc => { cc.cards[i].hi = v; }), { up: true, max: LIM.headline, hint: hiHint }));
      g.appendChild(api.textRow('Body', c.body || '', v => carEdit(cc => { cc.cards[i].body = v; }), { area: true, rows: 2, max: LIM.body, hint: 'Max ' + LIM.body + ' characters. One or two short sentences.' }));
      g.appendChild(api.textRow('Kicker', c.kicker || '', v => carEdit(cc => { cc.cards[i].kicker = v; }), { up: true, max: LIM.kicker, hint: 'Max ' + LIM.kicker + ' characters. Small caps at the top, e.g. the brand name.' }));
      g.appendChild(api.segRow('Background', BGS.map(b => [b, b[0].toUpperCase() + b.slice(1)]), c.bg || 'paper', v => carEdit(cc => { cc.cards[i].bg = v; }, true)));
      // PHOTO — a visual grid, never a name dropdown. Tap a photo to set it.
      const phLab = el('span', 'lab', 'Photo — tap a photo to use it'); g.appendChild(phLab);
      const grid = el('div', 'cs-grid');
      const none = el('button', 'cs-tile none'); none.type = 'button'; none.textContent = 'No photo';
      none.classList.toggle('sel', !c.image);
      none.onclick = () => { carEdit(cc => { delete cc.cards[i].image; }, true); };
      grid.appendChild(none);
      for (const r of photos) {
        const t = el('button', 'cs-tile'); t.type = 'button';
        if (c.image === r.id) t.classList.add('sel');
        const im = el('img'); im.alt = r.name || r.id; im.loading = 'lazy'; im.src = '/_blob/' + r.asset;
        t.appendChild(im); t.appendChild(el('span', '', r.name || r.id));
        t.onclick = () => { sel = i; carEdit(cc => { cc.cards[i].image = r.id; }, true); };
        grid.appendChild(t);
      }
      g.appendChild(grid);
      if (c.image && !photos.some(r => r.id === c.image) && !(NX.CLIPS && NX.CLIPS.get(c.image))) {
        g.appendChild(el('p', 'cs-warn', 'This card’s photo is missing from the library — the card renders FOOTAGE REMOVED. Pick another photo above.'));
      } else if (c.image) {
        g.appendChild(el('p', 'hint', 'The whole photo shows, with a blur behind it — never cropped.'));
      }
      api.acts(g, [
        ['Select in strip', () => { sel = i; renderStrip(); }],
        ['Move up', () => { if (i <= 0) return; carEdit(cc => { const z = cc.cards.splice(i, 1)[0]; cc.cards.splice(i - 1, 0, z); }, true); sel = i - 1; }],
        ['Move down', () => { if (i >= car.cards.length - 1) return; carEdit(cc => { const z = cc.cards.splice(i, 1)[0]; cc.cards.splice(i + 1, 0, z); }, true); sel = i + 1; }],
        ['Remove card', () => { if (car.cards.length <= LIM.cardsMin) { A.toast('A carousel needs at least one card.'); return; } carEdit(cc => { cc.cards.splice(i, 1); }, true); sel = Math.max(0, i - 1); }, 'danger'],
      ]);
      const btns = g.querySelectorAll('.ei-acts button');
      if (btns[1]) btns[1].disabled = i <= 0;
      if (btns[2]) btns[2].disabled = i >= car.cards.length - 1;
      if (btns[3]) btns[3].disabled = car.cards.length <= LIM.cardsMin;
    });
    const add = el('button', 'btn sm primary', '+ Add a card'); add.type = 'button';
    add.disabled = car.cards.length >= LIM.cardsMax;
    add.onclick = () => { if (car.cards.length >= LIM.cardsMax) { A.toast('20 cards is the most a carousel holds.'); return; } carEdit(c => { c.cards.push(newCard()); }, true); sel = car.cards.length - 1; };
    box.appendChild(add);
    if (car.cards.length >= LIM.cardsMax) box.appendChild(el('p', 'hint', '20 cards is the most a carousel holds.'));
  }
  XT.panels.carousel = panel;

  // ------------------------------------------------------------------ export images
  // Each card renders ONCE at the post size through the engine's slide
  // drawing (window.FREE.slideCard) — warmSlideCard first so the
  // full-frame ('f') photo is loaded (same Fix-1 as deck stills) — and
  // saves via CAP.downloads.save sequentially. ONE size only.
  let exportRunning = false;
  async function exportImages(statusEl) {
    const car = curCarousel(); if (!car) return;
    if (exportRunning) { A.toast('Images are already exporting.'); return; }
    if (!A.CAP.downloads) { A.toast('Saving files isn’t available in this view. Open the studio on claude.ai in Chrome or Edge.', 7000); return; }
    if (!window.FREE || !window.FREE.slideCard) { A.toast('Card render isn’t loaded yet.'); return; }
    exportRunning = true;
    const setSt = (t, ok) => { if (statusEl) { statusEl.textContent = t; statusEl.classList.toggle('ok', !!ok); } };
    const brand = slug((A.B() && (A.B().short || A.B().name)) || 'brand');
    const carName = slug((S.proj && S.proj.name) || 'carousel');
    const size = car.exportSize === 'ig-portrait' ? 'ig-portrait' : 'tiktok';
    const dim = EXPORT_DIMS[size];
    const brandId = (S.proj && S.proj.brand) || (A.B() && A.B().id) || 'dpg';
    const n = car.cards.length;
    let done = 0;
    try {
      for (let i = 0; i < n; i++) {
        const slot = cardToSlot(car.cards[i], brandId);
        if (window.FREE.warmSlideCard) await window.FREE.warmSlideCard(slot, dim[0], dim[1]);
        const cv = window.FREE.slideCard(slot, dim[0], dim[1]);
        if (!cv) throw new Error('no frame');
        const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
        if (!blob) throw new Error('no png');
        const fn = brand + '_' + carName + '_' + String(i + 1).padStart(2, '0') + '_' + slug(car.cards[i].headline) + '_' + size + '.png';
        await A.CAP.downloads.save({ filename: fn, data: blob });   // await each save: the prompt is rate-limited
        done++;
        setSt('Saved ' + done + ' of ' + n + ' images…');
      }
      setSt('Saved ' + done + ' image' + (done === 1 ? '' : 's') + '.', true);
      A.toast('Saved ' + done + ' image' + (done === 1 ? '' : 's') + '.');
    } catch (e) {
      if (e && e.code === 'declined') { setSt('Stopped after ' + done + ' of ' + n + ' images.'); return; }
      if (e && e.code === 'rate_limited') { A.toast('A save prompt is already open — try again in a moment.', 6000); setSt('Stopped after ' + done + ' of ' + n + ' images.'); return; }
      console.warn('carousel export', e);
      A.toast('Couldn’t save the images (' + ((e && (e.code || e.message)) || 'error') + ').', 6000);
      setSt('Stopped after ' + done + ' of ' + n + ' images.');
    } finally { exportRunning = false; }
  }

  // ------------------------------------------------------------------ Quick carousel (Canva-fast create)
  // One screen: pick photos in order, add a line each, create. No timeline,
  // no template, no digging through panels. The created project opens in the
  // full carousel editor for fine tuning, and Export images (PNGs) sits at
  // the top of its panel.
  let qc2Modal = null, qc2Sel = [], qc2Size = 'tiktok', qc2Text = {};
  function buildQuickSheet() {
    if (qc2Modal) return qc2Modal;
    qc2Modal = el('div', 'modal'); qc2Modal.id = 'qc2Modal'; qc2Modal.hidden = true;
    qc2Modal.setAttribute('role', 'dialog'); qc2Modal.setAttribute('aria-modal', 'true'); qc2Modal.setAttribute('aria-labelledby', 'qc2Title');
    qc2Modal.innerHTML = '<div class="sheet"><header><div><h2 id="qc2Title">New carousel</h2><p>Pick photos, add a line each, export. Nothing to learn.</p></div><button class="btn ghost sm" id="qc2Close" type="button">Close</button></header>'
      + '<div class="qc2-body">'
      + '<div class="qc2-sec">Post size</div>'
      + '<div class="qc2-seg" id="qc2Size"><button class="btn sm" type="button" data-size="tiktok" aria-pressed="true">TikTok · 9:16</button><button class="btn sm" type="button" data-size="ig-portrait" aria-pressed="false">Instagram · 4:5</button></div>'
      + '<div class="qc2-sec">Photos — tap in the order they should appear</div>'
      + '<div class="cs-grid" id="qc2Grid"></div><p class="rp-note" id="qc2Note" hidden></p>'
      + '<div class="qc2-sec">Words — one headline per card</div><div id="qc2Rows"></div>'
      + '</div>'
      + '<footer><span class="grow" id="qc2Count"></span><button class="btn" id="qc2Blank" type="button">Blank carousel</button><button class="btn primary" id="qc2Create" type="button" disabled>Create carousel</button></footer></div>';
    document.body.appendChild(qc2Modal);
    const close = () => { qc2Modal.hidden = true; };
    qc2Modal.querySelector('#qc2Close').onclick = close;
    qc2Modal.addEventListener('click', e => { if (e.target === qc2Modal) close(); });
    qc2Modal.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
    qc2Modal.querySelectorAll('#qc2Size button').forEach(b => {
      b.onclick = () => {
        qc2Size = b.dataset.size;
        qc2Modal.querySelectorAll('#qc2Size button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      };
    });
    qc2Modal.querySelector('#qc2Blank').onclick = () => { close(); newCarousel(); };
    qc2Modal.querySelector('#qc2Create').onclick = () => createQuickCarousel();
    return qc2Modal;
  }
  function paintQuick() {
    const { photos, fallback } = gridPhotos();
    const grid = qc2Modal.querySelector('#qc2Grid'); grid.textContent = '';
    const note = qc2Modal.querySelector('#qc2Note');
    note.hidden = photos.length > 0;
    note.textContent = photos.length ? '' : 'This brand has no photos yet — add photos to the brand library first, then pick them here.';
    if (fallback) note.hidden = false;
    if (fallback) note.textContent = 'Showing this brand’s photos from the library — the brand switch didn’t take. If photos look wrong, reopen the project.';
    for (const r of photos) {
      const t = el('button', 'cs-tile'); t.type = 'button';
      const ord = qc2Sel.indexOf(r.id);
      if (ord >= 0) { t.classList.add('sel'); t.appendChild(el('span', 'ord', String(ord + 1))); }
      const im = el('img'); im.alt = r.name || r.id; im.loading = 'lazy'; im.src = '/_blob/' + r.asset;
      t.appendChild(im); t.appendChild(el('span', '', r.name || r.id));
      t.onclick = () => {
        const i = qc2Sel.indexOf(r.id);
        if (i >= 0) { qc2Sel.splice(i, 1); delete qc2Text[r.id]; }
        else {
          if (qc2Sel.length >= LIM.cardsMax) { A.toast('20 cards is the most a carousel holds.'); return; }
          qc2Sel.push(r.id);
        }
        paintQuick();
      };
      grid.appendChild(t);
    }
    const rows = qc2Modal.querySelector('#qc2Rows'); rows.textContent = '';
    qc2Sel.forEach((id, i) => {
      const r = photos.find(x => x.id === id) || (NX.CLIPS && NX.CLIPS.get(id));
      const row = el('div', 'qc2-row');
      const im = el('img'); im.alt = ''; im.loading = 'lazy'; if (r) im.src = '/_blob/' + r.asset; row.appendChild(im);
      const f = el('div', 'qc2-fields');
      const t = qc2Text[id] || (qc2Text[id] = { headline: '', body: '' });
      const h = el('input'); h.type = 'text'; h.placeholder = 'Card ' + (i + 1) + ' headline'; h.maxLength = LIM.headline; h.value = t.headline;
      h.oninput = () => { t.headline = h.value; };
      const b = el('input'); b.type = 'text'; b.placeholder = 'Body (optional)'; b.maxLength = LIM.body; b.value = t.body;
      b.oninput = () => { t.body = b.value; };
      f.appendChild(h); f.appendChild(b); row.appendChild(f);
      rows.appendChild(row);
    });
    if (!qc2Sel.length) rows.appendChild(el('p', 'rp-note', 'No photos picked yet — tap photos above to add cards.'));
    const create = qc2Modal.querySelector('#qc2Create');
    create.disabled = qc2Sel.length === 0;
    qc2Modal.querySelector('#qc2Count').textContent = qc2Sel.length ? qc2Sel.length + ' card' + (qc2Sel.length === 1 ? '' : 's') + ' · ' + (qc2Size === 'ig-portrait' ? 'Instagram 4:5' : 'TikTok 9:16') : '';
  }
  function openQuickCarousel() {
    buildQuickSheet();
    qc2Sel = []; qc2Text = {}; qc2Size = 'tiktok';
    qc2Modal.querySelectorAll('#qc2Size button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.size === 'tiktok')));
    paintQuick();
    qc2Modal.hidden = false;
    const c = qc2Modal.querySelector('#qc2Close'); if (c) c.focus();
  }
  function closeQuickCarousel() { if (qc2Modal) qc2Modal.hidden = true; }
  function newCarouselProject(car) {
    return { id: 'p' + A.uid8(), brand: S.brand.id, name: 'Carousel · ' + new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), tpl: 'free', kind: 'carousel', text: {}, shot: {}, style: {}, createdAt: new Date().toISOString(), updatedAt: null, saved: false, carousel: car };
  }
  function createQuickCarousel() {
    if (!qc2Sel.length) return;
    const car = defaultCarousel();
    car.exportSize = qc2Size;
    car.cards = qc2Sel.map(id => {
      const c = newCard();
      const t = qc2Text[id] || {};
      c.image = id;
      c.headline = (t.headline || '').trim() || 'YOUR HEADLINE';
      c.body = (t.body || '').trim();
      c.kicker = (A.B() && (A.B().short || A.B().name)) || '';
      c.bg = 'paper';
      return c;
    });
    normCarousel(car);
    closeQuickCarousel();
    A.openProject(newCarouselProject(car));
    A.markDirty();
    A.toast('Carousel created — ' + car.cards.length + ' cards. Export images (PNGs) is at the top of the Carousel panel.');
  }
  function newCarousel() {
    A.openProject(newCarouselProject(defaultCarousel()));
    A.markDirty();
  }

  // ------------------------------------------------------------------ open hook
  A.onOpen.push(p => {
    const i = XT.tabs.findIndex(t => t[0] === 'carousel');
    if (p && p.kind === 'carousel') {
      ensureCarousel(p);
      // Brand FIRST: the engine only resolves the active brand's clips.
      // switchBrand re-opens the brand's last project, so pre-seed this
      // project as the last one — the re-open lands here again and this
      // hook runs a second time with the brand already right.
      const want = p.brand || (A.B() && A.B().id);
      if (want && S.brand && S.brand.id !== want && typeof A.switchBrand === 'function') {
        try { localStorage.setItem('nx.last.' + want, p.id); } catch (e) { /* storage off */ }
        A.switchBrand(want);
      }
      document.body.classList.add('carousel-mode');
      if (i < 0) XT.tabs.push(['carousel', 'Carousel', 'split']);
      ED.panel = 'carousel';
      if (ED.on) api.renderPanel();
      renderStrip();
    } else {
      document.body.classList.remove('carousel-mode');
      if (i >= 0) XT.tabs.splice(i, 1);
      if (ED.panel === 'carousel') { ED.panel = 'media'; if (ED.on) api.renderPanel(); }
    }
  });

  NX.carousel = { normCarousel, newCard, curCarousel, cardToSlot, ensureCarousel, renderStrip, exportImages, EXPORT_SIZES, EXPORT_DIMS, LIM, BGS, openQuickCarousel, newCarousel };

  // Entry points: top bar + Projects header (buttons live in index.html).
  const cb = document.querySelector('#carouselBtn'); if (cb) cb.onclick = () => openQuickCarousel();
  const pb = document.querySelector('#projCarousel'); if (pb) pb.onclick = () => openQuickCarousel();
})();
