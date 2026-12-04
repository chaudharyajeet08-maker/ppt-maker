import * as pdfjs from './vendor/pdf.min.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';

const SUBJECTS = ['Physics', 'Chemistry', 'Biology', 'Botany', 'Zoology', 'Maths'];
// phones/tablets have far less memory per tab (Safari fails with "I/O read operation failed"), so render a little smaller there
const SMALL_DEVICE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/i.test(navigator.platform));
const SCALE = SMALL_DEVICE ? 3 : 4;   // render scale (~290 dpi on desktop, ~215 dpi on phones)
const $ = (id) => document.getElementById(id);

let pdf = null;             // loaded pdf
let found = [];             // [{n, page, col, top}]
let crops = {};             // n -> {url, w, h}  (px at SCALE)
let cropsReady = false;

// ---------- UI ----------
const tbl = $('subjects');
SUBJECTS.forEach((s) => {
  const tr = document.createElement('tr');
  tr.innerHTML = `<td><input type="checkbox" data-s="${s}" class="ck"></td>
    <td class="sub">${s}</td>
    <td><input type="number" min="1" class="from" data-s="${s}"> – <input type="number" min="1" class="to" data-s="${s}"></td>
    <td class="ch"><input type="text" class="chap" data-s="${s}" placeholder="Chapter name"></td>`;
  tbl.appendChild(tr);
});
const q = (sel) => [...document.querySelectorAll(sel)];
const setStatus = (t, cls = '') => { const el = $('status'); el.textContent = t; el.className = cls; };
const setBar = (p) => { $('bar').style.display = 'block'; $('barfill').style.width = Math.round(p * 100) + '%'; };

const drop = $('drop'), fileIn = $('file');
drop.onclick = () => fileIn.click();
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); };
fileIn.onchange = () => fileIn.files[0] && loadFile(fileIn.files[0]);

function autoRanges(N) {
  let map;
  if (N === 180) map = { Physics: [1, 45], Chemistry: [46, 90], Botany: [91, 135], Zoology: [136, 180] };
  else if (N % 3 === 0 && N <= 90) { const k = N / 3; map = { Physics: [1, k], Chemistry: [k + 1, 2 * k], Maths: [2 * k + 1, N] }; }
  else if (N % 4 === 0) { const k = N / 4; map = { Physics: [1, k], Chemistry: [k + 1, 2 * k], Botany: [2 * k + 1, 3 * k], Zoology: [3 * k + 1, N] }; }
  else map = { Physics: [1, N] };
  SUBJECTS.forEach((s) => {
    const r = map[s];
    q(`.from[data-s=${s}]`)[0].value = r ? r[0] : '';
    q(`.to[data-s=${s}]`)[0].value = r ? r[1] : '';
    q(`.ck[data-s=${s}]`)[0].checked = !!r;
  });
}

// ---------- PDF scan ----------
async function loadFile(file) {
  $('fname').textContent = file.name;
  $('go').disabled = true; cropsReady = false; crops = {}; found = [];
  setStatus('Scanning the paper...');
  setBar(0);
  try {
    const buf = await file.arrayBuffer();
    pdf = await pdfjs.getDocument({ data: buf }).promise;
    found = await scanQuestions(pdf, false);
    SINGLE = false;
    const one = await scanQuestions(pdf, true);          // single-column papers (e.g. JEE Advanced): numbers sit at the left margin only
    if (one.length > found.length || (one.length === found.length && !found.some((f) => f.col === 1))) { found = one; SINGLE = true; }
    COLS = SINGLE ? COLS_ONE : COLS_TWO;
    if (!found.length) { setStatus('No questions were detected in this PDF. A numbered paper ("1.", "2." ...) is required.', 'err'); return; }
    const detected = subjectRanges(found);      // from the paper's own subject headings when it has them
    if (detected) {
      SUBJECTS.forEach((sub) => {
        const r = detected[sub];
        q(`.from[data-s=${sub}]`)[0].value = r ? r[0] : ''; q(`.to[data-s=${sub}]`)[0].value = r ? r[1] : ''; q(`.ck[data-s=${sub}]`)[0].checked = !!r;
      });
    } else autoRanges(found.length);
    const stop = found.length + 1;
    setStatus(`Found ${found.length} questions (${pdf.numPages} pages).` + (found.length < 20 ? `\nQ${stop} was not found and the scan stopped here. Please check.` : ''), found.length < 20 ? 'warn' : '');
    $('go').disabled = false;
    if (!$('test').value) $('test').value = file.name.replace(/\.pdf$/i, '').replace(/^[0-9a-f]{8}-/, '').replace(/_/g, ' ').slice(0, 90);
    $('bar').style.display = 'none';
  } catch (e) { console.error(e); setStatus('Could not read the PDF: ' + e.message, 'err'); }
}

// A page can be split by full-width section banners ("SECTION-II (CHEMISTRY)"): above and below a banner the page is
// laid out again in two columns. So the reading order is: zone by zone, and inside a zone left column, then right column.
// A page is also split by a centred subject heading ("CHEMISTRY") that has questions above and below it.
const SUBJECT_HEAD = /\b(PHYSICS|CHEMISTRY|BIOLOGY|BOTANY|ZOOLOGY|MATHEMATICS|MATHS)\b/;
function bannerTops(items, H, W) {   // items: {str, x, w, y, h}; returns the y (pt from page top) of each banner/heading, top to bottom
  const isBanner = (it) => /^\s*SECTION\b/.test(it.str) || (it.str.length < 40 && SUBJECT_HEAD.test(it.str) && Math.abs(it.x + it.w / 2 - W / 2) < W * 0.12);
  const t = items.filter(isBanner).map((it) => H - it.y - it.h).sort((p, q) => p - q);
  const out = []; t.forEach((v) => { if (!out.length || v - out[out.length - 1] > 6) out.push(v); });
  return out;
}
const zoneOf = (tops, y) => tops.filter((t) => t < y - 2).length;   // how many banners lie above y

async function scanQuestions(pdf, single) {
  let expected = 1; const out = []; const headings = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    setBar(p / pdf.numPages * 0.5);
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 }); const W = vp.width, H = vp.height;
    const tc = await page.getTextContent();
    const cands = [];
    const its = tc.items.filter((it) => it.str !== '').map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: it.height || 10 }));
    const bt = bannerTops(its, H, W);
    for (const it of its) {                 // upper-case subject headings: "BIOLOGY", "SECTION-I (PHYSICS)", "MATHEMATICS" ...
      const m = it.str.length < 40 && /\b(PHYSICS|CHEMISTRY|BIOLOGY|BOTANY|ZOOLOGY|MATHEMATICS|MATHS)\b/.exec(it.str);
      if (!m) continue;
      const top = H - it.y - it.h, near = bt.findIndex((t) => Math.abs(t - top) <= 8);   // on the banner line itself -> applies below it
      headings.push({ sub: m[1], page: p, zone: near >= 0 ? near + 1 : zoneOf(bt, top), top });
    }
    for (const col of single ? [0] : [0, 1]) {
      const inCol = single ? its : its.filter((it) => (col === 0 ? it.x < W * 0.5 : it.x >= W * 0.5));
      const lines = {};
      inCol.forEach((it) => { const k = Math.round(it.y / 2); (lines[k] ||= []).push(it); });
      for (const arr of Object.values(lines)) {
        arr.sort((a, b) => a.x - b.x);
        const first = arr[0];
        const okX = single ? first.x >= W * 0.02 && first.x <= W * 0.15 : col === 0 ? first.x >= W * 0.02 && first.x <= W * 0.10 : first.x >= W * 0.49 && first.x <= W * 0.58;
        if (!okX) continue;
        let joined = '', hit = false;
        for (let k = 0; k < Math.min(4, arr.length); k++) {
          if (k > 0 && arr[k].x - (arr[k - 1].x + arr[k - 1].w) > 4) break;
          joined += arr[k].str;
          const m = (single ? /^\s*(?:Q\.?\s*)?(\d{1,3})[.)](?:\s|$)/ : /^\s*(\d{1,3})\.(?:\s|$)/).exec(joined);
          if (m) { cands.push({ n: +m[1], col, x: first.x, top: H - first.y - first.h, base: H - first.y, page: p, zone: zoneOf(bt, H - first.y - first.h) }); hit = true; break; }
        }
        // some papers print a number without its dot ("68  Let O be ..."): a lone number at the margin followed by a clear gap
        const lone = !hit && /^\s*\d{1,3}\s*$/.exec(arr[0].str);
        // the item to the right on (almost) the same baseline - it may have landed in a neighbouring line bucket
        const nextOnLine = lone && inCol.filter((it) => it !== arr[0] && it.str.trim() && it.x > arr[0].x && Math.abs(it.y - arr[0].y) < 3).sort((p, q) => p.x - q.x)[0];
        if (lone && nextOnLine && nextOnLine.x - (arr[0].x + arr[0].w) >= 8) cands.push({ n: +arr[0].str, col, x: first.x, top: H - first.y - first.h, base: H - first.y, page: p, zone: zoneOf(bt, H - first.y - first.h) });
      }
    }
    cands.sort((a, b) => a.zone - b.zone || a.col - b.col || a.top - b.top);
    for (const c of cands) {
      // the numbered general instructions on page 1 look like questions 1..8: forget them when the real Q1 appears on a later page
      if (c.n === 1 && expected > 1 && out.length < 30 && out[out.length - 1].page < c.page) { out.length = 0; expected = 1; }
      if (c.n === expected) { out.push(c); expected++; }
    }
    page.cleanup();
  }
  out.headings = headings;
  return out;
}

