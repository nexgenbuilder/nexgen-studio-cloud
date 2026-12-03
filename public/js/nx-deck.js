'use strict';
/* NexGen Studio — Carousel Decks, editor (Chunk 4).
   The Deck panel for projects with kind:'deck'. The panel edits the DECK only;
   every edit re-derives the timeline via deckToTL (DESIGN.md §5) and applies it
   through the editor's undoable api.change() path. The panel NEVER hand-edits tl.
   If the two derivations ever disagree, the next API PATCH re-derives from deck
   and wins — the server is the authority; this module is the live-edit mirror.
   No changes to nx-editor.js: the panel hooks in via XT.tabs / XT.panels and
   the deck tab is registered on A.onOpen, like nx-split.js does for its tab.
   Two known gaps (NOT fixed here — they belong to Chunks 1 and 2):
   - Chunk 1 (engine slide zone) is not in tpl_free.js yet, so a slide zone
     renders as its "ADD FOOTAGE" placeholder until then; the deck model,
     derivation and stills loop below are complete and correct regardless.
   - flush()/saveProjectDoc in nx-app.js persist tl but not deck yet, so a
     deck survives in-session and in tl, but a db reload would lose the deck
     field itself until the one-line client save + Chunk 2 API land. */
(() => {
  const X = NX.editor; if (!X || !X.XT || !X.api || !NX.app) return;
  const A = NX.app, el = A.el, api = X.api, XT = X.XT, ED = X.ED, S = A.S;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const MOVES = ['slide', 'fade', 'coverflow', 'ring', 'stack', 'marquee'];
  const SIZES = ['small', 'tall', 'wide'];
  const BGS = ['ink', 'accent', 'paper', 'white'];
  const CROSS = { slide: 0.4, fade: 0.5, coverflow: 0.5, ring: 0.5, stack: 0.5, marquee: 0 };
  const LIM = { headline: 90, body: 280, kicker: 40, spotMin: 0.5, spotMax: 30, slidesMin: 1, slidesMax: 20 };
  // Stills sizes (stills fix, ads/scheduling DESIGN.md §4): the channel-native
  // sizes a deck's stills export in. The deck carries stillSize ('all' =
  // all four); the editor stills button loops slide × size. 'landscape'
  // (16:9, 1920x1080) added Dec 1: static carousels ship in 9:16 AND 16:9.
  const STILL_SIZES = [['tiktok', 'TikTok · 9:16'], ['ig-square', 'Instagram · 1:1'], ['ig-portrait', 'Instagram · 4:5'], ['landscape', 'Landscape · 16:9'], ['all', 'All sizes']];
  const STILL_DIMS = { tiktok: [1080, 1920], 'ig-square': [1080, 1080], 'ig-portrait': [1080, 1350], landscape: [1920, 1080] };
  const STILL_ALL = ['tiktok', 'ig-square', 'ig-portrait', 'landscape'];
  function stillSizesFor(deck) {
    const s = (deck && deck.stillSize) || 'all';
    return s === 'all' ? STILL_ALL.slice() : [s];
  }
  const slug = s => String(s || '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 40) || 'slide';
  const slide = s => String(s || '');
  const isDeckProj = p => !!(p && p.kind === 'deck' && p.deck && Array.isArray(p.deck.slides));
  const curDeck = () => (S.proj && S.proj.kind === 'deck' ? S.proj.deck : null);
  const TL = () => api.TL();

  // ------------------------------------------------------------------ deck model
  function newSlide(i) {
    return { id: 's' + A.uid8(), headline: 'YOUR HEADLINE', hi: '', body: '', kicker: '', image: '', bg: 'ink', spot: 3 };
  }
  function defaultDeck() { return { move: 'slide', size: 'small', crad: 48, stillSize: 'all', slides: [newSlide(0)] }; }
  function normSlide(s) {   // DESIGN.md §4 limits: clamp, never silently corrupt
    s.headline = slide(s.headline).slice(0, LIM.headline);
    s.body = slide(s.body).slice(0, LIM.body);
    s.kicker = slide(s.kicker).slice(0, LIM.kicker);
    s.hi = slide(s.hi).slice(0, LIM.headline);
    s.spot = clamp(Math.round((+s.spot || 3) * 2) / 2, LIM.spotMin, LIM.spotMax);
    if (BGS.indexOf(s.bg) < 0) s.bg = 'ink';
    if (s.image !== undefined && typeof s.image !== 'string') s.image = '';
    return s;
  }
  function normDeck(d) {
    d.move = MOVES.indexOf(d.move) >= 0 ? d.move : 'slide';
    d.size = SIZES.indexOf(d.size) >= 0 ? d.size : 'small';
    d.crad = clamp(Math.round(+d.crad || 0), 0, 120);
    // stillSize: the deck carries its stills target size; 'all' (all four
    // channel sizes) is the default for decks that predate the field.
    d.stillSize = STILL_SIZES.some(x => x[0] === d.stillSize) ? d.stillSize : 'all';
    if (!Array.isArray(d.slides) || !d.slides.length) d.slides = [newSlide(0)];
    d.slides = d.slides.slice(0, LIM.slidesMax).map((s, i) => normSlide(Object.assign({ id: 's' + A.uid8() }, s)));
    return d;
  }
  // DESIGN.md §5, mirrored exactly: one carousel container + kinetic end card
  // + logobug layer. keep: the current tl's music/sfx survive a re-derive
  // (defaults below when there is no tl yet); everything else is derived.
  function deckToTL(deck, keep) {
    const d = normDeck(A.clone(deck));
    const total = d.slides.reduce((a, s) => a + (+s.spot || 3), 0);
    const brandId = (S.proj && S.proj.brand) || (A.B() && A.B().id) || 'dpg';
    const zones = d.slides.map(s => {
      const z = { id: s.id, kind: 'slide', headline: s.headline, body: s.body || '', kicker: s.kicker || '', bg: s.bg || 'ink', spot: +s.spot || 3 };
      // hi counts only when it is a substring of the headline (DESIGN.md §4)
      if (s.hi && s.headline.toUpperCase().indexOf(s.hi.toUpperCase()) >= 0) z.hi = s.hi;
      if (s.image) {
        z.image = s.image;
        z.scrim = true;   // §7: scrim on whenever an image is set
        // §7 DPG rule: DPG footage shows whole (blur behind, never cropped);
        // other brands fill the card.
        z.fit = brandId === 'dpg' ? 'blur' : 'fill';
      }
      return z;
    });
    return {
      v: 1,
      main: [
        { id: 'ideck', type: 'container', layout: 'carousel', ctype: d.move, csize: d.size, crad: d.crad, d: Math.max(0.5, total), zones, tr: null },
        { id: 'ideck-end', type: 'end', style: 'kinetic', d: 4 },
      ],
      layers: [{ id: 'ideck-bug', kind: 'sticker', type: 'logobug', t0: 0, d: Math.max(0.5, total) }],
      sfx: (keep && Array.isArray(keep.sfx)) ? keep.sfx : [],
      music: (keep && keep.music) ? keep.music : { bed: 'lounge', vol: 0.7 },
      autoSfx: true,
    };
  }
  // Inverse of deckToTL, for the undo path: a tl edited outside the panel
  // (undo/redo restores an older tl) is adopted back into the deck, so deck
  // and tl can never drift apart. Returns null when the tl is not a deck tl.
  function tlToDeck(t) {
    if (!t || !Array.isArray(t.main)) return null;
    const it = t.main.find(x => x && x.type === 'container' && x.layout === 'carousel');
    if (!it || !Array.isArray(it.zones) || !it.zones.length) return null;
    if (!it.zones.every(z => z && z.kind === 'slide')) return null;
    return normDeck({
      move: it.ctype, size: it.csize, crad: it.crad,
      slides: it.zones.map(z => ({ id: z.id || ('s' + A.uid8()), headline: z.headline || '', hi: z.hi || '', body: z.body || '', kicker: z.kicker || '', image: z.image || '', bg: z.bg || 'ink', spot: z.spot || 3 })),
    });
  }
  function carouselItem() { const t = TL(); return t ? (t.main || []).find(x => x && x.type === 'container' && x.layout === 'carousel') : null; }
  function spotsOf(it) {   // engine's carouselSpots (window.FREE) with a local fallback
    if (window.FREE && window.FREE.carouselSpots) return window.FREE.carouselSpots(it);
    const zones = Array.isArray(it.zones) ? it.zones : [];
    const spots = zones.map(z => clamp(+(z && z.spot) || 2, 0.5, 30));
    const starts = []; let acc = 0; for (const s of spots) { starts.push(acc); acc += s; }
    return { spots, starts, total: Math.max(0.5, acc) };
  }
  function replaceTl(t, nt) { for (const k of Object.keys(t)) delete t[k]; Object.assign(t, nt); }

  // Every edit goes through deck -> deckToTL -> the undoable change() path.
  // change() snapshots tl only, so undo/redo restores an older tl; the
  // onRebuild sync below adopts that tl back into the deck.
  function deckEdit(mut, key) {
    const deck = curDeck(); if (!deck) return;
    mut(deck); normDeck(deck);
    const t = TL(); if (!t) return;
    api.change(tl => replaceTl(tl, deckToTL(deck, tl)), key ? { key } : undefined);
    paintMeta();
  }
  // After any rebuild (including undo/redo), a deck tl that no longer matches
  // its deck is adopted back into the deck — deck follows tl, never the reverse.
  A.onRebuild.push(() => {
    try {
      const deck = curDeck(); if (!deck) return;
      const t = TL(); if (!t) return;
      if (JSON.stringify(t) === JSON.stringify(deckToTL(deck, t))) return;
      const back = tlToDeck(t); if (!back) return;
      if (JSON.stringify(back) === JSON.stringify(deck)) return;
      S.proj.deck = back;
      // Re-render the panel so it shows the restored deck — unless the user
      // is typing in it right now (a rebuild must never steal focus).
      const ae = document.activeElement;
      const inPanel = ae && ae.closest && ae.closest('.ep-body') && /INPUT|TEXTAREA|SELECT/.test(ae.tagName || '');
      if (!inPanel) { paintMeta(); api.renderPanel(); }
    } catch (e) { console.warn('deck sync', e); }
  });

  // ------------------------------------------------------------------ the panel
  let sel = 0;   // selected slide index, panel-local
  const css = document.createElement('style'); css.textContent = `
.dk-meta { font-size: 12px; color: var(--dim); margin: 0 0 10px; }
.dk-status { font-size: 12.5px; color: var(--mute); margin: 8px 0 0; }
.dk-status.ok { color: var(--ok); }
`; document.head.appendChild(css);
  function totalsLine() {
    const deck = curDeck(); if (!deck) return '';
    const total = deck.slides.reduce((a, s) => a + (+s.spot || 3), 0);
    return deck.slides.length + ' slide' + (deck.slides.length === 1 ? '' : 's') + ' · ' + total.toFixed(1) + ' s of cards + 4 s ending';
  }
  function paintMeta() {   // refresh counts without rebuilding the DOM (keeps focus)
    const deck = curDeck(); if (!deck) return;
    document.querySelectorAll('[data-dk-meta]').forEach(n => { n.textContent = totalsLine(); });
    document.querySelectorAll('[data-dk-slide]').forEach(n => {
      const i = +n.dataset.dkSlide, s = deck.slides[i];
      if (s) n.textContent = 'Slide ' + (i + 1) + ' · ' + (+s.spot || 3).toFixed(1) + ' s';
    });
  }
  function slideSeek(i) {
    const it = carouselItem(); if (!it) return;
    const deck = curDeck(), cross = CROSS[(deck && deck.move) || 'slide'] || 0;
    const { starts } = spotsOf(it);
    A.pause(); A.setT(clamp((starts[i] || 0) + cross + 0.05, 0, Math.max(0, S.dur - 0.05)));
  }
  function panel(box, h) {
    const deck = curDeck();
    if (!deck) { h.sec('Deck'); h.note('This project isn’t a deck. Open a deck project to edit its slides here.'); return; }
    sel = clamp(sel, 0, deck.slides.length - 1);
    api.head(box, 'Deck', totalsLine());
    const metaP = box.querySelector('.ei-head p'); if (metaP) metaP.dataset.dkMeta = '1';
    box.appendChild(el('p', 'dk-meta', 'Slides are the deck. Every edit rebuilds the video timeline from the deck — the timeline itself is never edited by hand.'));
    // Deck settings — the carousel inspector values, same undoable change() path
    const g0 = api.grp(box, 'Carousel');
    g0.appendChild(api.segRow('Move', MOVES.map(m => [m, m[0].toUpperCase() + m.slice(1)]), deck.move, v => { deckEdit(d => { d.move = v; }, 'dkmove'); api.renderPanel(); }));
    g0.appendChild(api.segRow('Size', [['small', 'Small'], ['tall', 'Tall'], ['wide', 'Wide']], deck.size, v => { deckEdit(d => { d.size = v; }, 'dksize'); api.renderPanel(); }));
    g0.appendChild(api.rangeRow('Corners', 0, 120, 1, deck.crad === undefined ? 48 : +deck.crad, v => deckEdit(d => { d.crad = Math.round(v); }, 'dkcrad'), v => Math.round(v) + ' px'));
    g0.appendChild(api.segRow('Stills size', STILL_SIZES, deck.stillSize || 'all', v => { deckEdit(d => { d.stillSize = v; }, 'dkss'); api.renderPanel(); }));
    g0.appendChild(el('p', 'hint', 'Small is a 760×760 card, Tall a 900×1500 portrait, Wide a full-width 1080×640 band. Marquee scrolls with no spotlight. Stills size picks which channel sizes the Export stills button saves: TikTok 9:16 (1080×1920), Instagram square 1:1 (1080×1080), Instagram portrait 4:5 (1080×1350).'));
    // Export stills — FIRST, not buried under every slide: same fix as the
    // carousel panel, where the export button sat past where anyone scrolls.
    const gx = api.grp(box, 'Export');
    gx.appendChild(el('p', 'note', 'One PNG per slide in each stills size — the card alone, full-frame, no carousel neighbours and no black bars. Saved one at a time: the save prompt is rate-limited, so each save waits for the last. Video export for a deck is the usual Export MP4.'));
    const st = el('p', 'dk-status', ''); st.id = 'dkStillStatus'; gx.appendChild(st);
    api.acts(gx, [['Export stills (PNGs)', () => exportStills(st)]]);
    // Slides
    h.sec('Slides');
    const clips = NX.brandClips ? NX.brandClips() : [];
    deck.slides.forEach((s, i) => {
      const g = api.grp(box, 'Slide ' + (i + 1) + ' · ' + (+s.spot || 3).toFixed(1) + ' s');
      const hd = g.querySelector('h3'); if (hd) { hd.dataset.dkSlide = String(i); }
      g.appendChild(api.textRow('Headline', s.headline || '', v => deckEdit(d => { d.slides[i].headline = v; }, 'dkh' + s.id), { up: true, max: LIM.headline, lint: true, hint: 'Max ' + LIM.headline + ' characters. The words the card shouts.' }));
      const hiHint = (s.hi && s.headline.toUpperCase().indexOf(s.hi.toUpperCase()) < 0) ? 'Highlight must appear in the headline, or it is left out of the card.' : 'The words of the headline drawn in the brand colour. Leave empty for one colour.';
      g.appendChild(api.textRow('Highlight part', s.hi || '', v => deckEdit(d => { d.slides[i].hi = v; }, 'dki' + s.id), { up: true, max: LIM.headline, hint: hiHint }));
      g.appendChild(api.textRow('Body', s.body || '', v => deckEdit(d => { d.slides[i].body = v; }, 'dkb' + s.id), { area: true, rows: 2, max: LIM.body, hint: 'Max ' + LIM.body + ' characters. One or two short sentences.' }));
      g.appendChild(api.textRow('Kicker', s.kicker || '', v => deckEdit(d => { d.slides[i].kicker = v; }, 'dkk' + s.id), { up: true, max: LIM.kicker, hint: 'Max ' + LIM.kicker + ' characters. Small caps at the top, e.g. the brand name.' }));
      g.appendChild(api.rangeRow('Spotlight', LIM.spotMin, LIM.spotMax, 0.5, +s.spot || 3, v => deckEdit(d => { d.slides[i].spot = v; }, 'dksp' + s.id), v => v.toFixed(1) + ' s'));
      g.appendChild(api.segRow('Background', BGS.map(b => [b, b[0].toUpperCase() + b.slice(1)]), s.bg || 'ink', v => deckEdit(d => { d.slides[i].bg = v; }, 'dkg' + s.id)));
      const imgOpts = [['', 'No image — colour background']].concat(clips.map(r => [r.id, r.name || r.id]));
      if (s.image && !clips.some(r => r.id === s.image)) imgOpts.push([s.image, 'Removed footage']);
      g.appendChild(api.selRow('Background image', imgOpts, s.image || '', v => { deckEdit(d => { d.slides[i].image = v; }, 'dkimg' + s.id); api.renderPanel(); }));
      if (s.image) g.appendChild(el('p', 'hint', 'DPG decks show the whole photo with a blur behind it, never cropped.'));
      api.acts(g, [
        ['View slide', () => { sel = i; slideSeek(i); }],
        ['Move up', () => { if (i <= 0) return; deckEdit(d => { const z = d.slides.splice(i, 1)[0]; d.slides.splice(i - 1, 0, z); }); sel = i - 1; api.renderPanel(); }],
        ['Move down', () => { if (i >= deck.slides.length - 1) return; deckEdit(d => { const z = d.slides.splice(i, 1)[0]; d.slides.splice(i + 1, 0, z); }); sel = i + 1; api.renderPanel(); }],
        ['Remove slide', () => { if (deck.slides.length <= LIM.slidesMin) { A.toast('A deck needs at least one slide.'); return; } deckEdit(d => { d.slides.splice(i, 1); }); sel = Math.max(0, i - 1); api.renderPanel(); }, 'danger'],
      ]);
      // disable the buttons that cannot run (acts() has no disabled state)
      const btns = g.querySelectorAll('.ei-acts button');
      if (btns[1]) btns[1].disabled = i <= 0;
      if (btns[2]) btns[2].disabled = i >= deck.slides.length - 1;
      if (btns[3]) btns[3].disabled = deck.slides.length <= LIM.slidesMin;
    });
    const add = el('button', 'btn sm primary', '+ Add a slide'); add.type = 'button';
    add.disabled = deck.slides.length >= LIM.slidesMax;
    add.onclick = () => { if (deck.slides.length >= LIM.slidesMax) { A.toast('20 slides is the most a deck holds.'); return; } deckEdit(d => { d.slides.push(newSlide(deck.slides.length)); }); sel = deck.slides.length; api.renderPanel(); };
    box.appendChild(add);
    if (deck.slides.length >= LIM.slidesMax) box.appendChild(el('p', 'hint', '20 slides is the most a deck holds.'));
  }
  XT.panels.deck = panel;

  // ------------------------------------------------------------------ export stills
  // Card-only stills (stills fix, ads/scheduling DESIGN.md §4): each still
  // renders ONE slide's own design full-frame at the target size, through the
  // engine's slide drawing (window.FREE.slideCard) — photo background (DPG
  // defaults fit 'blur', no crop), scrim, kicker, headline with accent
  // highlight, body, brand. No carousel window, no neighbours, no black
  // bars. The seek + drawFrame per slide warms the footage at carousel
  // quality, and warmSlideCard then warms the full-frame ('f') photo the
  // card render needs (Fix-1: drawFrame alone only loads 'h', so the sharp
  // layer drew nothing); the card render itself is offscreen, so the
  // preview frame is never the still. Loops slide × size and saves
  // <brand>_<deck>_<n>_<slug>_<size>.png sequentially (the save prompt is
  // rate-limited, so each save is awaited). The video path is untouched:
  // video keeps the carousel with neighbours.
  let stillRunning = false;
  async function exportStills(statusEl) {
    const deck = curDeck(); if (!deck) return;
    if (stillRunning) { A.toast('Stills are already exporting.'); return; }
    const it = carouselItem();
    if (!it) { A.toast('This deck has no carousel to capture yet.'); return; }
    if (!A.CAP.downloads) { A.toast('Saving files isn’t available in this view. Open the studio on claude.ai in Chrome or Edge.', 7000); return; }
    if (!window.FREE || !window.FREE.slideCard) { A.toast('Card render isn’t loaded yet.'); return; }
    stillRunning = true;
    const setSt = (t, ok) => { if (statusEl) { statusEl.textContent = t; statusEl.classList.toggle('ok', !!ok); } };
    const brand = slug((A.B() && (A.B().short || A.B().name)) || 'brand');
    const deckName = slug((S.proj && S.proj.name) || 'deck');
    const cross = CROSS[deck.move] || 0;
    const { starts } = spotsOf(it);
    const zones = (it.zones || []).map(z => Object.assign({}, z));   // snapshot: drawFrame rebuilds the engine
    const sizes = stillSizesFor(deck);
    const n = deck.slides.length, total = n * sizes.length;
    let done = 0;
    try {
      for (let i = 0; i < n; i++) {
        // Just after the cross window, while the card holds (DESIGN.md §8) —
        // this warms the slide's photo so the card render has it.
        const t = clamp((starts[i] || 0) + cross + 0.05, 0, Math.max(0, S.dur - 0.05));
        A.pause(); A.setT(t); await A.waitIdle(); await A.drawFrame(t);
        const zone = zones[i];
        if (!zone || zone.kind !== 'slide') throw new Error('no slide zone for slide ' + (i + 1));
        // Fix-1: drawFrame warms the photo at the carousel-window quality
        // ('h'), but slideCard renders full-frame and needs the 'f' frame —
        // warm it at the still size first, once per slide (all channel
        // sizes share the same 'f' key). Without this the sharp photo layer
        // finds no bitmap and only the blurred copy draws.
        if (window.FREE.warmSlideCard) await window.FREE.warmSlideCard(zone, 1080, 1920);
        for (const size of sizes) {
          const dim = STILL_DIMS[size];
          const cv = window.FREE.slideCard(zone, dim[0], dim[1]);
          if (!cv) throw new Error('no frame');
          const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
          if (!blob) throw new Error('no png');
          const fn = brand + '_' + deckName + '_' + String(i + 1).padStart(2, '0') + '_' + slug(deck.slides[i].headline) + '_' + size + '.png';
          await A.CAP.downloads.save({ filename: fn, data: blob });   // await each save: the prompt is rate-limited
          done++;
          setSt('Saved ' + done + ' of ' + total + ' stills…');
        }
      }
      setSt('Saved ' + done + ' still' + (done === 1 ? '' : 's') + '.', true);
      A.toast('Saved ' + done + ' still' + (done === 1 ? '' : 's') + '.');
    } catch (e) {
      if (e && e.code === 'declined') { setSt('Stopped after ' + done + ' of ' + total + ' stills.'); return; }
      if (e && e.code === 'rate_limited') { A.toast('A save prompt is already open — try again in a moment.', 6000); setSt('Stopped after ' + done + ' of ' + total + ' stills.'); return; }
      console.warn('deck stills', e);
      A.toast('Couldn’t save the stills (' + ((e && (e.code || e.message)) || 'error') + ').', 6000);
      setSt('Stopped after ' + done + ' of ' + total + ' stills.');
    } finally { stillRunning = false; }
  }

  // ------------------------------------------------------------------ open hook
  function ensureDeck(p) {
    if (!p.deck || !Array.isArray(p.deck.slides)) {
      const back = tlToDeck(p.tl);
      p.deck = back || defaultDeck();
      if (p.kind !== 'deck') p.kind = 'deck';
    } else normDeck(p.deck);
    // Derive the tl on open so the preview matches the deck (no save: the
    // next real edit marks the project dirty and persists both).
    try { p.tl = deckToTL(p.deck, p.tl); } catch (e) { console.warn('deck derive', e); }
  }
  A.onOpen.push(p => {
    const i = XT.tabs.findIndex(t => t[0] === 'deck');
    if (p && p.kind === 'deck') {
      ensureDeck(p);
      if (i < 0) XT.tabs.push(['deck', 'Deck', 'split']);
      ED.panel = 'deck';
      if (ED.on) api.renderPanel();
    } else {
      if (i >= 0) XT.tabs.splice(i, 1);
      if (ED.panel === 'deck') { ED.panel = 'media'; if (ED.on) api.renderPanel(); }
    }
  });

  NX.deck = { deckToTL, tlToDeck, normDeck, newSlide, curDeck, exportStills, ensureDeck, stillSizesFor, STILL_SIZES, STILL_DIMS, LIM, MOVES, SIZES, BGS };
})();
