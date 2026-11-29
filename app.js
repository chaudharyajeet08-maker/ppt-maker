import * as pdfjs from './vendor/pdf.min.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';

const SUBJECTS = ['Physics', 'Chemistry', 'Botany', 'Zoology', 'Maths'];
const SCALE = 4;            // render scale (~290 dpi)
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
  setStatus('Paper scan ho raha hai...');
  setBar(0);
  try {
    const buf = await file.arrayBuffer();
    pdf = await pdfjs.getDocument({ data: buf }).promise;
    found = await scanQuestions(pdf);
    if (!found.length) { setStatus('Is PDF me questions detect nahi hue. 2-column numbered paper chahiye ("1.", "2." ...).', 'err'); return; }
    autoRanges(found.length);
    const stop = found.length + 1;
    setStatus(`${found.length} questions mile (${pdf.numPages} pages).` + (found.length < 20 ? `\nQ${stop} nahi mila, scan yahin ruka. Check kar lena.` : ''), found.length < 20 ? 'warn' : '');
    $('go').disabled = false;
    if (!$('test').value) $('test').value = file.name.replace(/\.pdf$/i, '').replace(/^[0-9a-f]{8}-/, '').replace(/_/g, ' ').slice(0, 90);
    $('bar').style.display = 'none';
  } catch (e) { console.error(e); setStatus('PDF padh nahi paaye: ' + e.message, 'err'); }
}

async function scanQuestions(pdf) {
  let expected = 1; const out = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    setBar(p / pdf.numPages * 0.5);
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 }); const W = vp.width, H = vp.height;
    const tc = await page.getTextContent();
    const cands = [];
    const its = tc.items.filter((it) => it.str !== '').map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: it.height || 10 }));
    for (const col of [0, 1]) {
      const inCol = its.filter((it) => (col === 0 ? it.x < W * 0.5 : it.x >= W * 0.5));
      const lines = {};
      inCol.forEach((it) => { const k = Math.round(it.y / 2); (lines[k] ||= []).push(it); });
      for (const arr of Object.values(lines)) {
        arr.sort((a, b) => a.x - b.x);
        const first = arr[0];
        const okX = col === 0 ? first.x >= W * 0.02 && first.x <= W * 0.10 : first.x >= W * 0.49 && first.x <= W * 0.58;
        if (!okX) continue;
        let joined = '';
        for (let k = 0; k < Math.min(4, arr.length); k++) {
          if (k > 0 && arr[k].x - (arr[k - 1].x + arr[k - 1].w) > 4) break;
          joined += arr[k].str;
          const m = /^\s*(\d{1,3})\.(?:\s|$)/.exec(joined);
          if (m) { cands.push({ n: +m[1], col, top: H - first.y - first.h, page: p }); break; }
        }
      }
    }
    cands.sort((a, b) => a.col - b.col || a.top - b.top);
    for (const c of cands) {
      if (c.n === 1 && expected > 1 && out.length < 30) { out.length = 0; expected = 1; } // instructions page restart
      if (c.n === expected) { out.push(c); expected++; }
    }
    page.cleanup();
  }
  return out;
}

// ---------- Crop ----------
async function buildCrops(onProg) {
  const byPage = {};
  found.forEach((f) => (byPage[f.page] ||= []).push(f));
  const pages = Object.keys(byPage).map(Number).sort((a, b) => a - b);
  const cv = document.createElement('canvas'); const ctx = cv.getContext('2d', { willReadFrequently: true });
  let done = 0;
  for (const p of pages) {
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: SCALE });
    const W = vp.width / SCALE, H = vp.height / SCALE;
    cv.width = vp.width; cv.height = vp.height;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const tc = await page.getTextContent();
    const items = tc.items.filter((it) => it.str.trim() && !/^[■\s]+$/.test(it.str) && !/SPACE FOR ROUGH/i.test(it.str))
      .map((it) => ({ x: it.transform[4], top: H - it.transform[5] - (it.height || 10), bot: H - it.transform[5] + (it.height || 10) * 0.35 }));
    for (const col of [0, 1]) {
      const list = byPage[p].filter((f) => f.col === col).sort((a, b) => a.top - b.top);
      const x0 = (col === 0 ? 0.037 : 0.514) * W, x1 = (col === 0 ? 0.492 : 0.971) * W;
      list.forEach((f, i) => {
        const y0 = f.top - 4;
        let y1;
        if (i + 1 < list.length) y1 = list[i + 1].top - 4;
        else {
          const inCol = items.filter((it) => it.x >= x0 - 4 && it.x <= x1 && it.top >= f.top && it.bot < H - 14);
          y1 = Math.min(H - 14, Math.max(...inCol.map((it) => it.bot), f.top + 20) + 6);
        }
        crops[f.n] = invertTrim(ctx, x0 * SCALE, y0 * SCALE, (x1 - x0) * SCALE, (y1 - y0) * SCALE);
      });
    }
    page.cleanup();
    done++; onProg(done / pages.length);
    await new Promise((r) => setTimeout(r));
  }
  cropsReady = true;
}