const SUBJECT_OF = { PHYSICS: 'Physics', CHEMISTRY: 'Chemistry', BIOLOGY: 'Biology', BOTANY: 'Botany', ZOOLOGY: 'Zoology', MATHEMATICS: 'Maths', MATHS: 'Maths' };
// Each question belongs to the latest subject heading above it (in reading order). Returns {Subject: [firstQ, lastQ]},
// or null when the headings do not account for (almost) every question.
function subjectRanges(list) {
  const hs = (list.headings || []).map((h) => ({ ...h, k: h.page * 1e6 + h.zone * 1e4 + h.top })).sort((a, b) => a.k - b.k);
  const map = {}; let assigned = 0;
  list.forEach((f) => {
    const fk = f.page * 1e6 + f.zone * 1e4 + f.top;
    const h = hs.filter((x) => x.k <= fk).pop();
    if (!h) return;
    const sub = SUBJECT_OF[h.sub]; assigned++;
    const r = (map[sub] ||= [f.n, f.n]); r[0] = Math.min(r[0], f.n); r[1] = Math.max(r[1], f.n);
  });
  return assigned >= list.length * 0.9 && Object.keys(map).length ? map : null;
}

// ---------- Crop ----------
// Each question is cut out of the page(s) it lives on. A question may
//  - sit in either column (left/right) of a page,
//  - have a figure/image below its last line of text,
//  - continue from the bottom of one column to the top of the next column, or
//  - continue from the last column of one page to the first column of the next page.
// Pieces are found in reading order (page, left column, right column) and stacked into one image.
let COLS = [[0.037, 0.4965], [0.508, 0.971]];
const COLS_TWO = COLS, COLS_ONE = [[0.037, 0.971], [0.9712, 0.9714]];   // single-column papers: one wide window, second one an unused sliver
let SINGLE = false;   // left/right edge of each column window as a fraction of the page width
const FOOT = 0.955;   // text below this fraction of the page height is a footer (page number etc.)
const GAP_PT = 45;    // a blank band taller than this ends a question's figure

// Whiten long straight rules (page frame, centre divider) so they never end up inside a crop,
// and report where they are (in image pixels). Detection is tolerant: thin/grey hairlines and
// tiny breaks are fine. Rules are detected on the untouched image first and wiped afterwards.
function removeRules(img) {
  const { data: d, width: w, height: h } = img;
  const dark = (i) => (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) < 205;
  const mask = new Uint8Array(w * h), PAD = 2, TOL = 3;
  // A page frame / column divider runs (nearly) the full height of the page; even a tall table's borders never get that long.
  const minV = Math.round(h * 0.55), minHfar = Math.round(w * 0.6), minHnear = Math.round(w * 0.2);
  const minStub = Math.round(h * 0.03);
  const vx = [], hy = [];
  const vruns = [];
  for (let x = 0; x < w; x++) {                               // vertical rules
    let start = -1, last = -1, gap = 0;
    for (let y = 0; y <= h; y++) {
      const dk = y < h && dark((y * w + x) * 4);
      if (dk) { if (start < 0) start = y; last = y; gap = 0; }
      else if (start >= 0 && (++gap > TOL || y === h)) {
        // the column divider is removed even when it is only a short stub (the last, half-empty page of a paper)
        if (last - start + 1 >= minV || (!SINGLE && last - start + 1 >= minStub && Math.abs(x / w - 0.5) < 0.0035)) { vruns.push([x, start, last]); vx.push(x); }
        start = -1; gap = 0;
      }
    }
  }
  const nearV = (x) => vx.some((v) => Math.abs(v - x) <= 8);
  const hruns = [];
  for (let y = 0; y < h; y++) {                               // horizontal rules
    let start = -1, last = -1, gap = 0;
    for (let x = 0; x <= w; x++) {
      const dk = x < w && dark((y * w + x) * 4);
      if (dk) { if (start < 0) start = x; last = x; gap = 0; }
      else if (start >= 0 && (++gap > TOL || x === w)) {
        const len = last - start + 1;
        // a page/column frame line meets a vertical rule at BOTH ends; a table that merely reaches the frame meets it at one end only
        if (len >= minHfar || (len >= minHnear && nearV(start) && nearV(last))) { hruns.push([y, start, last]); hy.push(y); }
        start = -1; gap = 0;
      }
    }
  }
  vruns.forEach(([x, a, b]) => { for (let y = a; y <= b; y++) for (let dx = -PAD; dx <= PAD; dx++) if (x + dx >= 0 && x + dx < w) mask[y * w + x + dx] = 1; });
  hruns.forEach(([y, a, b]) => { for (let x = a; x <= b; x++) for (let dy = -PAD; dy <= PAD; dy++) if (y + dy >= 0 && y + dy < h) mask[(y + dy) * w + x] = 1; });
  for (let k = 0; k < mask.length; k++) if (mask[k]) { const q = k * 4; d[q] = d[q + 1] = d[q + 2] = 255; }
  const cluster = (a) => { const out = []; [...new Set(a)].sort((p, q) => p - q).forEach((v) => { const L = out[out.length - 1]; if (L && v - L.hi <= 3) L.hi = v; else out.push({ lo: v, hi: v }); }); return out.map((c) => (c.lo + c.hi) / 2); };
  return { v: cluster(vx), h: cluster(hy) };
}

async function buildCrops(onProg) {
  const N = pdf.numPages, firstP = found[0].page, lastN = found[found.length - 1].n;
  const T0 = Math.min(...found.map((f) => f.top));   // where a column's first question normally starts
  const R = 2;                                       // low-res scale used to see figures that have no text

  // pass 1: text + ink geometry of every column block, in reading order
  const blocks = [];
  const probe = document.createElement('canvas'); const pctx = probe.getContext('2d', { willReadFrequently: true });
  for (let p = firstP; p <= N; p++) {
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 }); const W = vp.width, H = vp.height;
    const tc = await page.getTextContent();
    const allItems = tc.items.filter((it) => it.str.trim() && !/^[■\s]+$/.test(it.str) && !/SPACE FOR ROUGH/i.test(it.str))
      .map((it) => ({ x: it.transform[4], s: it.str, w: it.width || 0, fs: it.height || 10, base: H - it.transform[5], top: H - it.transform[5] - (it.height || 10), bot: H - it.transform[5] + (it.height || 10) * 0.35 }));
    const rough = tc.items.filter((it) => /SPACE FOR ROUGH/i.test(it.str)).map((it) => H - it.transform[5] - (it.height || 10));
    const lv = page.getViewport({ scale: R });
    probe.width = lv.width; probe.height = lv.height;
    pctx.fillStyle = '#fff'; pctx.fillRect(0, 0, probe.width, probe.height);
    await page.render({ canvasContext: pctx, viewport: lv }).promise;
    const img = pctx.getImageData(0, 0, probe.width, probe.height);
    const marks = tc.items.filter((it) => /^[■▪]+$/.test(it.str.trim()) && it.str.trim()).map((it) => ({ x: it.transform[4], w: it.width || 0, top: H - it.transform[5] - (it.height || 10), bot: H - it.transform[5] + (it.height || 10) * 0.35 }));
    marks.forEach((m) => {                                      // blank them in the probe so they do not count as drawing
      for (let y = Math.max(0, Math.floor((m.top - 1) * R)); y < Math.min(img.height, Math.ceil((m.bot + 2) * R)); y++)
        for (let x = Math.max(0, Math.floor((m.x - 1) * R)); x < Math.min(img.width, Math.ceil((m.x + m.w + 1) * R)); x++) { const k = (y * img.width + x) * 4; img.data[k] = img.data[k + 1] = img.data[k + 2] = 255; }
    });
    // Solid dark bars (section banners such as "SECTION-II (MATHEMATICS)") anywhere on the page, found per column.
    // Detected before removeRules, which would wipe them as thick rules. They are never part of a question.
    const bandsByCol = [0, 1].map((col) => {
      const xa = Math.floor(COLS[col][0] * W * R), xb = Math.floor(COLS[col][1] * W * R);
      const bands = []; let start = -1;
      for (let y = 0; y <= img.height; y++) {
        let dark = false;
        if (y < img.height) {
          let n = 0;
          for (let x = xa; x < xb; x++) { const k = (y * img.width + x) * 4; if (img.data[k] * 0.299 + img.data[k + 1] * 0.587 + img.data[k + 2] * 0.114 < 110) n++; }
          dark = n / (xb - xa) >= 0.7;
        }
        if (dark && start < 0) start = y;
        else if (!dark && start >= 0) { if ((y - start) / R >= 8) bands.push({ top: start / R, bot: y / R }); start = -1; }
      }
      return bands;
    });
    const rules = removeRules(img);
    const rx = rules.v.map((v) => v / R), ry = rules.h.map((v) => v / R);   // rule positions in pt
    // lowest point a question may reach: the page frame's bottom line if there is one (a figure may run right down to it),
    // otherwise a fixed footer margin. Page numbers etc. below it are ignored.
    const fb = ry.filter((y) => y > 0.8 * H)[0];
    const bottomLimit = fb != null ? fb - 1 : H * FOOT;
    // Without a frame line the limit is only a rough footer margin, so a line that straddles it - or sits directly
    // against it (fraction denominators, the last row of options) - still belongs to the question. Page numbers do not.
    const PAGENUM = /^\s*(\[\s*\d{1,3}\s*\]|page\s*\d{1,3})\s*$/i;
    const pool = allItems.filter((it) => !PAGENUM.test(it.s));
    const items = pool.filter((it) => it.top < bottomLimit);
    if (fb == null) {
      for (let again = true; again;) {
        again = false;
        const reach = Math.max(0, ...items.map((i) => i.bot));
        for (const it of pool) if (!items.includes(it) && it.top <= reach + 3 && it.top < bottomLimit + 14) { items.push(it); again = true; }
      }
    }
    const softLimit = Math.max(bottomLimit, ...items.map((i) => i.bot)) + 1;
    // Anything that also puts ink into the gutter between the columns is a page-wide element (a QR code, a feedback strip, an ad),
    // never part of one question: a question in a column ends above it.
    const wideRuns = SINGLE ? [] : (() => {
      const gx0 = Math.floor(COLS[0][1] * W * R) + 1, gx1 = Math.floor(COLS[1][0] * W * R) - 1, runs = [];
      let start = -1, last = -1;
      for (let y = 0; y <= img.height; y++) {
        let ink = false;
        if (y < img.height) for (let x = gx0; x <= gx1 && x < img.width; x++) { const k = (y * img.width + x) * 4; if (img.data[k] * 0.299 + img.data[k + 1] * 0.587 + img.data[k + 2] * 0.114 < 110) { ink = true; break; } }   // dark ink only: a pale watermark in the middle is not a page-wide element
        if (ink) { if (start < 0) start = y; last = y; }
        else if (start >= 0 && (y - last > 12 || y === img.height)) { if (last - start >= 5) runs.push({ top: start / R, bot: last / R }); start = -1; }
      }
      return runs;
    })();
    // zones of this page: the stretches between section banners (a banner's exact rows come from the dark bars found above)
    const bt = bannerTops(tc.items.map((it) => ({ str: it.str, x: it.transform[4], w: it.width || 0, y: it.transform[5], h: it.height || 10 })), H, W);
    const allBands = [...bandsByCol[0], ...bandsByCol[1]];
    const zones = []; let zprev = 0;
    bt.forEach((t) => {
      const bd = allBands.find((x) => x.top - 3 <= t + 10 && x.bot + 3 >= t);
      zones.push([zprev, bd ? bd.top : t - 3]); zprev = bd ? bd.bot : t + 16;
    });
    zones.push([zprev, H]);
    zones.forEach(([zTop, zBot], z) => {
      for (const col of [0, 1]) {
        const x0 = COLS[col][0] * W, x1 = COLS[col][1] * W;
        const inCol = items.filter((it) => it.x >= x0 - 4 && it.x <= x1 && it.top >= zTop - 1 && it.top < zBot - 1);
        const ink = new Uint8Array(img.height);                  // rows that contain drawing/text in this column and zone
        for (let y = Math.max(0, Math.floor(zTop * R)); y < Math.min(img.height, Math.ceil(zBot * R)); y++) for (let x = Math.floor(x0 * R); x < Math.ceil(x1 * R) && x < img.width; x++) {
          const k = (y * img.width + x) * 4;
          if (img.data[k] * 0.299 + img.data[k + 1] * 0.587 + img.data[k + 2] * 0.114 < 205) { ink[y] = 1; break; }
        }
        const inkClean = Uint8Array.from(ink);                   // same rows, minus specks thinner than 1.5pt (faint watermark dust)
        for (let r = 0; r < inkClean.length;) {
          if (!ink[r]) { r++; continue; }
          let e = r; while (e < ink.length && ink[e]) e++;
          if (e - r < 3) for (let k = r; k < e; k++) inkClean[k] = 0;
          r = e;
        }
        const starts = found.filter((f) => f.page === p && f.zone === z && f.col === col).sort((a, b) => a.top - b.top);
        if (!inCol.length && !starts.length && !ink.some(Boolean)) continue;     // nothing in this stretch
        const tMin = inCol.length ? Math.min(...inCol.map((i) => i.x)) : x0, tMax = inCol.length ? Math.max(...inCol.map((i) => i.x + i.w)) : x1;
        let left = tMin - 8, right = x1;                        // crop window: the text's own edges, but never across a frame/divider line
        const lr = rx.filter((r) => r < tMin - 1 && r > tMin - 24).pop(); if (lr != null) left = Math.max(left, lr + 3);
        const rr = rx.filter((r) => r > tMax + 1 && r < x1 + 14)[0]; if (rr != null) right = Math.max(Math.min(right, rr - 3), Math.min(x1, rr - 1.5));
        right = Math.max(right, Math.min(tMax + 2, x1 + 12));   // never clip text that overhangs the window (frame lines are erased separately)
        // text that overlaps this column but starts left of it / ends right of it is a page-wide line (running header, sub-title)
        const spans = items.filter((it) => it.fs < 30 && it.w > 0 && it.x + it.w > x0 + 2 && it.x < x1 && (it.x < x0 - 4 || it.x + it.w > x1 + 6) && it.top >= zTop - 1 && it.top < zBot - 1);
        // running page header: small print in the top strip of the page, alone on its line (sub/superscripts share a line with normal text)
        const fsSorted = items.map((i) => i.fs).sort((m, n) => m - n), medFs = fsSorted[Math.floor(fsSorted.length / 2)] || 10;
        const isSmall = (i) => i.fs < 0.8 * medFs;
        const lone = items.filter((i) => isSmall(i) && i.top < 0.15 * H && !items.some((o) => !isSmall(o) && Math.abs(o.base - i.base) <= 4));
        const lines = {}; lone.forEach((i) => { (lines[Math.round(i.base / 2)] ||= []).push(i); });
        // only a line with real text counts as a header; the lone small digits of a fraction in the top strip do not
        const hdrBot = zTop === 0 ? Math.max(-Infinity, ...Object.values(lines).filter((ln) => ln.reduce((n, i) => n + i.s.trim().length, 0) >= 12 && Math.max(...ln.map((i) => i.x + i.w)) - Math.min(...ln.map((i) => i.x)) >= 0.15 * W).flatMap((ln) => ln.map((i) => i.bot))) : -Infinity;
        blocks.push({ p, col, zone: z, zoneTop: zTop, zoneBot: zBot, topRef: zTop > 0 ? zTop + 2 : T0 - 4, W, H, x0, x1, inCol, spans, marks: marks.filter((m) => m.x + m.w > x0 && m.x < x1), hdrBot, ink, inkClean, rough, ry,
          bands: bandsByCol[col].filter((bd) => bd.bot > zTop + 2 && bd.top < zBot - 2),
          bottomLimit: Math.min(z === zones.length - 1 ? softLimit : Math.min(softLimit, zBot - 1),
            (() => { const w = starts.length ? wideRuns.find((r) => r.top > starts[0].top + 15 && r.top < zBot) : null; return w ? w.top - 2 : Infinity; })()),
          left, right, starts });
      }
    });
    page.cleanup();
  }
  // Section headings ("Single Correct Type Questions", "SECTION-II" ...) are never part of a question.
  const DECOR = /(\bsection\b|type\s+questions?|correct\s+type|numerical\s+(value\s+)?(type|questions?)|integer\s+type|single\s+correct|multiple\s+correct)/i;
  // where a question that starts at `top` may begin: just above its first line, but never inside the line above it
  const startEdge = (b, f) => {
    const bd = b.bands.filter((x) => x.bot <= f.top + 2 && x.bot > f.top - 8)[0];      // a banner right above the question
    // tall maths on the question's own first line (fraction numerators, matrix rows) sticks up above the number: keep it
    const raised = b.inCol.filter((i) => i.fs < 30 && i.x > f.x + 6 && i.base > f.base - 9 && i.base < f.base - 1).map((i) => i.top - 2);
    const ct = inkTopOf(b, f, b.topRef);
    return Math.max(Math.min(f.top - 4, ...raised, ct != null ? ct - 1.5 : Infinity), bd ? bd.bot + 2 : -Infinity);
  };
  // Lines just above a question that are NOT part of it: heading-like text at the left margin
  // (e.g. "Single Correct Type Questions"). They are erased from the crop where they sit, so tall maths on the
  // question's own first line (fraction numerators, superscripts) is never touched. Big watermark letters are ignored.
  // Anything whose baseline is more than 13pt above the question's own baseline is a different line (a raised numerator or
  // superscript sits well within that), so e.g. descenders of the previous line are erased from the crop's top edge too.
  const aboveItems = (b, f) => b.inCol.filter((i) => i.fs < 30 && i.base < f.base - 4 && (i.x <= f.x + 6 || DECOR.test(i.s)));
  // The first line of a question can carry tall maths (display fractions, integrals) that reaches far above the line.
  // Everything joined to the line, with no blank band of 10pt or more in between, belongs to that question; the first such
  // blank band above it is the border to the previous question. Returns the y where that drawing starts, or null.
  const inkTopOf = (b, g, floor) => {
    let lo = Math.max(0, Math.floor(Math.max(floor, g.base - 40) * R));      // maths never reaches more than ~40pt above its line
    // a section heading right above is a hard border: everything below it, down to the line, belongs to this question
    const hd = Math.max(-Infinity, ...b.inCol.filter((i) => DECOR.test(i.s) && i.bot < g.base - 4 && i.bot > floor).map((i) => i.bot));
    const hardBorder = hd > -Infinity && Math.floor(hd * R) + 1 > lo;
    if (hardBorder) lo = Math.floor(hd * R) + 1;
    let clusterTop = g.top, run = 0, found = null;
    for (let r = Math.floor(g.base * R) - 2; r >= lo; r--) {
      if (b.inkClean[r]) { clusterTop = r / R; run = 0; } else if (++run >= 10) { found = clusterTop; break; }
    }
    if (found == null && hardBorder) found = clusterTop;
    if (found == null) return null;
    // Tall maths sits mid-line. If a normal text line (one that starts at the text margin) is inside the joined drawing, that
    // is the previous question's last line, so the blank band was not really the border: do not use it.
    const own = b.inCol.filter((i) => i.fs < 30 && Math.abs(i.base - g.base) <= 2 && i.x > g.x + 6).map((i) => i.x);
    const margin = own.length ? Math.min(...own) : g.x + 28;
    return b.inCol.some((i) => i.fs < 30 && i.top >= found - 1 && i.base < g.base - 9 && i.x <= margin + 6 && !DECOR.test(i.s)) ? null : found;
  };



  // Where one question ends and the next begins: in the gap between the last real line of the first and the first
  // line (including its raised maths) of the second. The same cut closes one crop and opens the next, so nothing is
  // lost and nothing is shown twice, even when the lines are packed tightly.
  const cutBetween = (b, f, g) => {
    const ct = inkTopOf(b, g, f.top + 4);                       // where the drawing joined to g's first line begins
    if (ct != null) {
      // the first question's own lines are those that end above the blank band; tall maths of g starts below it
      const above = b.inCol.filter((i) => i.fs < 30 && i.top >= f.top - 2 && i.bot <= ct + 1).map((i) => i.bot);
      const prevBot = above.length ? Math.max(...above) : f.top + 10;
      return Math.max(prevBot + 0.5, ct - 3);
    }
    // packed tightly (no blank band): cut between the real lines
    const above = b.inCol.filter((i) => i.fs < 30 && i.top >= f.top - 2 && i.base < g.base - 9).map((i) => i.bot);
    const prevBot = above.length ? Math.max(...above) : f.top + 10;
    const raised = b.inCol.filter((i) => i.fs < 30 && i.x > g.x + 6 && i.base > g.base - 9 && i.base < g.base - 1).map((i) => i.top);
    const nextInk = Math.min(g.top + 2, ...raised);
    return Math.max(prevBot + 0.5, nextInk - 1.5);
  };
  // a section heading or a banner between two questions ends the first one early
  const endLimit = (b, top, next) => {
    const hd = b.inCol.filter((i) => DECOR.test(i.s) && i.top > top && i.top < next).map((i) => i.top).sort((x, y) => x - y)[0];
    const bd = b.bands.filter((x) => x.top > top + 4 && x.top < next)[0];
    return Math.min(hd != null ? hd - 2 : Infinity, bd ? bd.top - 2 : Infinity);
  };
  // lowest point of text OR figure that belongs to the block, going down from fromTop (stops at a big blank band)
  const colBot = (b, fromTop, gapPt = GAP_PT) => {
    const ro = b.rough.filter((t) => t > fromTop).sort((a, c) => a - c)[0];
    const fr = b.ry.filter((y) => y > fromTop + 8)[0];                     // frame bottom line: nothing below it belongs to the question
    const bn = b.bands.filter((x) => x.top > fromTop + 4)[0];               // a banner below: the question ends above it
    const limit = Math.min(b.bottomLimit, ro != null ? ro - 2 : Infinity, fr != null ? fr - 2 : Infinity, bn ? bn.top - 1 : Infinity);
    let last = fromTop + 20, gap = 0;
    for (let r = Math.floor(fromTop * R); r < Math.min(b.ink.length, Math.floor(limit * R)); r++) {
      if (b.ink[r]) { last = r / R; gap = 0; } else if (++gap > gapPt * R) break;
    }
    return Math.max(last, ...b.inCol.filter((i) => i.top >= fromTop && i.bot < limit).map((i) => i.bot));
  };
  const maxBot = Math.max(...blocks.map((b) => colBot(b, b.starts.length ? b.starts[0].top : b.topRef + 4)), 0);

  // work out which slice(s) of which block belong to each question
  const segs = {};                      // n -> [{bi, y0, y1, first}]
  const add = (n, bi, y0, y1, first, f) => (segs[n] ||= []).push({ bi, y0, y1, first, f });
  // cur = question we are inside; curFree = empty space left below it in its column; curDone = it already has its options
  let cur = null, curFree = Infinity, curDone = false, curIncomplete = false;
  const textOf = (b, y0, y1) => b.inCol.filter((i) => i.top >= y0 - 2 && i.bot <= y1 + 2).map((i) => i.s).join(' ');
  const optsDoneText = (t) => {
    const num = /\(\s*1\s*\)/.test(t) && /\(\s*4\s*\)/.test(t);                // (1) ... (4)
    const alpha = /\(\s*A\s*\)/.test(t) && /\(\s*D\s*\)/.test(t);              // (A) ... (D)
    // a match-the-column table labels its rows (A)-(D) / (I)-(IV): those are NOT the answer options
    const match = /\bList\s*-?\s*I\b/i.test(t) || /\(\s*IV\s*\)/.test(t);
    return num || (alpha && !match);
  };
  const hasOpts = (b, y0, y1) => optsDoneText(textOf(b, y0, y1));
  // Options started but not finished ((A),(B) but no (D); (1) but no (4); or a match table with no numbered options yet):
  // the rest is certainly in the next column, whatever the free space looks like (balanced columns, last pages ...).
  const optsIncomplete = (b, y0, y1) => {
    const t = b.inCol.filter((i) => i.top >= y0 - 2 && i.bot <= y1 + 2).map((i) => i.s).join(' ');
    const has = (re) => re.test(t);
    const n1 = has(/\(\s*1\s*\)/), n4 = has(/\(\s*4\s*\)/), a1 = has(/\(\s*A\s*\)/), a4 = has(/\(\s*D\s*\)/);
    const match = has(/\bList\s*-?\s*I\b/i) || has(/\(\s*IV\s*\)/);
    return (n1 && !n4) || (a1 && !a4 && !match) || (match && !n4);
  };
  // part of a column above its first question (or the whole column) that can continue the previous question:
  // skips banners - content above a banner stays, content below a banner is used when nothing precedes it
  const contRange = (b, y0, endY) => {
    let top = y0, bot = endY;
    for (const bd of b.bands.filter((x) => x.bot > top && x.top < bot).sort((p, q) => p.top - q.top)) {
      const above = b.inCol.some((i) => i.top >= top - 2 && i.bot <= bd.top + 2 && !DECOR.test(i.s));
      if (above) { bot = bd.top - 2; break; }
      top = bd.bot + 3;
    }
    return [top, bot];
  };
  // where a continuation may start in a column: below any page-wide header line that sits above its first real line
  // where a continuation may start in a column: below the page's running header and any page-wide line above its first real line
  const contStart = (b) => {
    const first = Math.min(Infinity, ...b.inCol.filter((i) => i.top >= b.topRef - 2 && !DECOR.test(i.s)).map((i) => i.top));
    const hb = Math.max(-Infinity, ...b.spans.filter((i) => i.bot <= first + 2).map((i) => i.bot));
    return Math.max(b.topRef, hb + 2, b.hdrBot + 2);
  };
  let prevB = null;
  // bottom of drawing/text between two heights in this column (ink rows, so figures without text count too); -1 if empty
  const inkBottom = (b, y0, y1) => { let last = -1; for (let r = Math.max(0, Math.floor(y0 * R)); r < Math.min(b.ink.length, Math.ceil(y1 * R)); r++) if (b.ink[r]) last = r / R; return last; };
  // Is the stuff at the top of this column the rest of the previous question? Yes if it has content and could NOT have
  // fitted into the space that was left under that question (otherwise it would have been placed there).
  const continues = (b, cy0, cy1) => {
    if (!cur || curDone || cur === lastN) return null;
    const bot = inkBottom(b, cy0, cy1);
    if (bot < 0 || !b.inCol.some((i) => i.top >= cy0 - 2 && i.bot <= cy1 + 2 && !DECOR.test(i.s))) return null;
    const end = Math.min(cy1, bot + 4);
    return curIncomplete || end - cy0 > curFree - 3 ? end : null;
  };
  blocks.forEach((b, bi) => {
    const s = b.starts;
    if (prevB && prevB.p === b.p && prevB.zone !== b.zone) curFree = Infinity;   // a question never runs on below a section banner
    prevB = b;
    if (!s.length) {                    // a column with no new question: pure continuation (or unrelated page)
      const [cy0, cy1] = contRange(b, contStart(b), b.bottomLimit);
      const end = continues(b, cy0, cy1);
      if (end != null) {
        add(cur, bi, cy0, end, false);
        curFree = b.bottomLimit - end; curDone = hasOpts(b, cy0, end); curIncomplete = curIncomplete && !curDone && optsIncomplete(b, cy0, end);
      } else { curFree = Infinity; curIncomplete = false; }
      return;
    }
    const [cy0, cy1] = contRange(b, contStart(b), Math.min(s[0].top - 4, startEdge(b, s[0]) - 1));   // stop above the next question's own tall maths
    const end = continues(b, cy0, cy1);
    if (end != null) add(cur, bi, cy0, end, false);
    s.forEach((f, i) => {
      const g = s[i + 1];
      const y0 = i === 0 ? startEdge(b, f) : Math.max(cutBetween(b, s[i - 1], f), startEdge(b, f) > f.top - 4 ? startEdge(b, f) : -Infinity);
      const y1 = g ? Math.min(cutBetween(b, f, g), endLimit(b, f.top, g.top)) : Math.min(b.bottomLimit, colBot(b, f.top, f.n === lastN ? 15 : GAP_PT) + 6);
      add(f.n, bi, y0, y1, true, f);
    });
    const last = s[s.length - 1], lastSeg = segs[last.n][segs[last.n].length - 1];
    cur = last.n; curFree = b.bottomLimit - colBot(b, last.top); curDone = hasOpts(b, lastSeg.y0, lastSeg.y1); curIncomplete = !curDone && optsIncomplete(b, lastSeg.y0, lastSeg.y1);
  });

  // A shared passage ("Case Study (Q69-Q72)", "Paragraph for Q5-6") sits after one question's options and belongs to the
  // questions that follow. Cut it off the question above and give it to those questions instead.
  let secN = 0, secKey = null;
  blocks.forEach((b) => { if (b.zone > 0) { const k = `${b.p}:${b.zone}`; if (k !== secKey) { secN++; secKey = k; } } b.sec = secN; });   // a banner starts a new section
  const PASSAGE_KEY = /(case\s*study|passage|paragraph|comprehension|read\s+the\s+(following|passage|paragraph))/i;
  const RANGE_RE = /Q(?:uestions?)?\.?\s*(?:Nos?\.?)?\s*(\d+)\s*(?:to|–|—|-|and|&)\s*(?:Q(?:uestions?)?\.?\s*)?(\d+)/i;
  const passages = [];
  Object.keys(segs).forEach((nStr) => {
    const arr = segs[nStr], sg = arr[arr.length - 1], b = blocks[sg.bi];
    if (!optsDoneText(arr.map((x) => textOf(blocks[x.bi], x.y0, x.y1)).join(' '))) return;      // options may be split over two columns
    const last = b.inCol.filter((i) => i.top >= sg.y0 - 2 && i.bot <= sg.y1 + 2 && /\(\s*(D|4)\s*\)/.test(i.s)).sort((x, y) => y.top - x.top)[0];
    if (!last) return;
    let bottom = last.top, run = 0;                                   // end of the (D)/(4) option: first wide blank band below it
    for (let r = Math.floor(last.top * R); r < Math.min(b.ink.length, Math.ceil(sg.y1 * R)); r++) { if (b.inkClean[r]) { bottom = r / R; run = 0; } else if (++run >= 24) break; }   // 12pt: wider than the gap between wrapped lines
    const tailTop = bottom + 2;
    if (sg.y1 - tailTop < 14) return;
    const tail = b.inCol.filter((i) => i.top >= tailTop - 1 && i.top < sg.y1 && !DECOR.test(i.s)).sort((x, y) => x.top - y.top || x.x - y.x);
    const head = tail.slice(0, 14).map((i) => i.s).join(' ');
    if (!tail.length || !PASSAGE_KEY.test(head)) return;
    const m = RANGE_RE.exec(head);
    passages.push({ id: passages.length, bi: sg.bi, y0: tailTop, y1: sg.y1, sec: b.sec, range: m ? [+m[1], +m[2]] : null, owner: +nStr });
    sg.y1 = tailTop;
  });
  const qOrder = Object.keys(segs).map(Number).sort((x, y) => x - y).map((n) => ({ n, bi: segs[n][0].bi, y0: segs[n][0].y0, sec: blocks[segs[n][0].bi].sec }));
  passages.sort((x, y) => x.bi - y.bi || x.y0 - y.y0);
  passages.forEach((ps, k) => {
    const next = qOrder.find((q) => q.bi > ps.bi || (q.bi === ps.bi && q.y0 >= ps.y0 - 1));
    if (!next) { ps.qs = []; return; }
    let lo = next.n, hi;
    if (ps.range) { lo = ps.range[0]; hi = ps.range[1]; }
    else {                                                              // until the next passage or the end of the section
      const np = passages[k + 1], npNext = np && qOrder.find((q) => q.bi > np.bi || (q.bi === np.bi && q.y0 >= np.y0 - 1));
      hi = Math.max(...qOrder.filter((q) => q.sec === next.sec && (!npNext || q.n < npNext.n)).map((q) => q.n), next.n);
    }
    ps.qs = qOrder.filter((q) => q.n >= lo && q.n <= hi).map((q) => q.n);
  });
  const passageOf = {};
  passages.forEach((ps) => ps.qs.forEach((n) => (passageOf[n] ||= []).push(ps)));

  window.__dbg = { blocks, segs, passages };           // lets a test check that no text on a page was left out of every crop
  // pass 2: render each needed page once and cut the slices
  const byBlock = {};
  Object.entries(segs).forEach(([n, arr]) => arr.forEach((sg) => (byBlock[sg.bi] ||= []).push({ n: +n, ...sg })));
  passages.forEach((ps) => (byBlock[ps.bi] ||= []).push({ n: 'P' + ps.id, bi: ps.bi, y0: ps.y0, y1: ps.y1, first: false }));
  const pagesNeeded = [...new Set(Object.keys(byBlock).map((bi) => blocks[bi].p))].sort((a, b) => a - b);
  const parts = {};
  const cv = document.createElement('canvas'); const ctx = cv.getContext('2d', { willReadFrequently: true });
  let done = 0;
  for (const p of pagesNeeded) {
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: SCALE });
    cv.width = vp.width; cv.height = vp.height;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const full = ctx.getImageData(0, 0, cv.width, cv.height); removeRules(full); ctx.putImageData(full, 0, 0);
    for (const bi of Object.keys(byBlock).filter((k) => blocks[k].p === p)) {
      const b = blocks[bi];
      for (const sg of byBlock[bi]) {
        const wipes = sg.first ? aboveItems(b, sg.f).filter((i) => i.bot + 3 > sg.y0 && i.top - 1 < sg.y1).map((i) => ({
          x0: (i.x - 2 - b.left) * SCALE, x1: (i.x + i.w + 2 - b.left) * SCALE, y0: (i.top - 1 - sg.y0) * SCALE, y1: (i.bot + 3 - sg.y0) * SCALE })) : [];
        b.marks.filter((i) => i.bot + 3 > sg.y0 && i.top - 1 < sg.y1).forEach((i) => wipes.push({
          x0: (i.x - 2 - b.left) * SCALE, x1: (i.x + i.w + 2 - b.left) * SCALE, y0: (i.top - 1 - sg.y0) * SCALE, y1: (i.bot + 3 - sg.y0) * SCALE }));
        b.spans.filter((i) => i.bot + 3 > sg.y0 && i.top - 1 < sg.y1).forEach((i) => wipes.push({
          x0: (i.x - 2 - b.left) * SCALE, x1: (i.x + i.w + 2 - b.left) * SCALE, y0: (i.top - 1 - sg.y0) * SCALE, y1: (i.bot + 3 - sg.y0) * SCALE }));
        const part = invertRegion(ctx, b.left * SCALE, sg.y0 * SCALE, (b.right - b.left) * SCALE, (sg.y1 - sg.y0) * SCALE, !sg.first || wipes.length > 0, wipes);
        if (part) (parts[sg.n] ||= []).push({ bi: +bi, y0: sg.y0, part });
      }
    }
    page.cleanup();
    done++; onProg(done / pagesNeeded.length);
    await new Promise((r) => setTimeout(r));
  }
  for (const n of Object.keys(parts)) {
    if (n[0] === 'P') continue;
    const mine = parts[n].concat(...(passageOf[n] || []).map((ps) => parts['P' + ps.id] || []));   // shared passage first, then the question itself
    crops[n] = stitchTrim(mine.sort((a, b) => a.bi - b.bi || a.y0 - b.y0).map((x) => x.part));
  }
  cropsReady = true;
}