function invertTrim(ctx, sx, sy, sw, sh) {
  sx = Math.round(sx); sy = Math.max(0, Math.round(sy)); sw = Math.round(sw); sh = Math.max(1, Math.round(sh));
  const img = ctx.getImageData(sx, sy, sw, sh); const d = img.data;
  let minX = sw, maxX = -1, maxY = -1;
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    const i = (y * sw + x) * 4;
    const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
    const v = 255 - g;
    d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
    if (v > 60) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y > maxY) maxY = y; }
  }
  if (maxX < 0) { minX = 0; maxX = sw - 1; maxY = sh - 1; }
  const cx0 = Math.max(0, minX - 6), cx1 = Math.min(sw, maxX + 7), cy1 = Math.min(sh, maxY + 9);
  const tmp = document.createElement('canvas'); tmp.width = sw; tmp.height = sh;
  tmp.getContext('2d').putImageData(img, 0, 0);
  const out = document.createElement('canvas'); out.width = cx1 - cx0; out.height = cy1;
  out.getContext('2d').drawImage(tmp, cx0, 0, cx1 - cx0, cy1, 0, 0, cx1 - cx0, cy1);
  return { url: out.toDataURL('image/png'), w: out.width, h: out.height };
}

// ---------- PPT ----------
const A = (n) => `assets/${n}`;
async function asDataUrl(path) {
  const b = await (await fetch(path)).blob();
  return await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
}
const pt = (v) => v / 72;                // pt -> inches

async function makePptx(subject, from, to, chapter, test, teacher) {
  const P = new PptxGenJS();
  P.defineLayout({ name: 'W', width: 960 / 72, height: 540 / 72 }); P.layout = 'W';
  const full = (key) => { const s = P.addSlide(); s.background = { color: '000000' }; s.addImage({ data: assets[key], x: 0, y: 0, w: 960 / 72, h: 540 / 72 }); return s; };
  const px = (v) => v / 1.3896;          // cover coords (1334px wide) -> pt
  // cover
  let s = full('cover');
  s.addText(subject, { x: pt(px(545)), y: pt(px(215)), w: pt(px(200)), h: pt(px(60)), align: 'center', valign: 'middle', fontFace: 'Arial', bold: true, fontSize: 30, color: 'FFFFFF' });
  s.addText([{ text: chapter || '', options: { fontSize: 22, color: 'FFFFFF', bold: true, breakLine: true } }, { text: test || '', options: { fontSize: 15, color: 'FFFF50', bold: true } }],
    { x: pt(px(40)), y: pt(px(342)), w: pt(px(850)), h: pt(px(120)), align: 'center', valign: 'middle', fontFace: 'Arial' });
  s.addText('By – ' + (teacher || ''), { x: pt(px(925)), y: pt(px(652)), w: pt(px(400)), h: pt(px(70)), align: 'center', valign: 'middle', fontFace: 'Arial', bold: true, fontSize: 26, color: 'FFFFFF' });
  full('goal');
  for (let n = from; n <= to; n++) {
    const c = crops[n]; if (!c) continue;
    s = P.addSlide(); s.background = { color: '000000' };
    s.addImage({ data: assets.pill, x: pt(25), y: pt(10), h: pt(46), w: pt(46 * 590 / 157) });
    s.addImage({ data: assets.logo, x: pt(895), y: pt(8), h: pt(54), w: pt(54 * 160 / 150) });
    const wpt = c.w / SCALE, hpt = c.h / SCALE;
    const sc = Math.min(2.4, 880 / wpt, 440 / hpt);
    s.addImage({ data: c.url, x: pt(40), y: pt(76), w: pt(wpt * sc), h: pt(hpt * sc) });
  }
  ['homework', 'next', 'road', 'books', 'thanks'].forEach(full);
  const safe = (t) => t.replace(/[^\w\-]+/g, '_');
  await P.writeFile({ fileName: `${subject}_${safe(test || 'Test').slice(0, 80)}_Discussion.pptx` });
}

let assets = null;
$('go').onclick = async () => {
  const rows = SUBJECTS.map((s) => ({
    s, on: q(`.ck[data-s=${s}]`)[0].checked,
    from: +q(`.from[data-s=${s}]`)[0].value, to: +q(`.to[data-s=${s}]`)[0].value,
    chap: q(`.chap[data-s=${s}]`)[0].value.trim(),
  })).filter((r) => r.on && r.from && r.to && r.to >= r.from);
  if (!rows.length) { setStatus('Kam se kam ek subject select karo (range ke saath).', 'warn'); return; }
  $('go').disabled = true;
  try {
    if (!assets) {
      setStatus('Template load ho raha hai...');
      assets = {};
      for (const [k, f] of Object.entries({ cover: 'cover.jpg', goal: 'goal.jpg', homework: 'homework.jpg', next: 'next.jpg', road: 'road.jpg', books: 'books.jpg', thanks: 'thanks.jpg', pill: 'pill.png', logo: 'logo.png' })) assets[k] = await asDataUrl(A(f));
    }
    if (!cropsReady) {
      setStatus('Questions crop ho rahe hain...');
      await buildCrops((p) => setBar(0.5 + p * 0.4));
    }
    let i = 0;
    for (const r of rows) {
      setStatus(`${r.s} ki PPT ban rahi hai...`); setBar(0.9 + 0.1 * (i / rows.length));
      await makePptx(r.s, r.from, Math.min(r.to, found.length), r.chap, $('test').value.trim(), $('teacher').value.trim());
      i++;
    }
    setBar(1); setStatus(`Ho gaya! ${rows.length} PPT download ho gayi.`);
  } catch (e) { console.error(e); setStatus('Error: ' + e.message, 'err'); }
  $('go').disabled = false;
};
window.__app = { get found() { return found; }, get crops() { return crops; } };