// cut a region, turn black-on-white into white-on-black, drop faint grey watermark noise
// (but keep coloured figure parts), and cut empty rows at the bottom (and at the top for continuation pieces)
function invertRegion(ctx, sx, sy, sw, sh, trimTop, wipes = []) {
  sx = Math.max(0, Math.round(sx)); sy = Math.max(0, Math.round(sy)); sw = Math.min(Math.round(sw), ctx.canvas.width - sx);
  sh = Math.max(1, Math.min(Math.round(sh), ctx.canvas.height - sy));
  const img = ctx.getImageData(sx, sy, sw, sh); const d = img.data;
  wipes.forEach((r) => {                              // erase heading-like lines that belong above this question
    for (let y = Math.max(0, Math.floor(r.y0)); y < Math.min(sh, Math.ceil(r.y1)); y++)
      for (let x = Math.max(0, Math.floor(r.x0)); x < Math.min(sw, Math.ceil(r.x1)); x++) { const k = (y * sw + x) * 4; d[k] = d[k + 1] = d[k + 2] = 255; }
  });
  let minY = sh, maxY = -1;
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    const i = (y * sw + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
    const lum = (r * 0.299 + g * 0.587 + b * 0.114) | 0;
    let v = 255 - lum;
    if (Math.max(r, g, b) - Math.min(r, g, b) > 28) v = Math.max(v, 130);   // coloured figure part: keep it visible
    else if (v < 55) v = 0;                                                  // grey watermark / background noise
    d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
    if (v > 60) { if (y < minY) minY = y; if (y > maxY) maxY = y; }
  }
  if (maxY < 0) return null;                         // nothing but blank space
  const y0 = trimTop ? Math.max(0, minY - 4) : 0, y1 = Math.min(sh, maxY + 9);
  const tmp = document.createElement('canvas'); tmp.width = sw; tmp.height = sh;
  tmp.getContext('2d').putImageData(img, 0, 0);
  const out = document.createElement('canvas'); out.width = sw; out.height = y1 - y0;
  out.getContext('2d').drawImage(tmp, 0, y0, sw, y1 - y0, 0, 0, sw, y1 - y0);
  return out;
}

// stack the pieces of one question top-to-bottom, then trim empty space left and right
function stitchTrim(canvases) {
  const GAP = 20;                                   // breathing space between pieces so one never touches the next
  const w = Math.max(...canvases.map((c) => c.width)), h = canvases.reduce((a, c) => a + c.height, 0) + GAP * (canvases.length - 1);
  const all = document.createElement('canvas'); all.width = w; all.height = h;
  const g = all.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
  let y = 0; canvases.forEach((c) => { g.drawImage(c, 0, y); y += c.height + GAP; });
  const d = g.getImageData(0, 0, w, h).data;
  let minX = w, maxX = -1;
  for (let yy = 0; yy < h; yy++) for (let x = 0; x < w; x++) if (d[(yy * w + x) * 4] > 60) { if (x < minX) minX = x; if (x > maxX) maxX = x; }
  if (maxX < 0) { minX = 0; maxX = w - 1; }
  const cx0 = Math.max(0, minX - 6), cx1 = Math.min(w, maxX + 7);
  const out = document.createElement('canvas'); out.width = cx1 - cx0; out.height = h;
  out.getContext('2d').drawImage(all, cx0, 0, cx1 - cx0, h, 0, 0, cx1 - cx0, h);
  return { url: out.toDataURL('image/png'), w: out.width, h: out.height };
}

// ---------- PPT ----------

// ---------- cover helpers (batch code + faculty name) ----------
const _mc = document.createElement('canvas').getContext('2d');
function fitPt(text, basePt, maxWpt) {          // shrink font so text fits maxWpt
  let f = basePt;
  while (f > 8) { _mc.font = `bold ${f}px Arial, Helvetica, sans-serif`; if (_mc.measureText(text).width <= maxWpt) break; f -= 1; }
  return f;
}
const COVER = { batch: { x: 436, y: 86, w: 304, h: 40 }, pill: { x: 662, y: 463, w: 293, h: 58 } };  // pt on the 960x540 slide
function namePillCanvas() {
  const S = 4, w = COVER.pill.w * S, h = COVER.pill.h * S, r = h / 2, b = 3 * S / 2;
  const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d');
  x.beginPath(); x.moveTo(r, b); x.lineTo(w - r, b); x.arc(w - r, h / 2, r - b, -Math.PI / 2, Math.PI / 2); x.lineTo(r, h - b); x.arc(r, h / 2, r - b, Math.PI / 2, Math.PI * 1.5); x.closePath();
  x.fillStyle = '#e5611b'; x.fill(); x.lineWidth = b * 1.3; x.strokeStyle = '#ffffff'; x.stroke();
  return c;
}

// question placement on the 960x540pt slide: as large as fits, centred horizontally
function qLayout(c) {
  const wpt = c.w / SCALE, hpt = c.h / SCALE;
  const sc = Math.min(3.5, 910 / wpt, 448 / hpt);
  const w = wpt * sc, h = hpt * sc;
  return { x: (960 - w) / 2, y: 76, w, h };
}
const A = (n) => `assets/${n}`;
async function asDataUrl(path) {
  const buf = new Uint8Array(await (await fetch(path)).arrayBuffer());   // no Blob/FileReader: those can fail on phones
  let bin = '';
  for (let k = 0; k < buf.length; k += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(k, k + 0x8000));
  return `data:${/\.png$/i.test(path) ? 'image/png' : 'image/jpeg'};base64,${btoa(bin)}`;
}
const pt = (v) => v / 72;                // pt -> inches

// One file can hold several subjects: parts = [{subject, from, to, chapter}]. Every subject gets its own cover,
// goal slide and question slides; the closing slides (homework, next lecture, thanks ...) come once at the end.
const safeName = (t) => t.replace(/[^\w\-]+/g, '_');
const deckBase = (parts, test) => `${parts.map((p) => p.subject).join('-')}_${safeName(test || 'Test').slice(0, 80)}_Discussion`;
const END_SLIDES = ['homework', 'next', 'road', 'books', 'thanks'];

async function buildPptxBlob(parts, test) {
  const P = new PptxGenJS();
  P.defineLayout({ name: 'W', width: 960 / 72, height: 540 / 72 }); P.layout = 'W';
  const full = (key) => { const s = P.addSlide(); s.background = { color: '000000' }; s.addImage({ data: assets[key], x: 0, y: 0, w: 960 / 72, h: 540 / 72 }); return s; };
  const px = (v) => v / 1.3896;          // cover coords (1334px wide) -> pt
  const batch = $('batch').value.trim(), faculty = $('faculty').value.trim();
  for (const part of parts) {
    let s = full('cover');
    s.addText(part.subject, { x: pt(px(545)), y: pt(px(215)), w: pt(px(200)), h: pt(px(60)), align: 'center', valign: 'middle', fontFace: 'Arial', bold: true, fontSize: 30, color: 'FFFFFF' });
    s.addText([{ text: part.chapter || '', options: { fontSize: 22, color: 'FFFFFF', bold: true, breakLine: true } }, { text: test || '', options: { fontSize: 15, color: 'FFFF50', bold: true } }],
      { x: pt(px(40)), y: pt(px(342)), w: pt(px(850)), h: pt(px(120)), align: 'center', valign: 'middle', fontFace: 'Arial' });
    if (batch) s.addText(batch, { x: pt(COVER.batch.x), y: pt(COVER.batch.y), w: pt(COVER.batch.w), h: pt(COVER.batch.h), align: 'center', valign: 'middle', fontFace: 'Arial', bold: true, fontSize: fitPt(batch, 30, COVER.batch.w - 10), color: 'FFFFFF', margin: 0 });
    if (faculty) {
      const P0 = COVER.pill, txt = 'By – ' + faculty;
      s.addImage({ data: namePillCanvas().toDataURL('image/png'), x: pt(P0.x), y: pt(P0.y), w: pt(P0.w), h: pt(P0.h) });
      s.addText(txt, { x: pt(P0.x), y: pt(P0.y), w: pt(P0.w), h: pt(P0.h), align: 'center', valign: 'middle', fontFace: 'Arial', bold: true, fontSize: fitPt(txt, 24, P0.w - 40), color: 'FFFFFF', margin: 0 });
    }
    full('goal');
    for (let n = part.from; n <= part.to; n++) {
      const c = crops[n]; if (!c) continue;
      s = P.addSlide(); s.background = { color: '000000' };
      s.addImage({ data: assets.pill, x: pt(25), y: pt(10), h: pt(46), w: pt(46 * 590 / 157) });
      s.addImage({ data: assets.logo, x: pt(895), y: pt(8), h: pt(54), w: pt(54 * 160 / 150) });
      const L = qLayout(c);
      s.addImage({ data: c.url, x: pt(L.x), y: pt(L.y), w: pt(L.w), h: pt(L.h) });
    }
  }
  END_SLIDES.forEach(full);
  return await P.write({ outputType: 'blob' });
}

// ---------- PDF (same slides, drawn on canvas, embedded as JPEG pages) ----------
const loadImg = (url) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
const toJpeg = async (cv) => {            // toDataURL, not toBlob: reading a canvas Blob back can fail on phones under memory pressure
  const d = cv.toDataURL('image/jpeg', 0.9), bin = atob(d.slice(d.indexOf(',') + 1)), u = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) u[k] = bin.charCodeAt(k);
  return u;
};
let tmplImgs = null;                       // decoded template images, shared by every subject

function wrapLines(ctx, text, maxW) {
  const out = []; let line = '';
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    const t = line ? line + ' ' + w : w;
    if (line && ctx.measureText(t).width > maxW) { out.push(line); line = w; } else line = t;
  }
  if (line) out.push(line);
  return out;
}

async function buildPdfBlob(parts, test) {
  const W = 1920, H = 1080, K = 2;               // 1 pt on the 960x540 slide = 2 px here
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  if (!tmplImgs) { tmplImgs = {}; for (const k of Object.keys(assets)) tmplImgs[k] = await loadImg(assets[k]); }
  const im = tmplImgs;
  const pages = [];
  const full = async (key) => { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); ctx.drawImage(im[key], 0, 0, W, H); pages.push(await toJpeg(cv)); };
  const batch = $('batch').value.trim(), faculty = $('faculty').value.trim();

  for (const part of parts) {
    // cover
    ctx.drawImage(im.cover, 0, 0, W, H);
    const cx = (v) => v * W / 1334;                 // cover coordinates (1334px wide) -> canvas px
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff';
    ctx.font = 'bold 60px Arial, Helvetica, sans-serif';
    ctx.fillText(part.subject, cx(545 + 100), cx(215 + 30));
    const bx = cx(40 + 425), bw = cx(850), by = cx(342), bh = cx(120);
    ctx.font = 'bold 44px Arial, Helvetica, sans-serif';
    const cl = wrapLines(ctx, part.chapter || '', bw);
    ctx.font = 'bold 30px Arial, Helvetica, sans-serif';
    const tl = wrapLines(ctx, test || '', bw);
    const lh1 = 52, lh2 = 36, total = cl.length * lh1 + tl.length * lh2;
    let y = by + bh / 2 - total / 2;
    ctx.font = 'bold 44px Arial, Helvetica, sans-serif'; ctx.fillStyle = '#fff';
    cl.forEach((l) => { ctx.fillText(l, bx, y + lh1 / 2); y += lh1; });
    ctx.font = 'bold 30px Arial, Helvetica, sans-serif'; ctx.fillStyle = '#ffff50';
    tl.forEach((l) => { ctx.fillText(l, bx, y + lh2 / 2); y += lh2; });
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    if (batch) { ctx.font = `bold ${fitPt(batch, 30, COVER.batch.w - 10) * K}px Arial, Helvetica, sans-serif`; ctx.fillText(batch, (COVER.batch.x + COVER.batch.w / 2) * K, (COVER.batch.y + COVER.batch.h / 2) * K); }
    if (faculty) {
      const P0 = COVER.pill, txt = 'By – ' + faculty;
      ctx.drawImage(namePillCanvas(), P0.x * K, P0.y * K, P0.w * K, P0.h * K);
      ctx.font = `bold ${fitPt(txt, 24, P0.w - 40) * K}px Arial, Helvetica, sans-serif`; ctx.fillStyle = '#fff';
      ctx.fillText(txt, (P0.x + P0.w / 2) * K, (P0.y + P0.h / 2) * K);
    }
    pages.push(await toJpeg(cv));

    await full('goal');
    for (let n = part.from; n <= part.to; n++) {
      const c = crops[n]; if (!c) continue;
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
      ctx.drawImage(im.pill, 25 * K, 10 * K, 46 * 590 / 157 * K, 46 * K);
      ctx.drawImage(im.logo, 895 * K, 8 * K, 54 * 160 / 150 * K, 54 * K);
      const L = qLayout(c);
      ctx.drawImage(await loadImg(c.url), L.x * K, L.y * K, L.w * K, L.h * K);
      pages.push(await toJpeg(cv));
    }
  }
  for (const k of END_SLIDES) await full(k);

  // minimal PDF writer: one full-bleed JPEG per 960x540pt page
  const enc = new TextEncoder(); const chunks = []; const offs = []; let len = 0;
  const push = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; chunks.push(b); len += b.length; };
  const begin = (id) => { offs[id] = len; push(`${id} 0 obj\n`); };
  const n = pages.length;
  push('%PDF-1.4\n');
  begin(1); push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  begin(2); push(`<< /Type /Pages /Count ${n} /Kids [${pages.map((_, i) => `${3 + 3 * i} 0 R`).join(' ')}] >>\nendobj\n`);
  pages.forEach((jpg, i) => {
    begin(3 + 3 * i); push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 960 540] /Resources << /XObject << /Im0 ${5 + 3 * i} 0 R >> >> /Contents ${4 + 3 * i} 0 R >>\nendobj\n`);
    const cs = 'q 960 0 0 540 0 0 cm /Im0 Do Q';
    begin(4 + 3 * i); push(`<< /Length ${cs.length} >>\nstream\n${cs}\nendstream\nendobj\n`);
    begin(5 + 3 * i); push(`<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`); push(jpg); push('\nendstream\nendobj\n');
  });
  const count = 3 + 3 * n, xref = len;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let id = 1; id < count; id++) push(String(offs[id]).padStart(10, '0') + ' 00000 n \n');
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  cv.width = cv.height = 0;                // hand the canvas memory back
  return new Blob(chunks, { type: 'application/pdf' });
}

// ---------- PNG images: every question as its own PNG, bundled in one ZIP (a phone cannot take 180 downloads) ----------
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (u8) => { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const dataUrlBytes = (d) => { const bin = atob(d.slice(d.indexOf(',') + 1)), u = new Uint8Array(bin.length); for (let k = 0; k < bin.length; k++) u[k] = bin.charCodeAt(k); return u; };

function zipStore(files) {                 // files: [{name, data: Uint8Array}] -> Blob (plain "stored" zip, opens everywhere)
  const enc = new TextEncoder(), chunks = [], central = []; let offset = 0;
  const now = new Date(), dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1), dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    chunks.push(new Uint8Array(lh.buffer), name, f.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + size;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}

async function buildPngZip(parts) {
  const files = []; const multi = parts.length > 1;
  for (const part of parts) {
    for (let n = part.from; n <= part.to; n++) {
      const c = crops[n]; if (!c) continue;
      files.push({ name: `${multi ? part.subject + '/' : ''}Q${String(n).padStart(3, '0')}.png`, data: dataUrlBytes(c.url) });
    }
  }
  if (!files.length) throw new Error('no questions in the chosen range');
  return zipStore(files);
}

// Downloads: a phone shows a download prompt per file and cancels the first when a second starts on its own.
// So a single file downloads straight away; several files are offered as buttons you tap one after another.
const results = $('results');
function clearResults() { results.querySelectorAll('a').forEach((a) => URL.revokeObjectURL(a.href)); results.textContent = ''; }
function offerFile(name, blob, autoStart) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.className = 'dl';
  a.textContent = `Download ${name}  (${(blob.size / 1048576).toFixed(1)} MB)`;
  results.appendChild(a);
  if (autoStart) a.click();
}

let assets = null;
$('go').onclick = async () => {
  const rows = SUBJECTS.map((s) => ({
    s, on: q(`.ck[data-s=${s}]`)[0].checked,
    from: +q(`.from[data-s=${s}]`)[0].value, to: +q(`.to[data-s=${s}]`)[0].value,
    chap: q(`.chap[data-s=${s}]`)[0].value.trim(),
  })).filter((r) => r.on && r.from && r.to && r.to >= r.from);
  if (!rows.length) { setStatus('Select at least one subject (with a question range).', 'warn'); return; }
  const fmt = document.querySelector('input[name=fmt]:checked').value;
  const label = { ppt: 'PPT', pdf: 'PDF', both: 'PPT and PDF', png: 'question images' }[fmt];
  $('go').disabled = true;
  try {
    if (!assets) {
      setStatus('Loading template...');
      assets = {};
      for (const [k, f] of Object.entries({ cover: 'cover.jpg', goal: 'goal.jpg', homework: 'homework.jpg', next: 'next.jpg', road: 'road.jpg', books: 'books.jpg', thanks: 'thanks.jpg', pill: 'pill.png', logo: 'logo.png' })) assets[k] = await asDataUrl(A(f));
    }
    if (!cropsReady) {
      setStatus('Cropping questions...');
      await buildCrops((p) => setBar(0.5 + p * 0.4));
    }
    const test = $('test').value.trim();
    const combine = $('combine').checked;
    // one group = one set of files. All ticked subjects together when "combine" is on, otherwise one group per subject.
    const toPart = (r) => ({ subject: r.s, from: r.from, to: Math.min(r.to, found.length), chapter: r.chap });
    const groups = combine && rows.length > 1 ? [rows.map(toPart)] : rows.map((r) => [toPart(r)]);
    const wantPpt = fmt === 'ppt' || fmt === 'both', wantPdf = fmt === 'pdf' || fmt === 'both', wantPng = fmt === 'png';
    const totalFiles = groups.length * (wantPpt + wantPdf + wantPng);
    clearResults();
    let i = 0, made = 0; const failed = [];
    for (const parts of groups) {
      const name = parts.map((p) => p.subject).join(' + ');
      setStatus(`Building ${name} (${label})...`); setBar(0.9 + 0.1 * (i / groups.length));
      for (let tries = 1; ; tries++) {
        try {
          const base = deckBase(parts, test);
          if (wantPpt) { offerFile(`${base}.pptx`, await buildPptxBlob(parts, test), totalFiles === 1); made++; }
          if (wantPdf) { offerFile(`${base}.pdf`, await buildPdfBlob(parts, test), totalFiles === 1); made++; }
          if (wantPng) { const zb = await buildPngZip(parts); offerFile(`${parts.map((p) => p.subject).join('-')}_${safeName(test || 'Test').slice(0, 80)}_Question_Images.zip`, zb, totalFiles === 1); made++; }
          break;
        } catch (e) {
          console.error(e);
          if (tries >= 2) { failed.push(`${name} (${e.message})`); break; }
          setStatus(`${name} hit a problem (${e.message}). Trying once more...`, 'warn');
          await new Promise((res) => setTimeout(res, 1200));   // give a phone's memory a moment to recover
        }
      }
      await new Promise((res) => setTimeout(res, 400));
      i++;
    }
    setBar(1);
    if (!failed.length) setStatus(made === 1 ? 'Done! Your file is downloading. If it does not start, tap the button below.' : `Done! ${made} files are ready. Tap each button below to download it.`);
    else setStatus(`${made ? `${made} file(s) ready, but` : 'Nothing was created:'} these failed: ${failed.join('; ')}.\nTry again for fewer subjects at a time, or close other tabs/apps first.`, 'err');
  } catch (e) { console.error(e); setStatus('Error: ' + e.message, 'err'); }
  $('go').disabled = false;
};
window.__app = { get found() { return found; }, get crops() { return crops; } };
