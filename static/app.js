'use strict';
/* FlowGrid: FCS parsing, gating and drawing all happen here in the browser. */

const $ = s => document.querySelector(s);
const U = 20, PAD = 10, ML = 58, MR = 18, MT = 10, MB = 44, HEAD = 26;
const LN10 = Math.LN10, COF = 150;
// Log floors at 1 so non-positive events pile up on the axis, where a gate can still reach them.
const T = { lin: v => v, log: v => Math.log10(v > 1 ? v : 1), biex: v => Math.asinh(v / COF) / LN10 };
const INV = { lin: u => u, log: u => Math.pow(10, u), biex: u => COF * Math.sinh(u * LN10) };
const COLORS = ['#d1362b', '#1f77d0', '#1e9e58', '#b3579f', '#d98a14', '#0f9aa8', '#7a5cd6', '#6b7a1f'];

const S = { folders: [], collapsed: [], active: null, plots: [], gates: [], derived: [], kin: {}, hidePrefixes: [], prefixDeclined: [], treeGroupBy: '', nextPlot: 1, nextGate: 1 };
let tool = 'pointer', sel = null, focusId = null, draw = null, drag = null;   // sel is the selected gate object
let note = null;  // one-off message (e.g. Apply gating result) shown until the active sample changes
let applyMode = null;        // while choosing targets: {kind:'gates'|'param', src, checked:Set, name?, info?: Map(path -> reason or '')}
const samples = new Map();   // path -> {state:'loading'|'ok'|'error', ...}
let fileOrder = [];          // every file path, in tree order
const fileInfo = new Map();  // path -> {name, root}

async function api(url, opt) {
  const r = await fetch(url, opt);
  if (!r.ok) { let m = r.statusText; try { m = (await r.json()).error; } catch (e) {} throw new Error(m); }
  return r;
}

/* ---------------- FCS ---------------- */
function parseFCS(buf) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  const ascii = (a, b) => { let s = ''; for (let i = a; i < b; i++) s += String.fromCharCode(u8[i]); return s; };
  if (ascii(0, 3) !== 'FCS') throw new Error('Not an FCS file');
  const num = i => parseInt(ascii(10 + 8 * i, 18 + 8 * i), 10) || 0;
  const ts = num(0), te = num(1);
  let ds = num(2), de = num(3);
  const delim = u8[ts], toks = [];
  let cur = '';
  for (let i = ts + 1; i <= te; i++) {
    const c = u8[i];
    if (c === delim) {
      if (i + 1 <= te && u8[i + 1] === delim) { cur += String.fromCharCode(c); i++; }
      else { toks.push(cur); cur = ''; }
    } else cur += String.fromCharCode(c);
  }
  if (cur) toks.push(cur);
  const kv = {};
  for (let i = 0; i + 1 < toks.length; i += 2) kv[toks[i].trim().toUpperCase()] = toks[i + 1].trim();
  if (!ds) ds = parseInt(kv['$BEGINDATA'], 10) || 0;
  if (!de) de = parseInt(kv['$ENDDATA'], 10) || 0;
  const nPar = parseInt(kv['$PAR'], 10), type = (kv['$DATATYPE'] || 'F').toUpperCase();
  let n = parseInt(kv['$TOT'], 10);
  const little = !(kv['$BYTEORD'] || '1,2,3,4').startsWith('4');
  const params = [], bytes = [];
  for (let i = 1; i <= nPar; i++) {
    const name = kv['$P' + i + 'N'] || ('P' + i), label = kv['$P' + i + 'S'] || '';
    const e = (kv['$P' + i + 'E'] || '0,0').split(',').map(Number);
    params.push({ name, label: label && label !== name ? label : '', range: parseFloat(kv['$P' + i + 'R']) || 0, e });
    bytes.push((parseInt(kv['$P' + i + 'B'], 10) || 32) / 8);
  }
  const rowBytes = bytes.reduce((a, b) => a + b, 0);
  if (!(n >= 0)) n = Math.floor((de - ds + 1) / rowBytes);
  n = Math.max(0, Math.min(n, Math.floor((buf.byteLength - ds) / rowBytes)));
  const cols = params.map(() => new Float32Array(n));
  let off = ds;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < nPar; j++) {
      const b = bytes[j];
      let v;
      if (type === 'F') v = dv.getFloat32(off, little);
      else if (type === 'D') v = dv.getFloat64(off, little);
      else if (type === 'I') {
        v = b === 1 ? dv.getUint8(off) : b === 2 ? dv.getUint16(off, little) : dv.getUint32(off, little);
        const p = params[j];
        if (p.range > 0 && Number.isInteger(Math.log2(p.range))) v = v % p.range;
        if (p.e[0] > 0) v = Math.pow(10, p.e[0] * v / p.range) * (p.e[1] || 1);
      } else throw new Error('Unsupported $DATATYPE ' + type);
      cols[j][i] = v;
      off += b;
    }
  }
  const pidx = new Map();
  params.forEach((p, i) => pidx.set(p.name, i));
  return { n, params, cols, pidx, kv, tc: new Map(), masks: new Map(), counts: new Map() };
}

function sampleOf(path) {
  if (!path) return null;
  let s = samples.get(path);
  if (!s) {
    s = { state: 'loading', path };
    samples.set(path, s);
    api('/api/fcs?path=' + encodeURIComponent(path)).then(r => r.arrayBuffer()).then(buf => {
      Object.assign(s, parseFCS(buf), { state: 'ok' });
      syncDerived(s);
      evict();
      if (path === S.active && !S.plots.length) defaultPlots();
      refresh(true);
    }).catch(e => { s.state = 'error'; s.error = e.message; refresh(true); });
  }
  return s;
}
function evict() {
  if (samples.size <= 60) return;
  const keep = new Set([S.active, ...S.plots.map(p => p.sample)]);
  for (const k of samples.keys()) { if (samples.size <= 60) break; if (!keep.has(k)) samples.delete(k); }
}
const plotPath = p => p.sample || S.active;
// Text left out of displayed sample names (Tools > Hide name prefixes); files are never renamed.
const hidePre = name => { for (const p of S.hidePrefixes || []) if (p && name.startsWith(p) && name.length > p.length) name = name.slice(p.length); return name; };
const shortName = (name, dir) => { name = name.replace(/\.fcs$/i, ''); return hidePre(dir && name.startsWith(dir + '_') && name.length > dir.length + 1 ? name.slice(dir.length + 1) : name); };
const baseName = path => { const f = fileInfo.get(path); return f ? f.short : shortName(path.split('/').pop(), null); };
const paramText = pr => pr.label ? pr.label + ' (' + pr.name + ')' : pr.name;
const defaultScale = name => /^(fsc|ssc|time|event|imageflag)|-w$/i.test(name) ? 'lin' : 'log';
const scaleFor = (s, name) => { const i = s.pidx.get(name), q = i == null ? null : s.params[i]; return q && q.derived ? q.scale : defaultScale(name); };

// Derived parameters (ratios) often sit below 1, so their log scale floors at 1e-6 instead of 1.
const DLOG = v => Math.log10(v > 1e-6 ? v : 1e-6);
const fwd = (s, pi, sc) => sc === 'log' && s.params[pi] && s.params[pi].derived ? DLOG : T[sc];
function tcol(s, pi, sc) {
  if (sc === 'lin') return s.cols[pi];
  const k = pi + sc;
  let a = s.tc.get(k);
  if (!a) { const c = s.cols[pi], f = fwd(s, pi, sc); a = new Float32Array(s.n); for (let i = 0; i < s.n; i++) a[i] = f(c[i]); s.tc.set(k, a); }
  return a;
}

function autoRange(s, pi, sc) {
  const col = s.cols[pi], step = Math.max(1, Math.floor(s.n / 8000)), a = [];
  for (let i = 0; i < s.n; i += step) if (isFinite(col[i])) a.push(col[i]);
  a.sort((x, y) => x - y);
  if (!a.length) return sc === 'lin' ? [0, 1] : [0, 6];
  const q = f => a[Math.min(a.length - 1, Math.floor(f * a.length))], mn = a[0], mx = a[a.length - 1];
  if (sc === 'lin') {
    let lo = Math.min(0, q(0.005)), hi = q(0.999) * 1.08;
    if (/^(time|event)/i.test(s.params[pi].name)) { lo = mn; hi = mx; }
    if (!(hi > lo)) hi = lo + 1;
    return [lo, hi];
  }
  if (sc === 'log' && s.params[pi].derived) {
    const pos = a.filter(v => v > 1e-6);
    if (!pos.length) return [-1, 1];
    const lo = Math.floor(Math.log10(pos[Math.floor(pos.length * 0.002)])), hi = Math.log10(pos[pos.length - 1]) + 0.04;
    return [lo, Math.max(hi, lo + 1)];
  }
  if (sc === 'log') {
    const pos = a.filter(v => v >= 1);
    let lo = pos.length ? Math.max(0, Math.floor(Math.log10(pos[Math.floor(pos.length * 0.005)]))) : 0;
    let hi = mx > 1 ? Math.log10(mx) + 0.04 : lo + 1;
    if (hi < lo + 1) hi = lo + 1;
    return [lo, hi];
  }
  const lo = T.biex(Math.min(q(0.002), -100)), hi = T.biex(Math.max(mx, 1000)) * 1.03;
  return [lo, hi];
}

/* ---------------- derived parameters ---------------- */
// S.derived: [{sample, name, expr, scale}]. Like gates, each belongs to one FCS file.
// expr uses + - * / ( ), numbers and [parameter] references by $PnN name (labels are accepted
// while typing and rewritten to $PnN). The column is computed when the sample loads.
const derivedOf = path => S.derived.filter(d => d.sample === path);
function parseFormula(src, resolve) {
  const toks = [];
  for (let i = 0; i < src.length;) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '[') {
      const j = src.indexOf(']', i);
      if (j < 0) throw new Error('A "[" has no matching "]".');
      const nm = src.slice(i + 1, j).trim(), r = resolve(nm);
      if (!r) throw new Error('This sample has no parameter "' + nm + '".');
      toks.push({ t: 'p', v: r }); i = j + 1; continue;
    }
    const m = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(src.slice(i));
    if (m) { toks.push({ t: 'n', v: parseFloat(m[0]) }); i += m[0].length; continue; }
    if ('+-*/()'.includes(c)) { toks.push({ t: c }); i++; continue; }
    throw new Error('Unexpected "' + c + '". Put parameter names in square brackets, for example [BL1-A].');
  }
  if (!toks.length) throw new Error('Enter a formula.');
  let k = 0;
  const out = [], peek = () => toks[k] && toks[k].t, show = t => t.t === 'p' ? '[' + t.v + ']' : t.t === 'n' ? String(t.v) : t.t;
  const expr = () => { term(); while (peek() === '+' || peek() === '-') { const o = toks[k++].t; term(); out.push({ t: o }); } };
  const term = () => { unary(); while (peek() === '*' || peek() === '/') { const o = toks[k++].t; unary(); out.push({ t: o }); } };
  const unary = () => { if (peek() === '-') { k++; unary(); out.push({ t: 'neg' }); } else if (peek() === '+') { k++; unary(); } else atom(); };
  const atom = () => {
    const t = toks[k];
    if (!t) throw new Error('The formula ends too early.');
    if (t.t === 'n' || t.t === 'p') { k++; out.push(t); return; }
    if (t.t === '(') { k++; expr(); if (peek() !== ')') throw new Error('A "(" has no matching ")".'); k++; return; }
    throw new Error('Expected a number or [parameter] before "' + show(t) + '".');
  };
  expr();
  if (k < toks.length) throw new Error('Unexpected "' + show(toks[k]) + '".');
  return { rpn: out, refs: [...new Set(out.filter(t => t.t === 'p').map(t => t.v))] };
}
const OPS = { '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b };
function evalFormula(rpn, s) {
  const n = s.n, st = [], num = v => typeof v === 'number';
  for (const t of rpn) {
    if (t.t === 'n') st.push(t.v);
    else if (t.t === 'p') st.push(s.cols[s.pidx.get(t.v)]);
    else if (t.t === 'neg') { const a = st.pop(); if (num(a)) st.push(-a); else { const r = new Float32Array(n); for (let i = 0; i < n; i++) r[i] = -a[i]; st.push(r); } }
    else {
      const b = st.pop(), a = st.pop(), f = OPS[t.t];
      if (num(a) && num(b)) { st.push(f(a, b)); continue; }
      const r = new Float32Array(n);
      if (num(a)) for (let i = 0; i < n; i++) r[i] = f(a, b[i]);
      else if (num(b)) for (let i = 0; i < n; i++) r[i] = f(a[i], b);
      else for (let i = 0; i < n; i++) r[i] = f(a[i], b[i]);
      st.push(r);
    }
  }
  const v = st.pop();
  return num(v) ? new Float32Array(n).fill(v) : v;
}
// Rebuild a loaded sample's derived columns from S.derived. Clears its caches.
function syncDerived(s) {
  if (!s || s.state !== 'ok') return;
  if (s.nBase == null) s.nBase = s.params.length;
  s.params.length = s.nBase; s.cols.length = s.nBase;
  s.pidx = new Map(s.params.map((q, i) => [q.name, i]));
  s.tc.clear(); s.masks.clear(); s.counts.clear();
  s.derr = new Map();
  for (const d of derivedOf(s.path)) {
    try {
      if (s.pidx.has(d.name)) throw new Error('Its name is already used by another parameter.');
      const f = parseFormula(d.expr, nm => s.pidx.has(nm) ? nm : null);
      s.cols.push(evalFormula(f.rpn, s));
      s.params.push({ name: d.name, label: '', derived: true, expr: d.expr, scale: d.scale });
      s.pidx.set(d.name, s.params.length - 1);
    } catch (e) { s.derr.set(d.name, e.message); }
  }
}
function derivedChanged(path, names) {
  const s = samples.get(path);
  syncDerived(s);
  S.plots.forEach(p => { if (plotPath(p) === path) { if (names.includes(p.x)) p.xr = null; if (names.includes(p.y)) p.yr = null; } });
  headers(); refresh(true); save();
}

/* ---------------- gates ---------------- */
// Every gate belongs to one FCS file (g.sample). "Apply gating" copies keep the same id,
// so a plot showing population g3 finds each sample's own g3.
const gatesOf = path => S.gates.filter(g => g.sample === path);
const gate = (path, id) => id == null ? undefined : S.gates.find(g => g.sample === path && g.id === id);
function descendants(g) {
  const out = [g.id];
  for (let i = 0; i < out.length; i++) S.gates.forEach(x => { if (x.sample === g.sample && x.parent === out[i]) out.push(x.id); });
  return out;
}
function invalidate(g) {
  const ids = descendants(g), s = samples.get(g.sample);
  if (s && s.state === 'ok') ids.forEach(i => { s.masks.delete(i); s.counts.delete(i); });
  return ids;
}
function maskFor(s, id) {
  if (id == null) return null;
  let m = s.masks.get(id);
  if (m) return m;
  const g = gate(s.path, id);
  if (!g) return null;
  m = computeMask(s, g);
  let c = 0;
  for (let i = 0; i < m.length; i++) c += m[i];
  s.masks.set(id, m); s.counts.set(id, c);
  return m;
}
function countOf(s, id) {
  if (id == null || !gate(s.path, id)) return s.n;
  maskFor(s, id);
  return s.counts.get(id);
}
function computeMask(s, g, par = maskFor(s, g.parent)) {
  const n = s.n, m = new Uint8Array(n);
  const xi = s.pidx.get(g.x);
  if (xi == null) return m;
  const X = tcol(s, xi, g.xs), q = g.g;
  if (g.type === 'range') {
    const lo = Math.min(q.x0, q.x1), hi = Math.max(q.x0, q.x1);
    for (let i = 0; i < n; i++) if ((!par || par[i]) && X[i] >= lo && X[i] <= hi) m[i] = 1;
    return m;
  }
  const yi = s.pidx.get(g.y);
  if (yi == null) return m;
  const Y = tcol(s, yi, g.ys);
  if (g.type === 'rect') {
    const x0 = Math.min(q.x0, q.x1), x1 = Math.max(q.x0, q.x1), y0 = Math.min(q.y0, q.y1), y1 = Math.max(q.y0, q.y1);
    for (let i = 0; i < n; i++) if ((!par || par[i]) && X[i] >= x0 && X[i] <= x1 && Y[i] >= y0 && Y[i] <= y1) m[i] = 1;
  } else if (g.type === 'ellipse') {
    const ix = 1 / (q.rx || 1e-9), iy = 1 / (q.ry || 1e-9);
    for (let i = 0; i < n; i++) {
      if (par && !par[i]) continue;
      const a = (X[i] - q.cx) * ix, b = (Y[i] - q.cy) * iy;
      if (a * a + b * b <= 1) m[i] = 1;
    }
  } else {
    const pts = q.pts, k = pts.length;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [a, b] of pts) { if (a < x0) x0 = a; if (a > x1) x1 = a; if (b < y0) y0 = b; if (b > y1) y1 = b; }
    for (let i = 0; i < n; i++) {
      if (par && !par[i]) continue;
      const x = X[i], y = Y[i];
      if (x < x0 || x > x1 || y < y0 || y > y1) continue;
      let inside = false;
      for (let a = 0, b = k - 1; a < k; b = a++) {
        const ya = pts[a][1], yb = pts[b][1];
        if ((ya > y) !== (yb > y) && x < (pts[b][0] - pts[a][0]) * (y - ya) / (yb - ya) + pts[a][0]) inside = !inside;
      }
      if (inside) m[i] = 1;
    }
  }
  return m;
}
const shownGates = p => gatesOf(plotPath(p)).filter(g => (g.parent || null) === (p.pop || null) && g.x === p.x &&
  (p.y == null ? g.type === 'range' : g.type !== 'range' && g.y === p.y));

/* coordinate helpers: u = axis units of a plot, g = gate's own units, px = canvas pixels */
const cv = (v, from, to) => from === to ? v : T[to](INV[from](v));
function u2p(p, [a, b]) {
  const L = p.L;
  return [ML + (a - p.xr[0]) / (p.xr[1] - p.xr[0]) * L.pw, p.y == null ? MT + L.ph / 2 : MT + L.ph - (b - p.yr[0]) / (p.yr[1] - p.yr[0]) * L.ph];
}
function p2u(p, [x, y]) {
  const L = p.L;
  return [p.xr[0] + (x - ML) / L.pw * (p.xr[1] - p.xr[0]), p.y == null ? 0 : p.yr[0] + (MT + L.ph - y) / L.ph * (p.yr[1] - p.yr[0])];
}
const g2p = (g, p, [a, b]) => u2p(p, [cv(a, g.xs, p.xs), p.y == null ? 0 : cv(b, g.ys, p.ys)]);
function p2g(g, p, px) { const u = p2u(p, px); return [cv(u[0], p.xs, g.xs), p.y == null ? 0 : cv(u[1], p.ys, g.ys)]; }

function defPts(g) {
  const q = g.g;
  if (g.type === 'polygon') return q.pts.map(a => a.slice());
  if (g.type === 'rect') return [[q.x0, q.y0], [q.x1, q.y1]];
  if (g.type === 'ellipse') return [[q.cx, q.cy]];
  return [[q.x0, 0], [q.x1, 0]];
}
function setDef(g, a) {
  const q = g.g;
  if (g.type === 'polygon') q.pts = a;
  else if (g.type === 'rect') { [q.x0, q.y0] = a[0]; [q.x1, q.y1] = a[1]; }
  else if (g.type === 'ellipse') { [q.cx, q.cy] = a[0]; }
  else { q.x0 = a[0][0]; q.x1 = a[1][0]; }
}
function handles(g) {
  const q = g.g;
  if (g.type === 'polygon') return q.pts;
  if (g.type === 'rect') return [[q.x0, q.y0], [q.x1, q.y0], [q.x1, q.y1], [q.x0, q.y1]];
  if (g.type === 'ellipse') return [[q.cx + q.rx, q.cy], [q.cx - q.rx, q.cy], [q.cx, q.cy + q.ry], [q.cx, q.cy - q.ry]];
  return [[q.x0, 0], [q.x1, 0]];
}
function setHandle(g, i, [a, b]) {
  const q = g.g;
  if (g.type === 'polygon') q.pts[i] = [a, b];
  else if (g.type === 'rect') { if (i === 0 || i === 3) q.x0 = a; else q.x1 = a; if (i < 2) q.y0 = b; else q.y1 = b; }
  else if (g.type === 'ellipse') { if (i < 2) q.rx = Math.max(1e-6, Math.abs(a - q.cx)); else q.ry = Math.max(1e-6, Math.abs(b - q.cy)); }
  else if (i === 0) q.x0 = a; else q.x1 = a;
}
function outlinePx(g, p) {
  const q = g.g;
  let pts;
  if (g.type === 'polygon') pts = q.pts;
  else if (g.type === 'rect') pts = [[q.x0, q.y0], [q.x1, q.y0], [q.x1, q.y1], [q.x0, q.y1]];
  else { pts = []; for (let i = 0; i < 64; i++) { const t = i / 64 * 2 * Math.PI; pts.push([q.cx + q.rx * Math.cos(t), q.cy + q.ry * Math.sin(t)]); } }
  if (g.type !== 'ellipse' && (g.xs !== p.xs || g.ys !== p.ys)) {
    const d = [];
    pts.forEach((a, i) => { const b = pts[(i + 1) % pts.length]; for (let k = 0; k < 16; k++) d.push([a[0] + (b[0] - a[0]) * k / 16, a[1] + (b[1] - a[1]) * k / 16]); });
    pts = d;
  }
  return pts.map(a => g2p(g, p, a));
}
function inPoly(pts, x, y) {
  let c = false;
  for (let a = 0, b = pts.length - 1; a < pts.length; b = a++)
    if ((pts[a][1] > y) !== (pts[b][1] > y) && x < (pts[b][0] - pts[a][0]) * (y - pts[a][1]) / (pts[b][1] - pts[a][1]) + pts[a][0]) c = !c;
  return c;
}

function gateChanged(g) {
  const ids = new Set(invalidate(g));
  refresh(S.plots.filter(p => plotPath(p) === g.sample && ids.has(p.pop)).map(p => p.id));
  save();
}
function deleteGate(g) {
  const ids = new Set(invalidate(g));
  S.plots.forEach(p => { if (plotPath(p) === g.sample && ids.has(p.pop)) p.pop = g.parent || null; });
  S.gates = S.gates.filter(x => !(x.sample === g.sample && ids.has(x.id)));
  if (sel && sel.sample === g.sample && ids.has(sel.id)) sel = null;
  headers(); refresh(true); save();
}
// What merging src's gates into t would do. A target gate matches a source gate by id
// (earlier copies share ids), otherwise by name under the same (matched) parent.
// remap: target id -> source id for gates matched by name. extras: target gates with no match.
// changed: matched target gates that differ from their source gate (they get overwritten either way).
function mergePlan(src, t) {
  const from = gatesOf(src), have = gatesOf(t), haveIds = new Set(have.map(g => g.id));
  const remap = new Map(), matched = new Set(have.filter(h => from.some(g => g.id === h.id)).map(h => h.id));
  const mapped = id => id == null ? null : (remap.get(id) || id);
  const order = [];  // source gates, parents before children
  (function walk(par) { from.filter(g => (g.parent || null) === par).forEach(g => { order.push(g); walk(g.id); }); })(null);
  for (const g of order) {
    if (haveIds.has(g.id)) continue;
    const h = have.find(h => !matched.has(h.id) && h.name === g.name && mapped(h.parent) === (g.parent || null));
    if (h) { remap.set(h.id, g.id); matched.add(h.id); }
  }
  const sig = g => JSON.stringify([g.name, g.type, g.parent || null, g.x, g.y, g.xs, g.ys, g.g]);
  const changed = have.filter(h => matched.has(h.id)).filter(h => {
    const g = from.find(g => g.id === mapped(h.id));
    return sig(g) !== sig(Object.assign({}, h, { parent: mapped(h.parent) }));
  });
  return { remap, extras: have.filter(h => !matched.has(h.id)), changed, mapped };
}
// modes: Map(target path -> 'replace' | 'merge'). Targets not in the map are left alone.
function applyGating(src, modes) {
  const from = gatesOf(src), out = [];
  for (const [t, mode] of modes) {
    const copies = from.map(g => Object.assign(JSON.parse(JSON.stringify(g)), { sample: t }));
    if (mode === 'merge') {
      const { remap, extras, mapped } = mergePlan(src, t);
      extras.forEach(h => { h.parent = mapped(h.parent); });
      copies.push(...extras);
      S.plots.forEach(p => { if (plotPath(p) === t && remap.has(p.pop)) p.pop = remap.get(p.pop); });
    }
    out.push(...copies);
    const s = samples.get(t);
    if (s && s.state === 'ok') { s.masks.clear(); s.counts.clear(); }
  }
  S.gates = S.gates.filter(g => !modes.has(g.sample)).concat(out);
  if (sel && modes.has(sel.sample)) sel = null;
}
// Ask Replace / Merge / Skip for each target that would lose something: gates the source lacks,
// or shared gates that differ from the source's. Others merge silently (nothing of theirs is lost). Resolves to the modes map, or null if cancelled.
async function chooseModes(src, targets) {
  const modes = new Map(), ask = targets.filter(t => { const m = mergePlan(src, t); return m.extras.length || m.changed.length; });
  let all = null;
  for (const t of targets) {
    if (!ask.includes(t)) { modes.set(t, 'merge'); continue; }
    let m = all;
    if (!m) {
      const r = await askMode(src, t, mergePlan(src, t), ask.length - ask.indexOf(t) - 1);
      if (r.mode === 'cancel') return null;
      m = r.mode;
      if (r.rest) all = m;
    }
    if (m !== 'skip') modes.set(t, m);
  }
  return modes;
}
function askMode(src, t, plan, left) {
  const dlg = $('#applyDlg'), rest = $('#aRest'), S_ = baseName(src);
  const list = gs => { const n = gs.map(g => g.name); return n.length > 6 ? n.slice(0, 6).join(', ') + ' and ' + (n.length - 6) + ' more' : n.join(', '); };
  $('#aTitle').textContent = 'Apply gating to ' + baseName(t);
  const lines = [baseName(t) + ' already has gates.'];
  if (plan.changed.length) lines.push((plan.changed.length === 1 ? 'Its ' + list(plan.changed) + ' differs' : 'Its ' + list(plan.changed) + ' differ')
    + ' from ' + S_ + ' and will be overwritten with ' + S_ + "'s version by Replace or Merge.");
  lines.push(plan.extras.length ? 'It also has ' + (plan.extras.length === 1 ? 'a gate' : 'gates') + ' that ' + S_ + ' does not: ' + list(plan.extras) + '. Replace removes '
    + (plan.extras.length === 1 ? 'it' : 'them') + '; Merge keeps ' + (plan.extras.length === 1 ? 'it' : 'them') + '.'
    : 'It has no other gates, so Replace and Merge give the same result.');
  $('#aText').textContent = lines.join(' ');
  rest.checked = false;
  $('#aRestRow').hidden = !left;
  $('#aRestTxt').textContent = 'Do the same for the remaining ' + left + (left === 1 ? ' sample' : ' samples') + ' that already ' + (left === 1 ? 'has' : 'have') + ' gates';
  return new Promise(res => {
    // Esc arrives as 'cancel' (synchronous). Not 'close': that event is queued and would land on the next prompt.
    const done = mode => { dlg.close(); res({ mode, rest: rest.checked }); };
    dlg.querySelectorAll('[data-m]').forEach(b => b.onclick = () => done(b.dataset.m));
    dlg.oncancel = e => { e.preventDefault(); done('cancel'); };
    dlg.showModal();
  });
}

/* ---------------- drawing ---------------- */
const LUT = (() => {
  const stops = [[36, 52, 140], [38, 120, 214], [40, 190, 190], [120, 212, 90], [246, 224, 60], [245, 140, 42], [214, 38, 30]];
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255 * (stops.length - 1), k = Math.min(stops.length - 2, Math.floor(t)), f = t - k;
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = Math.round(stops[k][c] + (stops[k + 1][c] - stops[k][c]) * f);
  }
  return lut;
})();
const tmp = document.createElement('canvas');

// Three box-blur passes (running sums), close to a Gaussian of sigma ~ R.
function blur(src, w, h, R) {
  let a = Float32Array.from(src), b = new Float32Array(w * h);
  const inv = 1 / (2 * R + 1);
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < h; y++) {
      const o = y * w;
      let acc = 0;
      for (let x = 0; x <= R && x < w; x++) acc += a[o + x];
      for (let x = 0; x < w; x++) {
        b[o + x] = acc * inv;
        if (x + R + 1 < w) acc += a[o + x + R + 1];
        if (x - R >= 0) acc -= a[o + x - R];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = 0; y <= R && y < h; y++) acc += b[y * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = acc * inv;
        if (y + R + 1 < h) acc += b[(y + R + 1) * w + x];
        if (y - R >= 0) acc -= b[(y - R) * w + x];
      }
    }
  }
  return a;
}
function fmtLin(v) {
  const a = Math.abs(v), f = x => String(+x.toPrecision(3));
  if (a >= 1e6) return f(v / 1e6) + 'M';
  if (a >= 1e3) return f(v / 1e3) + 'K';
  return f(v);
}
function ticks(sc, lo, hi) {
  const major = [], minor = [];
  if (sc === 'lin') {
    const raw = (hi - lo) / 5, mag = Math.pow(10, Math.floor(Math.log10(raw))), r = raw / mag;
    const step = (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10) * mag;
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-6; v += step) major.push({ u: v, t: fmtLin(Math.abs(v) < step * 1e-6 ? 0 : v) });
  } else if (sc === 'log') {
    for (let k = Math.floor(lo); k <= Math.ceil(hi); k++) {
      if (k >= lo - 1e-9 && k <= hi + 1e-9) major.push({ u: k, e: k });
      for (let m = 2; m < 10; m++) { const u = k + Math.log10(m); if (u > lo && u < hi) minor.push(u); }
    }
  } else {
    const add = (v, lab) => { const u = T.biex(v); if (u >= lo - 1e-9 && u <= hi + 1e-9) major.push(Object.assign({ u }, lab)); };
    add(0, { t: '0' });
    for (let k = 3; k <= 8; k++) { add(Math.pow(10, k), { e: k }); add(-Math.pow(10, k), { e: k, neg: true }); }
    for (let k = 2; k <= 7; k++) for (let m = 2; m < 10; m++) for (const sg of [1, -1]) { const u = T.biex(sg * m * Math.pow(10, k)); if (u > lo && u < hi) minor.push(u); }
  }
  return { major, minor };
}
function tickLabel(ctx, tk, x, y, align) {
  ctx.font = '11px "Open Sans", system-ui, sans-serif';
  if (tk.t != null) { ctx.textAlign = align; ctx.fillText(tk.t, x, y); return; }
  const base = (tk.neg ? '−10' : '10'), ex = String(tk.e);
  const wb = ctx.measureText(base).width;
  ctx.font = '8.5px "Open Sans", system-ui, sans-serif';
  const we = ctx.measureText(ex).width, w = wb + we;
  const x0 = align === 'center' ? x - w / 2 : x - w;
  ctx.textAlign = 'left';
  ctx.fillText(ex, x0 + wb, y - 5);
  ctx.font = '11px "Open Sans", system-ui, sans-serif';
  ctx.fillText(base, x0, y);
}
function drawAxes(ctx, p, yTicks) {
  const { pw, ph } = p.L;
  ctx.strokeStyle = '#4b5663'; ctx.fillStyle = '#2b3540'; ctx.lineWidth = 1; ctx.textBaseline = 'middle';
  ctx.strokeRect(ML + .5, MT + .5, pw, ph);
  const tx = ticks(p.xs, p.xr[0], p.xr[1]);
  const X = u => Math.round(ML + (u - p.xr[0]) / (p.xr[1] - p.xr[0]) * pw) + .5;
  ctx.beginPath();
  tx.minor.forEach(u => { ctx.moveTo(X(u), MT + ph); ctx.lineTo(X(u), MT + ph + 3); });
  tx.major.forEach(tk => { ctx.moveTo(X(tk.u), MT + ph); ctx.lineTo(X(tk.u), MT + ph + 6); });
  ctx.stroke();
  let last = -1e9;
  tx.major.forEach(tk => { const x = X(tk.u); if (x - last < 34) return; last = x; tickLabel(ctx, tk, x, MT + ph + 15, 'center'); });
  const ty = yTicks || ticks(p.ys, p.yr[0], p.yr[1]), yr = yTicks ? [0, p.L.ymax] : p.yr;
  const Y = u => Math.round(MT + ph - (u - yr[0]) / (yr[1] - yr[0]) * ph) + .5;
  ctx.beginPath();
  ty.minor.forEach(u => { ctx.moveTo(ML, Y(u)); ctx.lineTo(ML - 3, Y(u)); });
  ty.major.forEach(tk => { ctx.moveTo(ML, Y(tk.u)); ctx.lineTo(ML - 6, Y(tk.u)); });
  ctx.stroke();
  last = 1e9;
  ty.major.forEach(tk => { const y = Y(tk.u); if (last - y < 14) return; last = y; tickLabel(ctx, tk, ML - 9, y, 'right'); });
}
function message(p, text) {
  const ctx = p.el.base.getContext('2d'), L = p.L;
  ctx.fillStyle = '#66727f'; ctx.font = '12px "Open Sans", system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(text, L.w / 2, L.h / 2);
  p.ok = false; p.el.n.textContent = '';
}

function renderBase(p) {
  const L = p.L, ctx = p.el.base.getContext('2d'), dpr = L.dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, L.w, L.h);
  const path = plotPath(p), s = sampleOf(path);
  sampleLabel(p);
  if (!s) return message(p, 'Select a sample in the tree');
  if (s.state === 'loading') return message(p, 'Loading…');
  if (s.state === 'error') return message(p, 'Could not read file: ' + s.error);
  const xi = s.pidx.get(p.x), yi = p.y == null ? null : s.pidx.get(p.y);
  axisButtons(p, s);
  if (p.pop && !gate(path, p.pop)) return message(p, 'This population is not gated in this sample. Use Apply gating.');
  if (xi == null || (p.y != null && yi == null)) { const nm = xi == null ? p.x : p.y; return message(p, 'This sample has no parameter ' + nm + (S.derived.some(d => d.name === nm) ? '. Apply it from the Parameters panel.' : '')); }
  if (!p.xr) p.xr = autoRange(s, xi, p.xs);
  if (p.y != null && !p.yr) p.yr = autoRange(s, yi, p.ys);
  const m = maskFor(s, p.pop), n = s.n, { pw, ph } = L;
  const X = tcol(s, xi, p.xs), xlo = p.xr[0];
  let shown = 0;
  if (p.y == null) {
    const nb = Math.max(16, Math.round(pw / 2)), h = new Float32Array(nb), sx = nb / (p.xr[1] - xlo);
    for (let i = 0; i < n; i++) {
      if (m && !m[i]) continue;
      let b = Math.floor((X[i] - xlo) * sx);
      if (!(b >= 0)) b = 0; else if (b >= nb) b = nb - 1;
      h[b]++; shown++;
    }
    const sm = new Float32Array(nb);
    let mx = 0;
    for (let i = 0; i < nb; i++) { sm[i] = (h[i] * 2 + (i ? h[i - 1] : h[i]) + (i < nb - 1 ? h[i + 1] : h[i])) / 4; if (sm[i] > mx) mx = sm[i]; }
    L.ymax = (mx || 1) * 1.1;
    ctx.beginPath(); ctx.moveTo(ML, MT + ph);
    for (let i = 0; i < nb; i++) { const y = MT + ph - sm[i] / L.ymax * ph; ctx.lineTo(ML + i / nb * pw, y); ctx.lineTo(ML + (i + 1) / nb * pw, y); }
    ctx.lineTo(ML + pw, MT + ph); ctx.closePath();
    ctx.fillStyle = '#b9d3ef'; ctx.fill(); ctx.strokeStyle = '#2f6fb5'; ctx.lineWidth = 1; ctx.stroke();
    drawAxes(ctx, p, ticks('lin', 0, L.ymax));
  } else {
    const Y = tcol(s, yi, p.ys), ylo = p.yr[0];
    // One bin per device pixel, so the plot is as sharp as the screen allows.
    const r = Math.max(1, Math.min(3, Math.round(dpr)));
    const bw = Math.max(1, Math.round(pw * r)), bh = Math.max(1, Math.round(ph * r));
    const cnt = new Float32Array(bw * bh), sx = bw / (p.xr[1] - xlo), sy = bh / (p.yr[1] - ylo);
    for (let i = 0; i < n; i++) {
      if (m && !m[i]) continue;
      let bx = Math.floor((X[i] - xlo) * sx), by = bh - 1 - Math.floor((Y[i] - ylo) * sy);
      if (!(bx >= 0)) bx = 0; else if (bx >= bw) bx = bw - 1;
      if (!(by >= 0)) by = 0; else if (by >= bh) by = bh - 1;
      cnt[by * bw + bx]++; shown++;
    }
    const d = blur(cnt, bw, bh, 2 * r);
    let dmax = 0;
    for (let i = 0; i < d.length; i++) if (cnt[i] && d[i] > dmax) dmax = d[i];
    const img = new ImageData(bw, bh), px = img.data, k = 255 / Math.log(1 + (dmax || 1));
    const dot = r > 1 ? r : 1;   // on high-density screens each event still covers about one CSS pixel
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const i = y * bw + x;
      if (!cnt[i]) continue;
      const c = Math.min(255, Math.round(Math.log(1 + d[i]) * k)) * 3;
      for (let dy = 0; dy < dot && y + dy < bh; dy++) for (let dx = 0; dx < dot && x + dx < bw; dx++) {
        const j = (i + dy * bw + dx) * 4;
        if (px[j + 3] && (dx || dy)) continue;
        px[j] = LUT[c]; px[j + 1] = LUT[c + 1]; px[j + 2] = LUT[c + 2]; px[j + 3] = 255;
      }
    }
    tmp.width = bw; tmp.height = bh;
    tmp.getContext('2d').putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tmp, 0, 0, bw, bh, ML, MT, pw, ph);
    drawAxes(ctx, p);
  }
  p.ok = true;
  p.el.n.textContent = shown.toLocaleString() + ' ev';
}

function renderOverlay(p) {
  const L = p.L, ctx = p.el.ov.getContext('2d');
  ctx.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
  ctx.clearRect(0, 0, L.w, L.h);
  p.labs = [];
  if (!p.ok) return;
  const s = samples.get(plotPath(p)), { pw, ph } = L;
  for (const g of shownGates(p)) {
    const on = g === sel;
    ctx.save();
    ctx.beginPath(); ctx.rect(ML, MT, pw + 1, ph + 1); ctx.clip();
    ctx.strokeStyle = g.color; ctx.lineWidth = on ? 2.5 : 1.5; ctx.fillStyle = g.color;
    let bx, by;
    if (g.type === 'range') {
      const a = g2p(g, p, [g.g.x0, 0])[0], b = g2p(g, p, [g.g.x1, 0])[0], y = MT + 22;
      ctx.globalAlpha = .08; ctx.fillRect(Math.min(a, b), MT, Math.abs(b - a), ph); ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.moveTo(a, MT); ctx.lineTo(a, MT + ph); ctx.moveTo(b, MT); ctx.lineTo(b, MT + ph); ctx.moveTo(a, y); ctx.lineTo(b, y); ctx.stroke();
      bx = Math.min(a, b) + 3; by = MT + 3;
    } else {
      const o = outlinePx(g, p);
      ctx.beginPath(); o.forEach((q, i) => i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])); ctx.closePath();
      ctx.globalAlpha = .07; ctx.fill(); ctx.globalAlpha = 1; ctx.stroke();
      bx = Math.min(...o.map(q => q[0])); by = Math.min(...o.map(q => q[1])) - 18;
    }
    ctx.restore();
    const c = countOf(s, g.id), par = countOf(s, g.parent);
    const text = g.name + '  ' + c.toLocaleString() + ' (' + (par ? (100 * c / par).toFixed(1) : '0.0') + '%)';
    ctx.font = '600 11px "Open Sans", system-ui, sans-serif';
    const w = ctx.measureText(text).width + 8;
    bx = Math.max(ML + 2, Math.min(bx, ML + pw - w - 2)); by = Math.max(MT + 2, Math.min(by, MT + ph - 18));
    ctx.fillStyle = 'rgba(255,255,255,.88)'; ctx.fillRect(bx, by, w, 16);
    ctx.fillStyle = g.color; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(text, bx + 4, by + 8.5);
    p.labs.push({ g, x: bx, y: by, w, h: 16 });
    if (on) for (const h of handles(g)) {
      const [x, y] = g2p(g, p, h);
      ctx.fillStyle = '#fff'; ctx.strokeStyle = g.color; ctx.lineWidth = 1.5;
      ctx.fillRect(x - 3.5, y - 3.5, 7, 7); ctx.strokeRect(x - 3.5, y - 3.5, 7, 7);
    }
  }
  if (draw && draw.pid === p.id) {
    ctx.strokeStyle = '#111'; ctx.lineWidth = 1.5; ctx.setLineDash([5, 3]);
    ctx.beginPath();
    if (draw.type === 'polygon') { draw.pts.forEach((q, i) => i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])); ctx.lineTo(draw.cur[0], draw.cur[1]); }
    else if (draw.type === 'range') { ctx.rect(Math.min(draw.a[0], draw.b[0]), MT, Math.abs(draw.b[0] - draw.a[0]), ph); }
    else if (draw.type === 'rect') ctx.rect(draw.a[0], draw.a[1], draw.b[0] - draw.a[0], draw.b[1] - draw.a[1]);
    else ctx.ellipse((draw.a[0] + draw.b[0]) / 2, (draw.a[1] + draw.b[1]) / 2, Math.abs(draw.b[0] - draw.a[0]) / 2, Math.abs(draw.b[1] - draw.a[1]) / 2, 0, 0, 2 * Math.PI);
    ctx.stroke(); ctx.setLineDash([]);
    if (draw.type === 'polygon') { const f = draw.pts[0]; ctx.fillStyle = '#111'; ctx.fillRect(f[0] - 3, f[1] - 3, 6, 6); }
  }
}

const dirty = new Set();
let raf = 0;
function refresh(base) {
  if (base === true) S.plots.forEach(p => dirty.add(p.id)); else if (base) base.forEach(id => dirty.add(id));
  if (!raf) raf = requestAnimationFrame(() => {
    raf = 0;
    S.plots.forEach(p => { if (dirty.has(p.id)) renderBase(p); });
    dirty.clear();
    S.plots.forEach(renderOverlay);
    renderPops(); renderParsIfChanged(); status();
    if (view === 'kin') scheduleKin();
  });
}

/* ---------------- plot elements ---------------- */
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

function makePlot(p) {
  const root = el('div', 'plot'), head = el('div', 'phead'), body = el('div', 'pbody');
  const sample = el('select', 'psample'), pop = el('select', 'ppop'), n = el('span', 'pn'), close = el('button', 'pclose', '×');
  sample.title = 'Sample shown here. "(active)" follows the tree; pick a file to pin this plot to it.';
  pop.title = 'Population shown in this plot'; close.title = 'Remove plot';
  head.append(sample, pop, n, close);
  const base = el('canvas', 'base'), ov = el('canvas', 'ov'), axx = el('button', 'ax axx'), axy = el('button', 'ax axy'), rs = el('div', 'presize');
  body.append(base, ov, axx, axy);
  root.append(head, body, rs);
  p.el = { root, head, body, sample, pop, n, base, ov, axx, axy };
  p.labs = [];
  $('#grid').append(root);
  sample.onchange = () => { p.sample = sample.value || null; headers(); refresh([p.id]); save(); };
  pop.onchange = () => { p.pop = pop.value || null; refresh([p.id]); save(); };
  close.onclick = () => { S.plots = S.plots.filter(x => x !== p); root.remove(); growGrid(); save(); };
  axx.onclick = e => { e.stopPropagation(); axisPopover(p, 'x', axx); };
  axy.onclick = e => { e.stopPropagation(); if (p.y != null) axisPopover(p, 'y', axy); };
  root.addEventListener('pointerdown', () => focusPlot(p), true);
  const dragBox = (handle, resize) => handle.addEventListener('pointerdown', e => {
    if (e.target.closest('select,button')) return;
    e.preventDefault(); handle.setPointerCapture(e.pointerId);
    const x0 = e.clientX, y0 = e.clientY, g0 = [p.gx, p.gy, p.gw, p.gh];
    const mv = ev => {
      const dx = Math.round((ev.clientX - x0) / U), dy = Math.round((ev.clientY - y0) / U);
      if (resize) { p.gw = Math.max(11, g0[2] + dx); p.gh = Math.max(10, g0[3] + dy); }
      else { p.gx = Math.max(0, g0[0] + dx); p.gy = Math.max(0, g0[1] + dy); }
      geom(p); if (resize) refresh([p.id]);
    };
    const up = () => { handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up); growGrid(); save(); };
    handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up);
  });
  dragBox(head, false); dragBox(rs, true);
  ov.addEventListener('pointerdown', e => onDown(p, e));
  ov.addEventListener('pointermove', e => onMove(p, e));
  ov.addEventListener('pointerup', e => onUp(p, e));
  ov.addEventListener('dblclick', e => onDbl(p, e));
  geom(p);
}
function geom(p) {
  const r = p.el.root.style, dpr = window.devicePixelRatio || 1;
  r.left = PAD + p.gx * U + 'px'; r.top = PAD + p.gy * U + 'px'; r.width = p.gw * U + 'px'; r.height = p.gh * U + 'px';
  const w = p.gw * U - 2, h = p.gh * U - 2 - HEAD;
  p.L = { w, h, pw: w - ML - MR, ph: h - MT - MB, dpr };
  for (const c of [p.el.base, p.el.ov]) {
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    c.style.width = w + 'px'; c.style.height = h + 'px';
  }
  p.el.axx.style.left = ML + p.L.pw / 2 + 'px'; p.el.axx.style.maxWidth = p.L.pw + 'px';
  p.el.axy.style.top = MT + p.L.ph / 2 + 'px'; p.el.axy.style.maxHeight = p.L.ph + 'px';
}
function sampleLabel(p) { p.el.sample.options[0].textContent = S.active ? baseName(S.active) + ' (active)' : 'Active sample'; }
function axisButtons(p, s) {
  const lab = (name, sc) => {
    const i = s.pidx.get(name), b = document.createDocumentFragment();
    b.append(i == null ? name : paramText(s.params[i]));
    b.append(el('small', '', sc));
    return b;
  };
  p.el.axx.replaceChildren(lab(p.x, p.xs));
  if (p.y == null) { p.el.axy.textContent = 'Count'; p.el.axy.classList.add('static'); }
  else { p.el.axy.replaceChildren(lab(p.y, p.ys)); p.el.axy.classList.remove('static'); }
}
function growGrid() {
  let w = 0, h = 0;
  S.plots.forEach(p => { w = Math.max(w, (p.gx + p.gw) * U); h = Math.max(h, (p.gy + p.gh) * U); });
  const g = $('#grid').style; g.width = w + 2 * PAD + 200 + 'px'; g.height = h + 2 * PAD + 200 + 'px';
}
function focusPlot(p) {
  focusId = p.id;
  S.plots.forEach(q => q.el.root.classList.toggle('focus', q === p));
}
function findSpot(gw, gh) {
  const cols = Math.max(gw, Math.floor(($('#gridWrap').clientWidth - 2 * PAD) / U));
  for (let gy = 0; ; gy++) for (let gx = 0; gx + gw <= cols; gx++)
    if (!S.plots.some(p => gx < p.gx + p.gw && gx + gw > p.gx && gy < p.gy + p.gh && gy + gh > p.gy)) return [gx, gy];
}
function addPlot(kind, pop, x, y) {
  const s = samples.get(S.active);
  if (!s || s.state !== 'ok') { $('#status').textContent = 'Select a sample in the tree first.'; return null; }
  const names = s.params.filter(q => !q.derived).map(q => q.name), has = n => names.includes(n);
  const fl = names.find(n => !/^(fsc|ssc|time|event|imageflag)/i.test(n)) || names[0];
  if (!x) x = kind === 'hist' ? fl : has('FSC-A') ? 'FSC-A' : names[0];
  if (kind !== 'hist' && !y) y = has('SSC-A') ? 'SSC-A' : names[Math.min(1, names.length - 1)];
  const gw = 17, gh = 16, [gx, gy] = findSpot(gw, gh);
  const p = { id: 'p' + S.nextPlot++, gx, gy, gw, gh, sample: null, pop: pop || null, x, y: kind === 'hist' ? null : y,
    xs: scaleFor(s, x), ys: kind === 'hist' ? 'lin' : scaleFor(s, y), xr: null, yr: null };
  S.plots.push(p); makePlot(p); headers(); growGrid(); focusPlot(p); refresh([p.id]); save();
  p.el.root.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  return p;
}
function defaultPlots() {
  const s = samples.get(S.active), has = n => s.pidx.has(n);
  addPlot('dot');
  if (has('FSC-A') && has('FSC-H')) addPlot('dot', null, 'FSC-A', 'FSC-H');
}
function headers() {
  for (const p of S.plots) {
    const a = p.el.sample; a.replaceChildren(new Option('Active sample', ''));
    for (const f of S.folders) {
      const og = el('optgroup'); og.label = f.tree.name;
      fileOrder.filter(x => fileInfo.get(x).root === f.path).forEach(x => og.append(new Option(baseName(x), x)));
      a.append(og);
    }
    if (p.sample && !fileInfo.has(p.sample)) p.sample = null;
    a.value = p.sample || ''; sampleLabel(p);
    const path = plotPath(p), gs = gatesOf(path), b = p.el.pop;
    b.replaceChildren(new Option('All Events', ''));
    (function walk(par, d) { gs.filter(g => (g.parent || null) === par).forEach(g => { b.append(new Option('\u00a0\u00a0'.repeat(d) + g.name, g.id)); walk(g.id, d + 1); }); })(null, 1);
    if (p.pop && !gs.some(g => g.id === p.pop)) b.append(new Option('(not gated here)', p.pop));
    b.value = p.pop || '';
  }
}

/* ---------------- axis popover ---------------- */
function closePop() { $('#pop').hidden = true; $('#pop').replaceChildren(); }
function axisPopover(p, ax, anchor) {
  const s = samples.get(plotPath(p)), pop = $('#pop');
  if (!s || s.state !== 'ok') return;
  const K = ax === 'x' ? { n: 'x', s: 'xs', r: 'xr' } : { n: 'y', s: 'ys', r: 'yr' };
  const build = () => {
    pop.replaceChildren();
    const selp = el('select'), dv = s.params.filter(q => q.derived);
    selp.size = Math.min(14, s.params.length + (dv.length ? 2 : 0));
    const gm = el('optgroup'); gm.label = 'Measured';
    s.params.filter(q => !q.derived).forEach(q => gm.append(new Option(paramText(q), q.name)));
    selp.append(gm);
    if (dv.length) { const gd = el('optgroup'); gd.label = 'Derived'; dv.forEach(q => gd.append(new Option(q.name + '  = ' + q.expr, q.name))); selp.append(gd); }
    selp.value = p[K.n];
    selp.onchange = () => { p[K.n] = selp.value; p[K.s] = scaleFor(s, selp.value); p[K.r] = null; apply(); };
    const seg = el('div', 'seg');
    [['lin', 'Linear'], ['log', 'Log'], ['biex', 'Biex']].forEach(([k, t]) => {
      const b = el('button', p[K.s] === k ? 'on' : '', t); b.type = 'button';
      b.onclick = () => { p[K.r] = null; p[K.s] = k; apply(); };
      seg.append(b);
    });
    const rng = el('div', 'rng'), lo = el('input'), hi = el('input'), auto = el('button', '', 'Auto'); auto.type = 'button';
    const r = p[K.r];
    if (r) { lo.value = +INV[p[K.s]](r[0]).toPrecision(4); hi.value = +INV[p[K.s]](r[1]).toPrecision(4); }
    const pi = s.pidx.get(p[K.n]), f = pi == null ? T[p[K.s]] : fwd(s, pi, p[K.s]);
    const setR = () => {
      const a = parseFloat(lo.value), b = parseFloat(hi.value);
      if (!isFinite(a) || !isFinite(b)) return;
      const u = [f(a), f(b)];
      if (u[1] > u[0]) { p[K.r] = u; refresh([p.id]); save(); }
    };
    lo.onchange = hi.onchange = setR;
    lo.setAttribute('aria-label', 'Axis minimum'); hi.setAttribute('aria-label', 'Axis maximum');
    auto.onclick = () => { p[K.r] = null; apply(); };
    rng.append(lo, el('span', '', 'to'), hi, auto);
    pop.append(el('label', '', 'Parameter'), selp, seg, el('label', '', 'Axis range'), rng);
  };
  const apply = () => { refresh([p.id]); save(); requestAnimationFrame(() => requestAnimationFrame(build)); };
  build();
  pop.hidden = false;
  const a = anchor.getBoundingClientRect(), w = 250, h = pop.offsetHeight;
  pop.style.left = Math.max(4, Math.min(window.innerWidth - w - 4, ax === 'x' ? a.left + a.width / 2 - w / 2 : a.right + 6)) + 'px';
  pop.style.top = Math.max(4, Math.min(window.innerHeight - h - 4, ax === 'x' ? (a.bottom + 6 + h < window.innerHeight ? a.bottom + 6 : a.top - h - 6) : a.top)) + 'px';
}
document.addEventListener('pointerdown', e => { if (!$('#pop').hidden && !e.target.closest('#pop')) closePop(); }, true);

/* ---------------- pointer interaction on plots ---------------- */
function pos(p, e, clamp) {
  const r = p.el.ov.getBoundingClientRect();
  let x = e.clientX - r.left, y = e.clientY - r.top;
  if (clamp) { x = Math.max(ML, Math.min(ML + p.L.pw, x)); y = Math.max(MT, Math.min(MT + p.L.ph, y)); }
  return [x, y];
}
function hitGate(p, [x, y]) {
  const lab = p.labs.find(l => x >= l.x && x <= l.x + l.w && y >= l.y && y <= l.y + l.h);
  if (lab) return { g: lab.g, label: true };
  let best = null, area = Infinity;
  for (const g of shownGates(p)) {
    let a, hit;
    if (g.type === 'range') {
      const x0 = g2p(g, p, [g.g.x0, 0])[0], x1 = g2p(g, p, [g.g.x1, 0])[0];
      hit = x >= Math.min(x0, x1) - 4 && x <= Math.max(x0, x1) + 4; a = Math.abs(x1 - x0);
    } else {
      const o = outlinePx(g, p), xs = o.map(q => q[0]), ys = o.map(q => q[1]);
      hit = inPoly(o, x, y); a = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
    }
    if (hit && a < area) { best = g; area = a; }
  }
  return best ? { g: best } : null;
}
function onDown(p, e) {
  if (e.button !== 0 || !p.ok) return;
  if (tool !== 'pointer') {
    const q = pos(p, e, true);
    if (p.y == null) { draw = { pid: p.id, type: 'range', a: q, b: q }; p.el.ov.setPointerCapture(e.pointerId); }
    else if (tool === 'polygon') {
      if (!draw || draw.pid !== p.id) draw = { pid: p.id, type: 'polygon', pts: [q], cur: q };
      else if (draw.pts.length >= 3 && Math.hypot(q[0] - draw.pts[0][0], q[1] - draw.pts[0][1]) < 8) return finishPolygon(p);
      else draw.pts.push(q);
    } else { draw = { pid: p.id, type: tool, a: q, b: q }; p.el.ov.setPointerCapture(e.pointerId); }
    return refresh();
  }
  const q = pos(p, e), cur = sel && shownGates(p).includes(sel) ? sel : null;
  if (cur) {
    const i = handles(cur).findIndex(h => { const c = g2p(cur, p, h); return Math.hypot(c[0] - q[0], c[1] - q[1]) < 7; });
    if (i >= 0) { drag = { g: cur, i }; p.el.ov.setPointerCapture(e.pointerId); return; }
  }
  const hit = hitGate(p, q);
  sel = hit ? hit.g : null;
  if (hit) { drag = { g: hit.g, start: q, px: defPts(hit.g).map(a => g2p(hit.g, p, a)), moved: false }; p.el.ov.setPointerCapture(e.pointerId); }
  refresh();
}
function onMove(p, e) {
  if (draw && draw.pid === p.id) {
    const q = pos(p, e, true);
    if (draw.type === 'polygon') draw.cur = q; else if (e.buttons) draw.b = q;
    return refresh();
  }
  if (!drag || !e.buttons) return;
  const g = drag.g;
  if (drag.i != null) setHandle(g, drag.i, p2g(g, p, pos(p, e, true)));
  else {
    const q = pos(p, e), dx = q[0] - drag.start[0], dy = q[1] - drag.start[1];
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    setDef(g, drag.px.map(a => p2g(g, p, [a[0] + dx, a[1] + dy])));
  }
  gateChanged(g);
}
function onUp(p, e) {
  drag = null;
  if (!draw || draw.pid !== p.id || draw.type === 'polygon') return;
  const { a, b, type } = draw;
  draw = null;
  if (Math.abs(b[0] - a[0]) < 4 || (type !== 'range' && Math.abs(b[1] - a[1]) < 4)) return refresh();
  const g = newGate(p, type), A = p2g(g, p, a), B = p2g(g, p, b);
  if (type === 'range') g.g = { x0: Math.min(A[0], B[0]), x1: Math.max(A[0], B[0]) };
  else if (type === 'rect') g.g = { x0: Math.min(A[0], B[0]), y0: Math.min(A[1], B[1]), x1: Math.max(A[0], B[0]), y1: Math.max(A[1], B[1]) };
  else g.g = { cx: (A[0] + B[0]) / 2, cy: (A[1] + B[1]) / 2, rx: Math.abs(B[0] - A[0]) / 2, ry: Math.abs(B[1] - A[1]) / 2 };
  commitGate(g);
}
function finishPolygon(p) {
  const pts = draw.pts.filter((q, i, a) => !i || Math.hypot(q[0] - a[i - 1][0], q[1] - a[i - 1][1]) > 3);
  draw = null;
  if (pts.length < 3) return refresh();
  const g = newGate(p, 'polygon');
  g.g = { pts: pts.map(q => p2g(g, p, q)) };
  commitGate(g);
}
function newGate(p, type) {
  const k = S.nextGate++, sample = plotPath(p), used = new Set(gatesOf(sample).map(g => g.name));
  let n = 1;
  while (used.has('P' + n)) n++;
  return { id: 'g' + k, sample, name: 'P' + n, type, parent: p.pop || null, x: p.x, y: p.y, xs: p.xs, ys: p.ys, color: COLORS[(k - 1) % COLORS.length], g: {} };
}
function commitGate(g) { S.gates.push(g); sel = g; setTool('pointer'); headers(); refresh(); save(); }
function onDbl(p, e) {
  if (draw && draw.type === 'polygon' && draw.pid === p.id) return finishPolygon(p);
  if (tool !== 'pointer') return;
  const hit = hitGate(p, pos(p, e));
  if (!hit) return;
  if (hit.label) rename(hit.g, e.clientX - 20, e.clientY - 10);
  else { const np = addPlot(p.y == null ? 'hist' : 'dot', hit.g.id); if (np && p.sample) { np.sample = p.sample; headers(); refresh([np.id]); save(); } }
}
function rename(g, x, y) {
  const i = el('input', 'rename'); i.value = g.name; i.setAttribute('aria-label', 'Population name');
  i.style.left = x + 'px'; i.style.top = y + 'px';
  document.body.append(i); i.focus(); i.select();
  let done = false;
  const end = ok => { if (done) return; done = true; if (ok && i.value.trim()) { g.name = i.value.trim(); headers(); refresh(); save(); } i.remove(); };
  i.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') end(true); if (e.key === 'Escape') end(false); };
  i.onblur = () => end(true);
}
const TOOL_HINT = {
  pointer: 'Pointer: click a gate to select it, drag to move, drag a handle to resize. Double-click inside a gate to plot it.',
  polygon: 'Polygon: click to add points, double-click (or click the first point) to close. Esc cancels.',
  rect: 'Rectangle: drag on a dot plot; on a histogram it draws a range. Esc cancels.',
  ellipse: 'Ellipse: drag on a dot plot. Esc cancels.',
};
function setTool(t) {
  tool = t; draw = null;
  document.querySelectorAll('#tools button').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
  $('#toolHint').textContent = TOOL_HINT[t] || '';
  S.plots.forEach(p => p.el.ov.style.cursor = t === 'pointer' ? 'default' : 'crosshair');
  refresh();
}

/* ---------------- side panels ---------------- */
const filesUnder = n => n.files.map(f => f.path).concat(...n.dirs.map(filesUnder));
function renderTree() {
  const tree = $('#tree'), bar = $('#applyBar');
  tree.replaceChildren();
  fileOrder = []; fileInfo.clear();
  if (!S.folders.length) tree.append(el('div', 'empty', 'No folders yet. Use "+ Folder" to import a folder of .fcs files.'));
  const am = applyMode, pm = am && am.kind === 'param';
  const eligible = f => !pm || (am.info && am.info.get(f) === '');
  const box = (checked, some, onchange, label) => {
    const c = el('input', 'ck'); c.type = 'checkbox'; c.checked = checked; c.indeterminate = !checked && some;
    c.setAttribute('aria-label', label);
    c.onclick = e => e.stopPropagation();
    c.onchange = () => { onchange(c.checked); renderTree(); };
    return c;
  };
  // Experiments grouping: files of each folder go into virtual subfolders by a property of their names.
  const by = S.treeGroupBy && groupRules().some(r => r.name === S.treeGroupBy) ? S.treeGroupBy : '';
  const gsel = $('#treeGroup');
  gsel.replaceChildren(new Option('No grouping', ''));
  groupRules().forEach(r => gsel.append(new Option('By ' + r.name, r.name)));
  gsel.value = by; gsel.disabled = !!am;
  const fileRow = f => {
    fileOrder.push(f.path);
    const short = fileInfo.get(f.path).short, r = el('div', 'trow file' + (f.path === S.active ? ' active' : ''));
    if (am) {
      const c = box(am.checked.has(f.path), false, on => on ? am.checked.add(f.path) : am.checked.delete(f.path), 'Apply gating to ' + short);
      c.disabled = f.path === am.src || !eligible(f.path);
      r.append(c);
    }
    r.append(el('span', 'nm', short + (am && f.path === am.src ? '  (source)' : ''))); r.title = f.path; r.dataset.path = f.path;
    if (pm && f.path !== am.src) {
      const why = am.info ? am.info.get(f.path) : 'checking…';
      if (why) { const w = el('span', 'why', why); r.append(w); r.title = f.path + '\nCannot apply: ' + why; }
    }
    r.onclick = () => { if (am) { const c = r.querySelector('.ck'); if (!c.disabled) c.click(); } else setActive(f.path); };
    return r;
  };
  const node = (n, root, top, dirName) => {
    const wrap = el('div'), row = el('div', 'trow dir' + (top ? ' root' : '') + (n.virtual ? ' vgroup' : '')), open = !S.collapsed.includes(n.path);
    const caret = el('button', 'caret', open ? '\u2212' : '+'); caret.title = open ? 'Collapse' : 'Expand';
    row.append(caret);
    if (am) {
      const fs = filesUnder(n).filter(f => f !== am.src && eligible(f)), k = fs.filter(f => am.checked.has(f)).length;
      const c = box(fs.length > 0 && k === fs.length, k > 0, on => fs.forEach(f => on ? am.checked.add(f) : am.checked.delete(f)), 'Select every sample in ' + n.name);
      c.disabled = !fs.length;
      row.append(c);
    }
    row.append(el('span', 'nm', n.name));
    if (n.virtual) row.append(el('span', 'ct', String(n.files.length)));
    row.title = n.virtual ? n.tip : n.path;
    if (top && !am) { const x = el('button', 'x', '\u00d7'); x.title = 'Remove this folder from the workspace'; x.onclick = e => { e.stopPropagation(); removeFolder(root); }; row.append(x); }
    caret.onclick = e => { e.stopPropagation(); if (open) S.collapsed.push(n.path); else S.collapsed = S.collapsed.filter(c => c !== n.path); renderTree(); save(); };
    row.onclick = () => { const c = row.querySelector('.ck'); if (c) { if (!c.disabled) c.click(); } else caret.click(); };
    wrap.append(row);
    const kids = el('div', 'kids'); kids.hidden = !open;
    n.dirs.forEach(d => kids.append(node(d, root, false, d.name)));
    n.files.forEach(f => fileInfo.set(f.path, { name: f.name, root, short: shortName(f.name, dirName) }));
    if (by && !n.virtual && n.files.length) {
      const rules = groupRules(), m = new Map();
      n.files.forEach(f => { const v = extractKeys(fileInfo.get(f.path).short, rules)[by] ?? null; if (!m.has(v)) m.set(v, []); m.get(v).push(f); });
      [...m.entries()].sort((a, b) => groupCmp(a[0], b[0])).forEach(([v, fs]) => {
        const vn = { virtual: true, name: v === null ? '(no ' + by + ')' : v, path: n.path.replace(/\/$/, '') + '/#' + (v ?? ''), dirs: [], files: fs,
          tip: by + ': ' + (v ?? 'not found') + '. A group made from the file names, not a folder on disk (Tools > Grouping rules).' };
        kids.append(node(vn, root, false, dirName));
      });
    } else n.files.forEach(f => kids.append(fileRow(f)));
    wrap.append(kids);
    return wrap;
  };
  S.folders.forEach(f => tree.append(node(f.tree, f.path, true, f.tree.name)));
  $('#side').classList.toggle('applying', !!am);
  bar.hidden = !am;
  if (am) {
    const k = am.checked.size, go = el('button', 'primary', 'Apply to ' + k + (k === 1 ? ' sample' : ' samples')), no = el('button', '', 'Cancel');
    go.disabled = !k;
    if (pm) {
      const d = derivedOf(am.src).find(o => o.name === am.name);
      go.onclick = () => applyParam(d, [...am.checked]);
      no.onclick = () => { applyMode = null; renderTree(); refresh(); };
      const btns = el('div', 'abtns'); btns.append(no, go);
      const clash = [...am.checked].filter(t => S.derived.some(o => o.sample === t && o.name === d.name && (o.expr !== d.expr || o.scale !== d.scale))).length;
      bar.replaceChildren(el('div', '', 'Tick the samples or folders that should get ' + d.name + ' = ' + d.expr + '. Samples without the parameters it needs cannot be ticked.'
        + (clash ? ' ' + clash + ' ticked ' + (clash === 1 ? 'sample has' : 'samples have') + ' a different ' + d.name + '; it will be replaced.' : '')), btns);
      markGated();
      return;
    }
    go.onclick = async () => {
      go.disabled = true;
      const modes = await chooseModes(am.src, [...am.checked]);
      if (!modes) { go.disabled = false; return; }  // cancelled: stay in apply mode, ticks kept
      applyGating(am.src, modes);
      applyMode = null; renderTree(); headers(); refresh(true); save();
      const k = [...modes.values()], skipped = am.checked.size - modes.size;
      const n = x => x + (x === 1 ? ' sample' : ' samples');
      note = modes.size ? 'Gating from ' + baseName(am.src) + ' applied to ' + n(modes.size)
        + ' (' + k.filter(m => m === 'replace').length + ' replaced, ' + k.filter(m => m === 'merge').length + ' merged'
        + (skipped ? ', ' + skipped + ' skipped' : '') + ').' : 'Nothing applied: every sample was skipped.';
    };
    no.onclick = () => { applyMode = null; renderTree(); };
    const btns = el('div', 'abtns'); btns.append(no, go);
    bar.replaceChildren(el('div', '', 'Tick the samples or folders that should get the gates of ' + baseName(am.src) + '. If a ticked sample has gates of its own, you choose whether to replace or merge them.'), btns);
  }
  markGated();
}
function markGated() {
  const has = new Set(S.gates.map(g => g.sample));
  document.querySelectorAll('#tree .file').forEach(r => r.classList.toggle('gated', has.has(r.dataset.path)));
}
function setActive(path) {
  S.active = path; note = null;
  document.querySelectorAll('#tree .file').forEach(r => r.classList.toggle('active', r.dataset.path === path));
  const r = document.querySelector('#tree .file.active'); if (r) r.scrollIntoView({ block: 'nearest' });
  const s = sampleOf(path);
  if (s && s.state === 'ok' && !S.plots.length) defaultPlots();
  headers(); refresh(true); save();
}
async function addFolder(path) {
  const tree = await (await api('/api/scan?path=' + encodeURIComponent(path))).json();
  if (S.folders.some(f => f.path === tree.path)) throw new Error('This folder is already in the Experiments panel.');
  S.folders.push({ path: tree.path, tree });
  renderTree(); headers();
  if (!S.active && fileOrder.length) setActive(fileOrder[0]);
  save();
  offerPrefixes([tree.path]);
}
function removeFolder(path) {
  S.folders = S.folders.filter(f => f.path !== path);
  renderTree(); headers();
  if (S.active && !fileInfo.has(S.active)) { S.active = null; if (fileOrder.length) setActive(fileOrder[0]); }
  refresh(true); save();
}
function renderPops() {
  const box = $('#pops'), s = samples.get(S.active);
  box.replaceChildren();
  markGated();
  if (!s || s.state !== 'ok') { box.append(el('div', 'empty', 'Gates and counts of the active sample appear here.')); return; }
  const gs = gatesOf(S.active);
  $('#applyBtn').disabled = !gs.length || !!applyMode;
  const all = el('div', 'trow'); all.append(el('span', 'nm', 'All Events'), el('span', 'ct', s.n.toLocaleString()));
  all.onclick = () => { sel = null; refresh(); };
  box.append(all);
  (function walk(par, parent) {
    gs.filter(g => (g.parent || null) === par).forEach(g => {
      const row = el('div', 'trow' + (g === sel ? ' sel' : '')), kids = el('div', 'kids');
      const sw = el('span', 'sw'); sw.style.background = g.color;
      const c = countOf(s, g.id), pc = countOf(s, g.parent);
      const nm = el('span', 'nm', g.name), x = el('button', 'x', '\u00d7'); x.title = 'Delete this gate and its children';
      row.append(sw, nm, el('span', 'ct', c.toLocaleString() + '  ' + (pc ? (100 * c / pc).toFixed(1) : '0.0') + '%'), x);
      row.title = g.type + ' gate on ' + g.x + (g.y ? ' / ' + g.y : '') + '. Double-click to rename.';
      row.onclick = () => { sel = g; refresh(); };
      row.ondblclick = e => { const r = nm.getBoundingClientRect(); rename(g, r.left, r.top - 2); };
      x.onclick = e => { e.stopPropagation(); deleteGate(g); };
      parent.append(row, kids);
      walk(g.id, kids);
    });
  })(null, box);
  if (!gs.length) box.append(el('div', 'empty', 'No gates on this sample yet. Draw one on a plot, or apply gating from another sample.'));
}
/* ---------------- parameters panel ---------------- */
let parsKey = '';
function renderParsIfChanged() {
  const s = samples.get(S.active);
  const k = [S.active, s && s.state, s && s.params && s.params.length, JSON.stringify(derivedOf(S.active)), applyMode && applyMode.kind === 'param' ? applyMode.name : ''].join('|');
  if (k !== parsKey) { parsKey = k; renderPars(); }
}
const refsOf = expr => [...expr.matchAll(/\[([^\]]*)\]/g)].map(m => m[1].trim());
function renderPars() {
  const box = $('#pars'), s = samples.get(S.active), okS = s && s.state === 'ok';
  box.replaceChildren();
  $('#addDerived').disabled = !okS;
  if (!okS) { box.append(el('div', 'empty', 'Parameters of the active sample appear here.')); return; }
  box.append(el('div', 'sub', 'Derived'));
  const ds = derivedOf(S.active);
  if (!ds.length) box.append(el('div', 'empty', 'None yet. Use + to make one, for example a ratio of two channels.'));
  ds.forEach(d => {
    const err = s.derr && s.derr.get(d.name), on = applyMode && applyMode.kind === 'param' && applyMode.name === d.name;
    const r = el('div', 'trow prow derived' + (on ? ' sel' : ''));
    const fx = el('span', 'fx' + (err ? ' err' : ''), err ? err : '= ' + d.expr);
    const ap = el('button', 'ap', 'Apply…'), x = el('button', 'x', '×');
    ap.title = 'Add ' + d.name + ' to other samples'; x.title = 'Delete this parameter';
    ap.disabled = !!applyMode;
    ap.onclick = e => { e.stopPropagation(); startApplyParam(d); };
    x.onclick = e => { e.stopPropagation(); deleteDerived(d); };
    r.onclick = () => derivDialog(d);
    r.title = d.name + ' = ' + d.expr + ' (' + (d.scale === 'log' ? 'log' : 'linear') + ' scale). Click to edit.';
    r.append(el('span', 'nm', d.name), fx, el('span', 'ct', d.scale), ap, x);
    box.append(r);
  });
  box.append(el('div', 'sub', 'Measured'));
  s.params.filter(q => !q.derived).forEach(q => {
    const r = el('div', 'trow prow');
    r.append(el('span', 'nm', q.name));
    if (q.label) r.append(el('span', 'lab', q.label));
    r.title = paramText(q);
    box.append(r);
  });
}
function nextDerivedName() {
  const used = new Set(samples.get(S.active).params.map(q => q.name).concat(derivedOf(S.active).map(d => d.name)));
  let n = 1;
  while (used.has(n === 1 ? 'Ratio' : 'Ratio ' + n)) n++;
  return n === 1 ? 'Ratio' : 'Ratio ' + n;
}
function renameParamRefs(path, from, to) {
  S.gates.forEach(g => { if (g.sample === path) { if (g.x === from) g.x = to; if (g.y === from) g.y = to; } });
  S.plots.forEach(p => { if (plotPath(p) === path) { if (p.x === from) p.x = to; if (p.y === from) p.y = to; } });
  derivedOf(path).forEach(o => { o.expr = o.expr.replace(/\[([^\]]*)\]/g, (m, n) => n.trim() === from ? '[' + to + ']' : m); });
}
function deleteDerived(d) {
  const gs = gatesOf(d.sample).filter(g => g.x === d.name || g.y === d.name).map(g => g.name);
  const ds = derivedOf(d.sample).filter(o => o !== d && refsOf(o.expr).includes(d.name)).map(o => o.name);
  if (gs.length || ds.length) {
    note = 'Cannot delete ' + d.name + ': ' + [gs.length ? 'gate ' + gs.join(', ') : '', ds.length ? 'parameter ' + ds.join(', ') : ''].filter(Boolean).join(' and ')
      + (gs.length + ds.length === 1 ? ' uses' : ' use') + ' it. Delete ' + (gs.length + ds.length === 1 ? 'that' : 'those') + ' first.';
    refresh(); return;
  }
  S.derived = S.derived.filter(o => o !== d);
  derivedChanged(d.sample, [d.name]);
}
function derivDialog(d) {
  const s = samples.get(S.active);
  if (!s || s.state !== 'ok' || applyMode) return;
  const dlg = $('#derivDlg'), nm = $('#dName'), ex = $('#dExpr'), info = $('#dInfo'), ok = $('#dOk');
  const mine = derivedOf(S.active), before = d ? mine.slice(0, mine.indexOf(d)).map(o => o.name) : mine.map(o => o.name);
  // Only measured parameters and derived ones defined earlier can be used, so formulas never loop.
  const avail = s.params.filter(q => !q.derived || before.includes(q.name));
  let scale = d ? d.scale : 'lin', parsed = null;
  $('#dTitle').textContent = d ? 'Edit ' + d.name : 'Add a derived parameter';
  ok.textContent = d ? 'Save' : 'Add';
  nm.value = d ? d.name : nextDerivedName(); ex.value = d ? d.expr : '';
  const resolve = n => {
    if (avail.some(q => q.name === n)) return n;
    const lc = n.toLowerCase(), q = avail.find(q => q.label === n) || avail.find(q => q.name.toLowerCase() === lc || (q.label && q.label.toLowerCase() === lc));
    return q ? q.name : null;
  };
  const fmt = v => isFinite(v) ? (+v.toPrecision(4)).toLocaleString() : 'none';
  const check = () => {
    parsed = null; info.className = '';
    const name = nm.value.trim();
    try {
      if (!name) throw new Error('Enter a name.');
      if (/[\[\]]/.test(name)) throw new Error('A name cannot contain [ or ].');
      if ((s.params.some(q => q.name === name) || mine.some(o => o.name === name)) && !(d && name === d.name)) throw new Error('This sample already has a parameter called ' + name + '. Choose another name.');
      const f = parseFormula(ex.value, resolve), col = evalFormula(f.rpn, s);
      let bad = 0, nonpos = 0;
      const fin = [], step = Math.max(1, Math.floor(s.n / 20000));
      for (let i = 0; i < s.n; i++) { const v = col[i]; if (!isFinite(v)) { bad++; continue; } if (v <= 0) nonpos++; if (i % step === 0) fin.push(v); }
      fin.sort((a, b) => a - b);
      const q = t => fin.length ? fin[Math.min(fin.length - 1, Math.floor(t * fin.length))] : NaN;
      let t = 'In ' + baseName(S.active) + ': median ' + fmt(q(0.5)) + ', middle 98% from ' + fmt(q(0.01)) + ' to ' + fmt(q(0.99)) + '.';
      if (bad) t += ' ' + bad.toLocaleString() + ' events have no value (division by zero) and sit at the axis edge.';
      if (scale === 'log' && nonpos) t += ' ' + nonpos.toLocaleString() + ' events are zero or negative and sit at the bottom of a log axis.';
      info.textContent = t;
      parsed = { name, expr: ex.value.replace(/\[([^\]]*)\]/g, (m, n) => '[' + resolve(n.trim()) + ']').replace(/\s+/g, ' ').trim() };
    } catch (e) { info.className = 'err'; info.textContent = e.message; }
    ok.disabled = !parsed;
  };
  const chips = $('#dParams'); chips.replaceChildren();
  avail.forEach(q => {
    const b = el('button', 'chip' + (q.derived ? ' dchip' : ''), q.label ? q.name + ' · ' + q.label : q.name); b.type = 'button';
    b.title = 'Insert [' + q.name + ']';
    b.onclick = () => {
      const a = ex.selectionStart ?? ex.value.length, z = ex.selectionEnd ?? a, t = '[' + q.name + ']';
      ex.value = ex.value.slice(0, a) + t + ex.value.slice(z); ex.focus(); ex.setSelectionRange(a + t.length, a + t.length); check();
    };
    chips.append(b);
  });
  const segb = [...dlg.querySelectorAll('#dScale button')];
  const setS = v => { scale = v; segb.forEach(b => b.classList.toggle('on', b.dataset.s === v)); check(); };
  segb.forEach(b => b.onclick = () => setS(b.dataset.s));
  nm.oninput = ex.oninput = check;
  nm.onkeydown = ex.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); ok.click(); } };
  ok.onclick = () => {
    check(); if (!parsed) return;
    if (d) {
      const old = d.name;
      Object.assign(d, { name: parsed.name, expr: parsed.expr, scale });
      if (old !== d.name) renameParamRefs(d.sample, old, d.name);
      derivedChanged(d.sample, [old, d.name]);
    } else {
      S.derived.push({ sample: S.active, name: parsed.name, expr: parsed.expr, scale });
      derivedChanged(S.active, [parsed.name]);
    }
    dlg.close();
  };
  $('#dCancel').onclick = () => dlg.close();
  setS(scale);
  dlg.showModal(); ex.focus();
}
$('#addDerived').onclick = () => derivDialog(null);
async function startApplyParam(d) {
  if (applyMode) return;
  const refs = refsOf(d.expr), am = { kind: 'param', src: d.sample, name: d.name, checked: new Set(), info: null };
  applyMode = am;
  renderTree(); refresh();
  const info = new Map();
  await Promise.all(fileOrder.filter(p => p !== d.sample).map(async p => {
    let names;
    try {
      const s = samples.get(p);
      names = s && s.state === 'ok' ? s.params.slice(0, s.nBase).map(q => q.name)
        : (await (await api('/api/params?path=' + encodeURIComponent(p))).json()).names;
    } catch (e) { info.set(p, 'could not read the file'); return; }
    const have = new Set(names.concat(derivedOf(p).filter(o => o.name !== d.name).map(o => o.name)));
    const miss = refs.filter(r => !have.has(r));
    info.set(p, names.includes(d.name) ? 'already measures ' + d.name : miss.length ? 'no ' + miss.join(', ') : '');
  }));
  if (applyMode === am) { am.info = info; renderTree(); }
}
function applyParam(d, targets) {
  let replaced = 0;
  for (const t of targets) {
    const o = S.derived.find(o => o.sample === t && o.name === d.name);
    if (o) { if (o.expr !== d.expr || o.scale !== d.scale) replaced++; Object.assign(o, { expr: d.expr, scale: d.scale }); }
    else S.derived.push({ sample: t, name: d.name, expr: d.expr, scale: d.scale });
    syncDerived(samples.get(t));
  }
  applyMode = null;
  note = d.name + ' added to ' + targets.length + (targets.length === 1 ? ' sample' : ' samples') + (replaced ? ' (' + replaced + ' had a different formula, now replaced).' : '.');
  renderTree(); headers(); refresh(true); save();
}
$('#applyBtn').onclick = () => {
  if (!S.active || !gatesOf(S.active).length) return;
  applyMode = { kind: 'gates', src: S.active, checked: new Set() };
  renderTree(); renderPops();
};
function status() {
  if (note) { $('#status').textContent = note; return; }
  const s = samples.get(S.active);
  $('#status').textContent = !S.active ? '' : baseName(S.active) + (s && s.state === 'ok' ? '  ·  ' + s.n.toLocaleString() + ' events' : '');
}

/* ---------------- kinetics ---------------- */
// Calcium-flux style summary per sample: median of a parameter in time bins, divided by a
// baseline median R0, and single-number statistics from that curve. Settings live in S.kin.
const KIN0 = { param: null, pop: null, folder: null, filter: null, bin: 5, base: null, b0: 0, b1: 30, s0: null, s1: null, resp: 'p95', sel: [], hide: [], groupBy: '' };
const MINBIN = 10;  // a time bin needs this many events to get a median
let view = 'plots', kinT = 0, kinRows = [];
// Kinetics samples are split into Selected (computed, plotted, in the table) and Unselected (names only).
// S.kin.sel: selected paths; S.kin.hide: result columns hidden in the Selected table. Ticks are not saved.
const kinTick = { sel: new Set(), un: new Set() };
// Defaults adapt to the folder: _kinetics/_baseline pairs -> paired baseline and a "kinetics"
// name filter; otherwise one file per sample -> baseline from a time window at the start.
function kcfg() {
  const c = Object.assign({}, KIN0, S.kin);
  if (!c.folder || !S.folders.some(f => f.path === c.folder)) c.folder = S.active && fileInfo.has(S.active) ? fileInfo.get(S.active).root : S.folders[0] && S.folders[0].path;
  const inF = fileOrder.filter(p => fileInfo.get(p).root === c.folder), paired = inF.some(p => pairOf(p));
  if (S.kin.filter == null) c.filter = paired ? 'kinetics' : '';
  if (S.kin.base == null) c.base = paired ? 'pair' : 'window';
  if (!c.param) { const s = samples.get(S.active), d = s && s.params && s.params.find(q => q.derived); c.param = d ? d.name : null; }
  return c;
}
const medianOf = a => { if (!a.length) return NaN; const b = Float64Array.from(a).sort(), k = b.length >> 1; return b.length % 2 ? b[k] : (b[k - 1] + b[k]) / 2; };
// The _baseline file paired with a _kinetics file: same folder, "kinetics" -> "baseline" in the name.
function pairOf(path) {
  const i = path.lastIndexOf('/'), f = path.slice(i + 1);
  if (!/kinetics/i.test(f)) return null;
  const b = path.slice(0, i + 1) + f.replace(/kinetics/i, m => m === 'KINETICS' ? 'BASELINE' : m[0] === 'K' ? 'Baseline' : 'baseline');
  return fileInfo.has(b) ? b : null;
}
// Mask of population id on sample s using the gates that belong to another file (path).
function maskUsing(s, path, id) {
  if (id == null) return null;
  if (path === s.path) return maskFor(s, id);
  const g = gate(path, id);
  if (!g) return undefined;
  const par = maskUsing(s, path, g.parent);
  return par === undefined ? undefined : computeMask(s, g, par);
}
// A parameter's values on s; a derived parameter s lacks is computed from defPath's formula.
function colFor(s, name, defPath) {
  const i = s.pidx.get(name);
  if (i != null) return s.cols[i];
  const d = derivedOf(defPath).find(o => o.name === name);
  if (!d) return null;
  try { return evalFormula(parseFormula(d.expr, n => s.pidx.has(n) ? n : null).rpn, s); } catch (e) { return null; }
}
function kinFiles(c) {
  const f = (c.filter || '').trim().toLowerCase();
  return fileOrder.filter(p => fileInfo.get(p).root === c.folder && (!f || baseName(p).toLowerCase().includes(f)));
}
function kinRow(path, c) {
  const s = samples.get(path), row = { path, name: baseName(path) };
  const fail = why => Object.assign(row, { why });
  if (!s || s.state === 'loading') return fail('loading…');
  if (s.state !== 'ok') return fail('could not read the file');
  const pi = s.pidx.get(c.param), ti = s.pidx.get('Time');
  if (pi == null) return fail('no parameter ' + c.param + (S.derived.some(d => d.name === c.param) ? ' (apply it from the Parameters panel)' : ''));
  if (ti == null) return fail('no Time parameter');
  if (c.pop && !gate(path, c.pop)) return fail('population not gated here');
  const m = maskFor(s, c.pop), R = s.cols[pi], TT = s.cols[ti], step = parseFloat(s.kv['$TIMESTEP']) || 1;
  const t = [], r = [];
  for (let i = 0; i < s.n; i++) if ((!m || m[i]) && isFinite(R[i])) { t.push(TT[i] * step); r.push(R[i]); }
  row.n = r.length;
  if (!r.length) return fail('no events in the population');
  let tmin = Infinity, tmax = -Infinity;
  for (const v of t) { if (v < tmin) tmin = v; if (v > tmax) tmax = v; }
  // Baseline values
  let base = [];
  if (c.base === 'pair') {
    const bp = pairOf(path);
    if (!bp) return fail('no matching _baseline file in this folder');
    const bs = samples.get(bp);
    if (!bs || bs.state === 'loading') return fail('loading baseline…');
    if (bs.state !== 'ok') return fail('could not read the baseline file');
    const bm = gate(bp, c.pop) ? maskFor(bs, c.pop) : maskUsing(bs, path, c.pop);
    if (c.pop && !gate(bp, c.pop)) row.baseNote = 'baseline file gated with this file\'s gates';
    const bc = colFor(bs, c.param, path);
    if (!bc) return fail('the baseline file lacks the inputs of ' + c.param);
    for (let i = 0; i < bs.n; i++) if ((!bm || bm[i]) && isFinite(bc[i])) base.push(bc[i]);
    row.base = baseName(bp);
  } else {
    for (let i = 0; i < r.length; i++) if (t[i] >= c.b0 && t[i] <= c.b1) base.push(r[i]);
    row.base = c.b0 + '–' + c.b1 + ' s';
  }
  if (base.length < 20) return fail('only ' + base.length + ' baseline events (need 20)');
  const bsort = Float64Array.from(base).sort(), R0 = medianOf(bsort);
  // Responder threshold: a percentile of the baseline ('p95') or a multiple of R0 ('f2').
  const rv = parseFloat(String(c.resp).slice(1)) || 95;
  const thr = String(c.resp)[0] === 'f' ? R0 * rv : bsort[Math.min(bsort.length - 1, Math.floor(rv / 100 * bsort.length))];
  if (!(R0 > 0)) return fail('baseline median is ' + R0 + '; fold change needs a positive baseline');
  // Binned median curve, as fold over R0
  const bin = Math.max(0.01, +c.bin || 5), nb = Math.max(1, Math.ceil((tmax - tmin) / bin) || 1), bins = Array.from({ length: nb }, () => []);
  for (let i = 0; i < r.length; i++) bins[Math.min(nb - 1, Math.floor((t[i] - tmin) / bin))].push(r[i]);
  const cx = bins.map((_, i) => tmin + (i + .5) * bin), fy = bins.map(b => b.length >= MINBIN ? medianOf(b) / R0 : NaN);
  // Analysis window: default from the end of the baseline window (window mode) or the start, to the end.
  const s0 = c.s0 != null && c.s0 !== '' ? +c.s0 : c.base === 'window' ? +c.b1 : tmin, s1 = c.s1 != null && c.s1 !== '' ? +c.s1 : tmax;
  const win = [];
  for (let i = 0; i < r.length; i++) if (t[i] >= s0 && t[i] <= s1) win.push(r[i]);
  if (!win.length) return fail('no events between ' + s0 + ' and ' + s1 + ' s');
  // Peak of a 3-bin moving average, so a single noisy bin does not set it.
  let pk = -Infinity, pkAt = NaN, auc = 0;
  for (let i = 0; i < nb; i++) {
    if (!(cx[i] >= s0 && cx[i] <= s1) || !isFinite(fy[i])) continue;
    auc += (fy[i] - 1) * bin;
    let a = 0, k = 0;
    for (let j = i - 1; j <= i + 1; j++) if (j >= 0 && j < nb && isFinite(fy[j])) { a += fy[j]; k++; }
    if (a / k > pk) { pk = a / k; pkAt = cx[i]; }
  }
  let above = 0;
  for (const v of win) if (v > thr) above++;
  return Object.assign(row, {
    R0, thr, thrFold: thr / R0, nw: win.length, s0, s1, curve: { cx, fy },
    peak: pk * R0, fold: pk, ttp: pkAt - s0, mfold: medianOf(win) / R0, auc, resp: 100 * above / win.length,
  });
}
function scheduleKin() { clearTimeout(kinT); kinT = setTimeout(runKin, 150); }
let kinFormKey = '';
function runKin() {
  // Rebuild the settings row when what it lists changes (active sample, its gates and parameters), unless you are typing in it.
  const sa = samples.get(S.active), fk = [S.active, sa && sa.state, sa && sa.params && sa.params.map(q => q.name).join(), gatesOf(S.active).map(g => g.id + g.name).join(), S.folders.length].join('|');
  if (fk !== kinFormKey && !$('#kinForm').contains(document.activeElement)) { kinFormKey = fk; kinForm(); }
  const c = kcfg();
  const files = c.folder ? kinFiles(c) : [], sel = new Set(c.sel || []), chosen = files.filter(f => sel.has(f));
  // Only selected samples are loaded and computed.
  chosen.forEach(f => { sampleOf(f); if (c.base === 'pair') { const b = pairOf(f); if (b) sampleOf(b); } });
  kinRows = c.param ? chosen.map(f => kinRow(f, c)) : chosen.map(f => ({ path: f, name: baseName(f), why: 'choose a parameter' }));
  renderKin(c, files);
}
function setView(v) {
  view = v;
  $('#plotsPane').hidden = v !== 'plots'; $('#kinView').hidden = v !== 'kin';
  document.querySelectorAll('#views button').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  if (v === 'kin') { kinFormKey = ''; runKin(); }
}
function kinForm() {
  const c = kcfg(), box = $('#kinForm'), s = samples.get(S.active);
  box.replaceChildren();
  const put = (k, v) => { S.kin[k] = v; save(); scheduleKin(); };
  const field = (label, ...nodes) => { const l = el('label', 'kf'); l.append(el('span', '', label), ...nodes); box.append(l); return l; };
  const num = (k, w, ph) => { const i = el('input'); i.type = 'number'; i.step = 'any'; i.style.width = w + 'px'; i.value = c[k] ?? ''; if (ph) i.placeholder = ph; i.onchange = () => put(k, i.value === '' ? null : +i.value); return i; };
  // Parameter: derived ones of the active sample first, then measured.
  const ps = el('select'), names = new Set();
  if (s && s.state === 'ok') {
    const gd = el('optgroup'); gd.label = 'Derived'; const gm = el('optgroup'); gm.label = 'Measured';
    s.params.forEach(q => { (q.derived ? gd : gm).append(new Option(q.derived ? q.name : paramText(q), q.name)); names.add(q.name); });
    if (gd.children.length) ps.append(gd); ps.append(gm);
  }
  if (c.param && !names.has(c.param)) ps.prepend(new Option(c.param, c.param));
  if (!c.param) ps.prepend(new Option('Choose a parameter', ''));
  ps.value = c.param || ''; ps.onchange = () => put('param', ps.value || null);
  field('Parameter', ps);
  const pp = el('select');
  pp.append(new Option('All Events', ''));
  if (S.active) (function walk(par, d) { gatesOf(S.active).filter(g => (g.parent || null) === par).forEach(g => { pp.append(new Option('  '.repeat(d) + g.name, g.id)); walk(g.id, d + 1); }); })(null, 0);
  if (c.pop && !gate(S.active, c.pop)) pp.append(new Option('(gate ' + c.pop + ')', c.pop));
  pp.value = c.pop || ''; pp.onchange = () => put('pop', pp.value || null);
  pp.title = 'Matched in each sample by gate, as Apply gating copies them';
  field('Population', pp);
  const gb = el('select');
  gb.append(new Option('None', ''));
  groupRules().forEach(r => gb.append(new Option(r.name, r.name)));
  gb.value = groupRules().some(r => r.name === c.groupBy) ? c.groupBy : '';
  gb.onchange = () => put('groupBy', gb.value);
  const gr = el('button', '', 'Rules…'); gr.type = 'button'; gr.title = 'Edit how cell, antigen, concentration and other properties are found in sample names';
  gr.onclick = groupDialog;
  field('Group by', gb, gr);
  const fs = el('select');
  S.folders.forEach(f => fs.append(new Option(f.tree.name, f.path)));
  fs.value = c.folder || ''; fs.onchange = () => { S.kin.filter = null; S.kin.base = null; put('folder', fs.value); kinForm(); };
  const ft = el('input'); ft.value = c.filter || ''; ft.placeholder = 'any'; ft.style.width = '90px'; ft.oninput = () => put('filter', ft.value);
  field('Samples in', fs, el('span', 'kx', 'with names containing'), ft);
  const bm = el('select');
  bm.append(new Option('Paired _baseline file', 'pair'), new Option('Time window in the same file', 'window'));
  bm.value = c.base; bm.onchange = () => { put('base', bm.value); kinForm(); };
  const bw = el('span', 'kx'); bw.append(num('b0', 60), el('span', '', 'to'), num('b1', 60), el('span', '', 's'));
  bw.hidden = c.base !== 'window';
  field('Baseline (R0)', bm, bw);
  field('Analysis window', num('s0', 60, 'auto'), el('span', 'kx', 'to'), num('s1', 60, 'end'), el('span', 'kx', 's')).title =
    'Where peak, AUC, median and responders are measured. Empty start means the end of the baseline window (or the start of the file with a paired baseline); empty end means the end of the file.';
  const pc = el('select');
  [90, 95, 99].forEach(v => pc.append(new Option(v + 'th percentile of baseline', 'p' + v)));
  [1.5, 2, 3].forEach(v => pc.append(new Option(v + ' × R0', 'f' + v)));
  pc.value = c.resp; pc.onchange = () => put('resp', pc.value);
  field('Bin', num('bin', 50), el('span', 'kx', 's'));
  field('Responder above', pc);
  const ex = el('button', '', 'Export CSV'); ex.type = 'button'; ex.onclick = exportKin;
  box.append(ex);
}
const KCOLS = [
  ['n', 'Events', 'Events in the population with a value'],
  ['R0', 'R0', 'Median of the baseline'],
  ['peak', 'Peak', 'Highest 3-bin moving average of the binned median, in the analysis window'],
  ['fold', 'Peak / R0', 'Peak divided by R0'],
  ['ttp', 'Time to peak (s)', 'From the start of the analysis window'],
  ['mfold', 'Median / R0', 'Median of all events in the analysis window, divided by R0'],
  ['auc', 'AUC', 'Area of (binned median / R0 − 1) over the analysis window, in fold × seconds'],
  ['thrFold', 'Threshold / R0', 'The responder threshold as a multiple of R0'],
  ['resp', '% responders', 'Events in the analysis window above the responder threshold'],
];
// Result columns plus one column per grouping property ('g:<name>'), properties first.
const kinCols = () => groupRules().map(r => ['g:' + r.name, r.name, 'Found in the sample name by the grouping rules (Tools > Kinetics grouping)']).concat(KCOLS);
const kinVal = (r, k) => k.startsWith('g:') ? (r.keys || {})[k.slice(2)] : r[k];
// Split paths into [value, paths] groups by the Group by property, sorted; one unnamed group when grouping is off.
function kinGroups(paths, by) {
  if (!by) return [[undefined, paths]];
  const rules = groupRules(), m = new Map();
  paths.forEach(p => { const v = extractKeys(baseName(p), rules)[by] ?? null; if (!m.has(v)) m.set(v, []); m.get(v).push(p); });
  return [...m.entries()].sort((a, b) => groupCmp(a[0], b[0]));
}
const kfmt = (k, v) => k.startsWith('g:') ? (v == null ? '–' : v) : !isFinite(v) ? '–' : k === 'n' ? v.toLocaleString() : k === 'ttp' ? v.toFixed(0) : k === 'resp' ? v.toFixed(1) : k === 'auc' ? v.toFixed(1) : (+v.toPrecision(3)).toString();
function kinMove(toSel) {
  const from = toSel ? kinTick.un : kinTick.sel, sel = new Set(S.kin.sel || []);
  if (!from.size) return;
  from.forEach(p => toSel ? sel.add(p) : sel.delete(p));
  from.clear();
  S.kin.sel = [...sel]; save(); runKin();
}
// A header checkbox that ticks every row of a list; indeterminate when only some are ticked.
function allBox(paths, tick, label) {
  const c = el('input'); c.type = 'checkbox'; c.setAttribute('aria-label', label); c.title = label;
  const k = paths.filter(p => tick.has(p)).length;
  c.checked = paths.length > 0 && k === paths.length; c.indeterminate = k > 0 && k < paths.length; c.disabled = !paths.length;
  c.dataset.paths = JSON.stringify(paths);
  c.onchange = () => { paths.forEach(p => c.checked ? tick.add(p) : tick.delete(p)); kinTicksUI(); };
  return c;
}
function rowBox(p, tick, name) {
  const c = el('input'); c.type = 'checkbox'; c.checked = tick.has(p); c.setAttribute('aria-label', 'Tick ' + name);
  c.onclick = e => e.stopPropagation();
  c.onchange = () => { c.checked ? tick.add(p) : tick.delete(p); kinTicksUI(); };
  return c;
}
// Reflect kinTick in the rows, header boxes and move buttons without rebuilding the lists
// (rebuilding would replace the row under the mouse and swallow double-clicks).
function kinTicksUI() {
  for (const [id, tick] of [['#kinUn', kinTick.un], ['#kinSel', kinTick.sel]]) {
    const rows = [...document.querySelectorAll(id + ' .krow[data-path]')], paths = rows.map(r => r.dataset.path);
    rows.forEach(r => { const on = tick.has(r.dataset.path); r.classList.toggle('on', on); r.querySelector('input').checked = on; });
    document.querySelectorAll(id + ' input[data-paths]').forEach(a => {
      const ps = JSON.parse(a.dataset.paths), k = ps.filter(p => tick.has(p)).length;
      a.checked = ps.length > 0 && k === ps.length; a.indeterminate = k > 0 && k < ps.length;
    });
  }
  const u = kinTick.un.size, v = kinTick.sel.size, n = x => x + (x === 1 ? ' sample' : ' samples');
  $('#kinAdd').disabled = !u; $('#kinRemove').disabled = !v;
  $('#kinAdd').title = u ? 'Move ' + n(u) + ' to Selected' : 'Tick samples under Unselected first';
  $('#kinRemove').title = v ? 'Move ' + n(v) + ' back to Unselected' : 'Tick samples under Selected first';
}
let kinFilesShown = [];
function renderKin(c, files) {
  if (files) kinFilesShown = files; else files = kinFilesShown;  // null: only ticks changed, reuse the last list
  const note = $('#kinNote'), sel = new Set(c.sel || []), chosen = files.filter(f => sel.has(f)), rest = files.filter(f => !sel.has(f));
  // Forget ticks on samples that are no longer in that list.
  [...kinTick.sel].forEach(p => { if (!chosen.includes(p)) kinTick.sel.delete(p); });
  [...kinTick.un].forEach(p => { if (!rest.includes(p)) kinTick.un.delete(p); });
  const ok = kinRows.filter(r => !r.why);
  if (!c.param) note.textContent = 'Choose a parameter. A derived ratio, made in the Parameters panel, is the usual choice.';
  else if (!files.length) note.textContent = 'No samples in this folder match "' + (c.filter || '') + '".';
  else note.textContent = 'Median ' + c.param + ' in ' + (+c.bin || 5) + ' s bins, divided by R0 (' + (c.base === 'pair' ? 'median of the paired _baseline file' : 'median between ' + c.b0 + ' and ' + c.b1 + ' s') + '). '
    + (String(c.resp)[0] === 'f' ? 'Responders are events above ' + c.resp.slice(1) + ' × R0.'
      : 'Responders are events above the ' + c.resp.slice(1) + 'th percentile of the baseline, so about ' + (100 - +c.resp.slice(1)) + '% is the level with no response.'
        + (ok.some(r => r.thrFold > 3) ? ' In some samples that threshold is over 3 × R0, which usually means debris or dead cells in the baseline: gate the population or use a threshold relative to R0.' : ''));

  // Unselected: names only.
  const uh = $('#kinUn .khead'), ub = $('#kinUn .kbody');
  uh.replaceChildren(allBox(rest, kinTick.un, 'Tick all unselected samples'), el('span', 'kt', 'Unselected'), el('span', 'kc', String(rest.length)));
  ub.replaceChildren();
  if (!rest.length) ub.append(el('div', 'empty', files.length ? 'Every sample is selected.' : 'No samples.'));
  const by = c.groupBy && groupRules().some(r => r.name === c.groupBy) ? c.groupBy : '';
  const gLabel = v => (v === null ? '(no ' + by + ')' : by + ': ' + v);
  kinGroups(rest, by).forEach(([v, ps]) => {
    if (v !== undefined) {
      const g = el('div', 'kgroup');
      g.append(allBox(ps, kinTick.un, 'Tick every unselected sample with ' + gLabel(v)), el('span', 'kt', gLabel(v)), el('span', 'kc', String(ps.length)));
      ub.append(g);
    }
    ps.forEach(p => unRow(p));
  });
  function unRow(p) {
    const r = el('div', 'krow' + (kinTick.un.has(p) ? ' on' : '')), nm = baseName(p);
    r.append(rowBox(p, kinTick.un, nm), el('span', 'nm', nm));
    r.title = p + '\nClick to tick; double-click to select it.';
    r.dataset.path = p;
    r.onclick = () => { kinTick.un.has(p) ? kinTick.un.delete(p) : kinTick.un.add(p); kinTicksUI(); };
    r.ondblclick = () => { kinTick.un.clear(); kinTick.un.add(p); kinMove(true); };
    ub.append(r);
  }

  // Selected: table with the results; columns can be hidden.
  const allCols = kinCols(), hide = new Set((c.hide || []).filter(k => allCols.some(x => x[0] === k))), cols = allCols.filter(([k]) => !hide.has(k));
  const rules = groupRules();
  kinRows.forEach(r => { r.keys = extractKeys(r.name, rules); });
  const sh = $('#kinSel .khead'), tbl = $('#kinTable');
  const colBtn = el('button', 'kcolbtn', 'Columns'); colBtn.type = 'button';
  colBtn.title = 'Show or hide result columns'; colBtn.setAttribute('aria-haspopup', 'true');
  colBtn.textContent = hide.size ? 'Columns (' + (allCols.length - hide.size) + ' of ' + allCols.length + ')' : 'Columns';
  colBtn.onclick = e => { e.stopPropagation(); kinColMenu(colBtn); };
  sh.replaceChildren(allBox(chosen, kinTick.sel, 'Tick all selected samples'), el('span', 'kt', 'Selected'), el('span', 'kc', String(chosen.length)), colBtn);
  tbl.replaceChildren();
  if (!chosen.length) {
    $('#kinSel .kempty').hidden = false;
    $('#kinSel .kempty').textContent = files.length ? 'No samples selected. Tick samples under Unselected and click Add, or double-click one.' : '';
  } else {
    $('#kinSel .kempty').hidden = true;
    const hr = el('tr'); hr.append(el('th', ''), el('th', ''), el('th', '', 'Sample'));
    cols.forEach(([k, h, tip]) => { const th = el('th', k.startsWith('g:') ? 'g' : 'n', h); th.title = tip; hr.append(th); });
    const th = el('thead'); th.append(hr); tbl.append(th);
    const tb = el('tbody'), byPath = new Map(kinRows.map(r => [r.path, r])), shown = [];
    kinGroups(chosen, by).forEach(([v, ps]) => {
      if (v !== undefined) {
        const tr = el('tr', 'kgroup'), td = el('td');
        td.colSpan = 3 + cols.length;
        td.append(allBox(ps, kinTick.sel, 'Tick every selected sample with ' + gLabel(v)), el('span', 'kt', gLabel(v)), el('span', 'kc', String(ps.length)));
        tr.append(td); tb.append(tr);
      }
      ps.forEach(p => { if (byPath.has(p)) { shown.push(byPath.get(p)); selRow(byPath.get(p)); } });
    });
    // Colours follow the order shown, so a group's curves sit next to each other in the legend.
    ok.splice(0, ok.length, ...shown.filter(r => !r.why));
    ok.forEach((r, i) => { r.color = COLORS[i % COLORS.length]; tb.querySelector('tr[data-path="' + CSS.escape(r.path) + '"] .sw').style.background = r.color; });
    function selRow(r) {
      const tr = el('tr', 'krow' + (kinTick.sel.has(r.path) ? ' on' : '')), sw = el('span', 'sw');
      const tdc = el('td'); tdc.append(rowBox(r.path, kinTick.sel, r.name));
      const td0 = el('td'); td0.append(sw);
      const nm = el('td', 'kname', r.name);
      tr.title = r.path + (r.base ? '\nBaseline: ' + r.base : '') + (r.baseNote ? ' (' + r.baseNote + ')' : '') + '\nClick to tick; double-click to unselect it.';
      tr.append(tdc, td0, nm);
      if (r.why) {
        const gc = cols.filter(([k]) => k.startsWith('g:'));
        gc.forEach(([k]) => tr.append(el('td', 'g', kfmt(k, kinVal(r, k)))));
        const td = el('td', 'why', r.why); td.colSpan = Math.max(1, cols.length - gc.length); tr.append(td);
      }
      else cols.forEach(([k]) => tr.append(el('td', k.startsWith('g:') ? 'g' : 'n', kfmt(k, kinVal(r, k)))));
      tr.dataset.path = r.path;
      tr.onclick = () => { kinTick.sel.has(r.path) ? kinTick.sel.delete(r.path) : kinTick.sel.add(r.path); kinTicksUI(); };
      tr.ondblclick = () => { kinTick.sel.clear(); kinTick.sel.add(r.path); kinMove(false); };
      tb.append(tr);
    }
    tbl.append(tb);
  }
  kinTicksUI();
  drawKin(ok, c);
}
function kinColMenu(anchor) {
  const old = $('#kinColMenu');
  if (old) { old.remove(); return; }
  const m = el('div'); m.id = 'kinColMenu'; m.setAttribute('role', 'menu');
  const hide = new Set(S.kin.hide || []);
  // Re-render (the header and its button are rebuilt), then reopen the menu on the new button.
  const set = h => { S.kin.hide = [...h]; save(); m.remove(); renderKin(kcfg(), null); kinColMenu($('#kinSel .kcolbtn')); };
  const top = el('div', 'kcm-top'), all = el('button', '', 'Show all'), none = el('button', '', 'Hide all');
  all.type = none.type = 'button';
  all.onclick = () => set(new Set()); none.onclick = () => set(new Set(kinCols().map(k => k[0])));
  top.append(all, none); m.append(top);
  kinCols().forEach(([k, h, tip], i, a) => {
    if (i > 0 && k.startsWith('g:') !== a[i - 1][0].startsWith('g:')) m.append(el('div', 'kcm-sep'));
    const l = el('label'), c = el('input'); c.type = 'checkbox'; c.checked = !hide.has(k);
    c.onchange = () => { c.checked ? hide.delete(k) : hide.add(k); set(hide); };
    l.title = tip; l.append(c, el('span', '', h)); m.append(l);
  });
  anchor.after(m);
}
document.addEventListener('pointerdown', e => { const m = $('#kinColMenu'); if (m && !e.target.closest('#kinColMenu, .kcolbtn')) m.remove(); }, true);
$('#kinAdd').onclick = () => kinMove(true);
$('#kinRemove').onclick = () => kinMove(false);
function drawKin(rows, c) {
  const cv = $('#kinChart'), wrap = cv.parentElement, dpr = window.devicePixelRatio || 1;
  const W = Math.max(300, wrap.clientWidth - 2), H = 260, L = 52, R = 14, Tp = 10, B = 34;
  cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + 'px'; cv.style.height = H + 'px';
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  if (!rows.length) {
    ctx.fillStyle = '#8a95a1'; ctx.font = '13px "Open Sans", system-ui, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText((S.kin.sel || []).length ? 'No results to plot for the selected samples.' : 'Select samples below to plot them here.', W / 2, H / 2);
    return;
  }
  let x0 = Infinity, x1 = -Infinity, y0 = 1, y1 = 1;
  rows.forEach(r => r.curve.cx.forEach((x, i) => { const y = r.curve.fy[i]; if (!isFinite(y)) return; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }));
  if (!(x1 > x0)) x1 = x0 + 1;
  const pad = (y1 - y0) * 0.08 || 0.05; y0 -= pad; y1 += pad;
  const px = x => L + (x - x0) / (x1 - x0) * (W - L - R), py = y => Tp + (1 - (y - y0) / (y1 - y0)) * (H - Tp - B);
  // analysis window and baseline window
  const s0 = rows[0].s0, s1 = rows[0].s1;
  ctx.fillStyle = 'rgba(11,107,203,.06)'; ctx.fillRect(px(Math.max(s0, x0)), Tp, px(Math.min(s1, x1)) - px(Math.max(s0, x0)), H - Tp - B);
  if (c.base === 'window') { ctx.fillStyle = 'rgba(0,0,0,.06)'; ctx.fillRect(px(Math.max(c.b0, x0)), Tp, Math.max(0, px(Math.min(c.b1, x1)) - px(Math.max(c.b0, x0))), H - Tp - B); }
  ctx.strokeStyle = '#9aa5b1'; ctx.lineWidth = 1; ctx.font = '11px "Open Sans", system-ui, sans-serif'; ctx.fillStyle = '#66727f';
  ctx.beginPath(); ctx.moveTo(L, Tp); ctx.lineTo(L, H - B); ctx.lineTo(W - R, H - B); ctx.stroke();
  ticks('lin', x0, x1).major.forEach(t => { const x = px(t.u); ctx.beginPath(); ctx.moveTo(x, H - B); ctx.lineTo(x, H - B + 4); ctx.stroke(); ctx.textAlign = 'center'; ctx.fillText(t.t, x, H - B + 15); });
  ticks('lin', y0, y1).major.forEach(t => { const y = py(t.u); ctx.beginPath(); ctx.moveTo(L - 4, y); ctx.lineTo(L, y); ctx.stroke(); ctx.textAlign = 'right'; ctx.fillText(t.t, L - 6, y + 4); });
  ctx.textAlign = 'center'; ctx.fillText('Time (s)', L + (W - L - R) / 2, H - 4);
  ctx.save(); ctx.translate(12, Tp + (H - Tp - B) / 2); ctx.rotate(-Math.PI / 2); ctx.fillText(c.param + ' / R0', 0, 0); ctx.restore();
  ctx.setLineDash([4, 3]); ctx.beginPath(); ctx.moveTo(L, py(1)); ctx.lineTo(W - R, py(1)); ctx.stroke(); ctx.setLineDash([]);
  rows.forEach(r => {
    ctx.strokeStyle = r.color; ctx.lineWidth = 1.5; ctx.beginPath();
    let on = false;
    r.curve.cx.forEach((x, i) => { const y = r.curve.fy[i]; if (!isFinite(y)) { on = false; return; } on ? ctx.lineTo(px(x), py(y)) : ctx.moveTo(px(x), py(y)); on = true; });
    ctx.stroke();
  });
}
function exportKin() {
  if (!kinRows.length) { note = 'Nothing to export: select samples in the Kinetics view first.'; refresh(); return; }
  const c = kcfg(), q = v => /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  const pop = c.pop ? (gate(S.active, c.pop) || {}).name || c.pop : 'All Events';
  const lines = ['# FlowGrid kinetics: parameter ' + c.param + '; population ' + pop + '; baseline ' + (c.base === 'pair' ? 'paired _baseline file' : c.b0 + '-' + c.b1 + ' s') + '; bin ' + c.bin + ' s; responder threshold ' + (String(c.resp)[0] === 'f' ? c.resp.slice(1) + ' x R0' : c.resp.slice(1) + 'th percentile of baseline'),
    ['sample', 'file', 'baseline', ...kinCols().map(k => k[1]), 'note'].map(q).join(',')];
  const rules = groupRules();
  kinRows.forEach(r => {
    const keys = extractKeys(r.name, rules);
    lines.push([r.name, r.path, r.base || '', ...kinCols().map(([k]) => k.startsWith('g:') ? keys[k.slice(2)] || '' : r.why || !isFinite(r[k]) ? '' : String(r[k])), r.why || r.baseNote || ''].map(q).join(','));
  });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\n') + '\n'], { type: 'text/csv' }));
  a.download = 'flowgrid-kinetics-' + (c.param || 'param').replace(/[^\w.-]+/g, '_') + '.csv';
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
document.querySelectorAll('#views button').forEach(b => b.onclick = () => setView(b.dataset.view));
window.addEventListener('resize', () => { if (view === 'kin') scheduleKin(); });

/* ---------------- tools menu ---------------- */
const toolsMenu = open => {
  $('#toolsMenu').hidden = !open; $('#toolsBtn').setAttribute('aria-expanded', open); $('#toolsBtn').classList.toggle('on', open);
  if (open) {
    $('#tPrefix').focus();
  }
};
$('#toolsBtn').onclick = () => toolsMenu($('#toolsMenu').hidden);
$('#tPrefix').onclick = () => { toolsMenu(false); prefixDialog(); };
$('#tGroup').onclick = () => { toolsMenu(false); groupDialog(); };
$('#treeGroup').onchange = () => { S.treeGroupBy = $('#treeGroup').value; save(); renderTree(); headers(); refresh(); };
$('#toolsMenu').onkeydown = e => {
  const items = [...$('#toolsMenu').querySelectorAll('button:not(:disabled)')], i = items.indexOf(document.activeElement);
  if (e.key === 'Escape') { e.stopPropagation(); toolsMenu(false); $('#toolsBtn').focus(); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus(); }
};
document.addEventListener('pointerdown', e => { if (!$('#toolsMenu').hidden && !e.target.closest('.toolswrap')) toolsMenu(false); }, true);
function namesChanged() { renderTree(); headers(); refresh(true); if (view === 'kin') { kinFormKey = ''; runKin(); } }

/* Repeated prefixes: offered for hiding when folders are added or an analysis is opened. */
function repeatedPrefixes(folders) {
  const out = [];
  for (const fp of folders) {
    const paths = fileOrder.filter(p => fileInfo.get(p).root === fp), names = paths.map(baseName);  // names as shown now
    if (names.length < 2) continue;
    let pre = names[0];
    for (const n of names) while (pre && !n.startsWith(pre)) pre = pre.slice(0, -1);
    const k = pre.lastIndexOf('_');
    if (k < 1) continue;
    pre = pre.slice(0, k + 1);
    if ((S.hidePrefixes || []).includes(pre) || (S.prefixDeclined || []).includes(pre) || names.some(n => n.length <= pre.length)) continue;
    const f = S.folders.find(x => x.path === fp), o = out.find(x => x.prefix === pre);
    if (o) { o.n += names.length; o.where.push(f.tree.name); } else out.push({ prefix: pre, n: names.length, where: [f.tree.name] });
  }
  return out;
}
// A prefix every raw file name in these folders starts with that is already hidden or was declined,
// so the user still hears that it was noticed. Returns a status message or ''.
function knownPrefixNote(folders) {
  const names = folders.flatMap(fp => fileOrder.filter(p => fileInfo.get(p).root === fp).map(p => fileInfo.get(p).name.replace(/\.fcs$/i, '')));
  if (names.length < 2) return '';
  const all = pre => pre && names.every(n => n.startsWith(pre) && n.length > pre.length);
  const hid = (S.hidePrefixes || []).find(all), dec = (S.prefixDeclined || []).find(all);
  const n = names.length + ' file names';
  if (hid) return 'All ' + n + ' start with ' + hid + ', which is already hidden in sample names (Tools > Hide name prefixes).';
  if (dec) return 'All ' + n + ' start with ' + dec + '. You chose to keep showing it; to hide it, use Tools > Hide name prefixes.';
  return '';
}
function offerPrefixes(folders) {
  const found = repeatedPrefixes(folders), dlg = $('#autoPxDlg'), list = $('#apList');
  if (!found.length) { const m = knownPrefixNote(folders); if (m) { note = m; refresh(); } }
  if (!found.length || dlg.open) return;
  list.replaceChildren();
  found.forEach(f => {
    const l = el('label', 'apitem'), c = el('input'); c.type = 'checkbox'; c.checked = true; c.dataset.prefix = f.prefix;
    l.append(c, el('code', '', f.prefix), el('span', 'mute', 'starts all ' + f.n + ' file names in ' + f.where.join(', ')));
    list.append(l);
  });
  $('#apText').textContent = found.length === 1 ? 'Every file in this folder starts with the same text. Hide it in sample names?' : 'The files in these folders start with the same text. Hide it in sample names?';
  const done = hide => {
    list.querySelectorAll('input').forEach(c => {
      const p = c.dataset.prefix;
      if (hide && c.checked) S.hidePrefixes = (S.hidePrefixes || []).concat(p);
      else if (!(S.prefixDeclined || []).includes(p)) S.prefixDeclined = (S.prefixDeclined || []).concat(p);
    });
    save(); dlg.close(); namesChanged();
  };
  $('#apOk').onclick = () => done(true);
  $('#apNo').onclick = () => done(false);
  dlg.oncancel = e => { e.preventDefault(); done(false); };
  dlg.showModal();
}

/* Tool: hide name prefixes */
function suggestPrefixes() {
  // Longest common start of the file names in each folder, cut back to just after an underscore.
  const out = [];
  for (const f of S.folders) {
    const names = fileOrder.filter(p => fileInfo.get(p).root === f.path).map(p => fileInfo.get(p).name.replace(/\.fcs$/i, ''));
    if (names.length < 2) continue;
    let pre = names[0];
    for (const n of names) while (!n.startsWith(pre)) pre = pre.slice(0, -1);
    const k = pre.lastIndexOf('_');
    if (k > 0 && !out.includes(pre.slice(0, k + 1))) out.push(pre.slice(0, k + 1));
  }
  return out;
}
function prefixDialog() {
  const dlg = $('#prefixDlg'), ta = $('#pxText'), prev = $('#pxPrev'), info = $('#pxSugInfo');
  ta.value = (S.hidePrefixes || []).join('\n'); info.textContent = '';
  const list = () => ta.value.split('\n').map(x => x.replace(/^\s+|\s+$/g, '')).filter(Boolean);
  const show = () => {
    const pre = list(), apply = n => { for (const p of pre) if (n.startsWith(p) && n.length > p.length) n = n.slice(p.length); return n; };
    prev.replaceChildren();
    const hr = el('tr'); hr.append(el('th', '', 'File name'), el('th', '', 'Shown as')); prev.append(hr);
    const files = fileOrder.slice(0, 12);
    if (!files.length) { const tr = el('tr'), td = el('td', 'mute', 'Add a folder to see a preview.'); td.colSpan = 2; tr.append(td); prev.append(tr); }
    files.forEach(p => {
      const fi = fileInfo.get(p), raw = fi.name.replace(/\.fcs$/i, ''), dir = p.split('/').slice(-2, -1)[0];
      const base = dir && raw.startsWith(dir + '_') ? raw.slice(dir.length + 1) : raw;
      const tr = el('tr'); tr.append(el('td', 'mono', raw), el('td', 'mono', apply(base))); prev.append(tr);
    });
    if (fileOrder.length > 12) { const tr = el('tr'), td = el('td', 'mute', 'and ' + (fileOrder.length - 12) + ' more'); td.colSpan = 2; tr.append(td); prev.append(tr); }
  };
  ta.oninput = show;
  $('#pxSuggest').onclick = () => {
    const sug = suggestPrefixes().filter(x => !list().includes(x));
    if (!sug.length) { info.textContent = 'No common prefix found beyond what is listed.'; return; }
    ta.value = list().concat(sug).join('\n'); info.textContent = 'Added ' + sug.join(', ') + '.'; show();
  };
  $('#pxOk').onclick = () => { S.hidePrefixes = list(); S.prefixDeclined = (S.prefixDeclined || []).filter(x => !S.hidePrefixes.includes(x)); save(); dlg.close(); namesChanged(); };
  $('#pxCancel').onclick = () => dlg.close();
  show(); dlg.showModal(); ta.focus();
}

/* Tool: group samples by keywords in their names (used by Kinetics) */
// Rules run top to bottom on the displayed name; each takes its match out of the name before the next.
const GROUP_RULES0 = [
  { name: 'Cell / condition', how: 'first', arg: '' },
  { name: 'Concentration', how: 'unit', arg: 'nM, pM, uM' },
  { name: 'Antigen', how: 'start', arg: '36g' },
];
const GROUP_HOW = [['first', 'First keyword (before the first _)'], ['unit', 'Number followed by a unit'], ['start', 'Keyword starting with'], ['regex', 'Pattern (regular expression)']];
const escRe = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const groupRules = () => (S.kin.groups && S.kin.groups.rules) || GROUP_RULES0;
function ruleRe(r) {
  if (r.how === 'first') return /^_*([^_]+)/;
  if (r.how === 'unit') {
    const u = (r.arg || '').split(/[,\s]+/).filter(Boolean).map(escRe);
    if (!u.length) throw new Error('List at least one unit, for example nM, pM, uM.');
    return new RegExp('(\\d+(?:\\.\\d+)?\\s?(?:' + u.join('|') + '))(?![A-Za-z])');
  }
  if (r.how === 'start') {
    if (!r.arg) throw new Error('Enter the text the keyword starts with, for example 36g.');
    return new RegExp(escRe(r.arg) + '_?([^_]+)');
  }
  if (!r.arg) throw new Error('Enter a pattern.');
  try { return new RegExp(r.arg); } catch (e) { throw new Error('This pattern is not valid: ' + e.message); }
}
function extractKeys(name, rules) {
  let rest = name;
  const out = {};
  for (const r of rules) {
    let re;
    try { re = ruleRe(r); } catch (e) { out[r.name] = null; continue; }
    const m = re.exec(rest);
    if (!m || !m[0]) { out[r.name] = null; continue; }
    out[r.name] = (m[1] != null ? m[1] : m[0]).trim() || null;
    rest = rest.slice(0, m.index) + '_' + rest.slice(m.index + m[0].length);
  }
  out._rest = rest.split('_').filter(Boolean).join('_');
  return out;
}
const UNIT_M = { pM: 1e-12, nM: 1e-9, uM: 1e-6, 'µM': 1e-6, mM: 1e-3, M: 1 };
// Sort group values: concentrations by amount, everything else in natural order; missing values last.
function groupCmp(a, b) {
  if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1;
  const ca = /^(\d+(?:\.\d+)?)\s?(pM|nM|uM|µM|mM|M)$/.exec(a), cb = /^(\d+(?:\.\d+)?)\s?(pM|nM|uM|µM|mM|M)$/.exec(b);
  if (ca && cb) return ca[1] * UNIT_M[ca[2]] - cb[1] * UNIT_M[cb[2]];
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}
function groupDialog() {
  const dlg = $('#groupDlg'), box = $('#grRules'), prev = $('#grPrev');
  let rules = JSON.parse(JSON.stringify(groupRules()));
  // Preview the Kinetics folder in the Kinetics view, otherwise the active sample's folder.
  const fld = view === 'kin' ? kcfg().folder : S.active && fileInfo.has(S.active) ? fileInfo.get(S.active).root : S.folders[0] && S.folders[0].path;
  const files = fileOrder.filter(p => fileInfo.get(p).root === fld);
  const showPrev = () => {
    prev.replaceChildren();
    const res = files.map(p => [p, extractKeys(baseName(p), rules)]);
    const hr = el('tr'); hr.append(el('th', '', 'Sample'));
    rules.forEach(r => { const n = res.filter(([, x]) => x[r.name] != null).length, th = el('th', '', r.name || '(no name)'); th.append(el('small', '', n + ' of ' + res.length)); hr.append(th); });
    hr.append(el('th', '', 'Left over'));
    prev.append(hr);
    res.forEach(([p, x]) => {
      const tr = el('tr'); tr.append(el('td', 'mono', baseName(p)));
      rules.forEach(r => tr.append(el('td', x[r.name] == null ? 'miss' : 'mono', x[r.name] == null ? 'none' : x[r.name])));
      tr.append(el('td', 'mono rest', x._rest));
      prev.append(tr);
    });
    if (!files.length) { const tr = el('tr'), td = el('td', 'mute', 'No samples in the Kinetics folder.'); td.colSpan = rules.length + 2; tr.append(td); prev.append(tr); }
    // rule errors and duplicate names
    box.querySelectorAll('.grerr').forEach((e, i) => {
      const r = rules[i]; let m = '';
      try { ruleRe(r); } catch (er) { m = er.message; }
      if (!m && !r.name.trim()) m = 'Give this property a name.';
      if (!m && rules.findIndex(o => o.name.trim() === r.name.trim()) !== i) m = 'Another property already has this name.';
      e.textContent = m;
    });
    $('#grOk').disabled = rules.some((r, i) => { try { ruleRe(r); } catch (e) { return true; } return !r.name.trim() || rules.findIndex(o => o.name.trim() === r.name.trim()) !== i; });
  };
  const build = () => {
    box.replaceChildren();
    rules.forEach((r, i) => {
      const row = el('div', 'grrule'), num = el('span', 'grn', String(i + 1));
      const nm = el('input'); nm.value = r.name; nm.placeholder = 'Property name'; nm.setAttribute('aria-label', 'Property name');
      nm.oninput = () => { r.name = nm.value; showPrev(); };
      const how = el('select'); GROUP_HOW.forEach(([k, t]) => how.append(new Option(t, k))); how.value = r.how;
      how.onchange = () => { r.how = how.value; if (r.how === 'first') r.arg = ''; build(); };
      const arg = el('input'); arg.value = r.arg || ''; arg.spellcheck = false; arg.setAttribute('aria-label', 'Rule text');
      arg.placeholder = { unit: 'nM, pM, uM', start: '36g', regex: 'e.g. _(\\d+)$', first: '' }[r.how];
      arg.hidden = r.how === 'first';
      arg.title = { unit: 'Units, separated by commas. Matches a number directly followed by one of them, e.g. 50nM.', start: 'Text the keyword starts with. An _ right after it is skipped; the value is what follows, up to the next _.', regex: 'A JavaScript regular expression. The value is its first group in ( ), or the whole match.' }[r.how] || '';
      arg.oninput = () => { r.arg = arg.value; showPrev(); };
      const btn = (t, tip, f, dis) => { const b = el('button', 'grb', t); b.type = 'button'; b.title = tip; b.setAttribute('aria-label', tip); b.disabled = !!dis; b.onclick = f; return b; };
      row.append(num, nm, how, arg,
        btn('↑', 'Move up', () => { [rules[i - 1], rules[i]] = [rules[i], rules[i - 1]]; build(); }, i === 0),
        btn('↓', 'Move down', () => { [rules[i + 1], rules[i]] = [rules[i], rules[i + 1]]; build(); }, i === rules.length - 1),
        btn('×', 'Remove this property', () => { rules.splice(i, 1); build(); }));
      box.append(row, el('div', 'grerr'));
    });
    showPrev();
  };
  $('#grAdd').onclick = () => { rules.push({ name: 'Property ' + (rules.length + 1), how: 'regex', arg: '' }); build(); box.querySelector('.grrule:last-of-type input')?.focus(); };
  $('#grReset').onclick = () => { rules = JSON.parse(JSON.stringify(GROUP_RULES0)); build(); };
  $('#grOk').onclick = () => {
    rules.forEach(r => { r.name = r.name.trim(); });
    S.kin.groups = { rules };
    if (S.kin.groupBy && !rules.some(r => r.name === S.kin.groupBy)) S.kin.groupBy = '';
    if (S.treeGroupBy && !rules.some(r => r.name === S.treeGroupBy)) S.treeGroupBy = '';
    save(); dlg.close(); namesChanged();
  };
  $('#grCancel').onclick = () => dlg.close();
  build(); dlg.showModal();
}

/* ---------------- save and open analysis files ---------------- */
// A session file is the workspace JSON plus {flowgrid: 1, name, saved}. A package is a .zip with
// session.flowgrid.json and data/<folder>/..., its paths written as "@pkg/data/<folder>/...".
const under = (p, root) => { root = root.replace(/\/$/, ''); return p === root || p.startsWith(root + '/'); };
function mapPaths(w, f) {
  const m = p => typeof p === 'string' ? f(p) : p;
  w.folders = (w.folders || []).map(m); w.collapsed = (w.collapsed || []).map(m); w.active = m(w.active);
  (w.gates || []).forEach(g => { g.sample = m(g.sample); });
  (w.derived || []).forEach(d => { d.sample = m(d.sample); });
  (w.plots || []).forEach(p => { p.sample = m(p.sample); });
  if (w.kin && w.kin.folder) w.kin.folder = m(w.kin.folder);
  return w;
}
// Replace path prefixes, longest first, e.g. {"/old/data": "/new/data"}.
const rerooter = map => { const ks = Object.keys(map).sort((a, b) => b.length - a.length); return p => { const k = ks.find(k => under(p, k)); return k ? map[k] + p.slice(k.replace(/\/$/, '').length) : p; }; };
const fmtBytes = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
const safeName = n => n.replace(/[^\w.\- ]+/g, '_').trim() || 'FlowGrid analysis';
function download(href, name) { const a = document.createElement('a'); a.href = href; a.download = name; document.body.append(a); a.click(); a.remove(); }
let lastSaveName = '';
async function saveDialog() {
  const dlg = $('#saveDlg'), nm = $('#sName'), info = $('#sDataInfo'), msg = $('#sMsg'), ok = $('#sOk');
  if (dlg.open) return;
  nm.value = lastSaveName || 'FlowGrid ' + new Date().toISOString().slice(0, 10);
  msg.textContent = ''; msg.className = ''; ok.disabled = false;
  info.textContent = 'Counting files…';
  dlg.showModal(); nm.select();
  try {
    const r = await (await api('/api/package/info', { method: 'POST', body: JSON.stringify({ folders: S.folders.map(f => f.path) }) })).json();
    info.textContent = 'Includes the .fcs files of ' + S.folders.length + (S.folders.length === 1 ? ' folder: ' : ' folders: ') + r.files.toLocaleString() + ' files, ' + fmtBytes(r.bytes) + ' before compression.'
      + (r.missing.length ? ' Missing, so left out: ' + r.missing.join(', ') + '.' : '');
  } catch (e) { info.textContent = 'Could not count the files: ' + e.message; }
  ok.onclick = async () => {
    const name = nm.value.trim() || 'FlowGrid analysis', withData = dlg.querySelector('input[name=sKind]:checked').value === 'zip';
    lastSaveName = name;
    const meta = { flowgrid: 1, name, saved: new Date().toISOString() };
    if (!withData) {
      const url = URL.createObjectURL(new Blob([JSON.stringify(Object.assign(meta, wsData()), null, 1)], { type: 'application/json' }));
      download(url, safeName(name) + '.flowgrid.json'); setTimeout(() => URL.revokeObjectURL(url), 2000);
      dlg.close(); note = 'Saved ' + safeName(name) + '.flowgrid.json to your browser\'s download folder.'; refresh(); return;
    }
    ok.disabled = true; msg.className = ''; msg.textContent = 'Packing the data…';
    try {
      const used = new Set(), folders = S.folders.map(f => {
        const b = safeName(f.tree.name).replace(/[. ]+$/, '') || 'data';
        let a = b, k = 2; while (used.has(a)) a = b + '_' + k++;
        used.add(a); return { path: f.path, arc: 'data/' + a };
      });
      const map = {}; folders.forEach(f => { map[f.path] = '@pkg/' + f.arc; });
      const session = mapPaths(Object.assign(meta, JSON.parse(JSON.stringify(wsData()))), rerooter(map));
      const r = await (await api('/api/package', { method: 'POST', body: JSON.stringify({ name, session, folders }) })).json();
      download('/api/package/' + r.token, safeName(name) + '.zip');
      dlg.close(); note = 'Saved ' + safeName(name) + '.zip (' + fmtBytes(r.bytes) + ') to your browser\'s download folder.'; refresh();
    } catch (e) { msg.className = 'err'; msg.textContent = 'Could not pack the data: ' + e.message; ok.disabled = false; }
  };
  $('#sCancel').onclick = () => dlg.close();
}
function openDialog() {
  const dlg = $('#openDlg'), file = $('#oFile'), msg = $('#oMsg'), ok = $('#oOk'), zipRow = $('#oZip'), dest = $('#oDest'), miss = $('#oMissing');
  if (dlg.open) return;
  file.value = ''; msg.textContent = ''; msg.className = ''; zipRow.hidden = true; miss.replaceChildren(); ok.disabled = true;
  let session = null, isZip = false;
  file.onchange = async () => {
    session = null; ok.disabled = true; msg.textContent = ''; msg.className = ''; miss.replaceChildren();
    const f = file.files[0];
    if (!f) return;
    isZip = /\.zip$/i.test(f.name);
    zipRow.hidden = !isZip;
    if (isZip) { dest.value = '~/flowgrid-data/' + safeName(f.name.replace(/\.zip$/i, '')); ok.disabled = false; return; }
    try {
      session = JSON.parse(await f.text());
      if (!session || !Array.isArray(session.folders) || !Array.isArray(session.gates)) throw new Error('This is not a FlowGrid session file.');
    } catch (e) { msg.className = 'err'; msg.textContent = e instanceof SyntaxError ? 'This file is not valid JSON, so it is not a FlowGrid session file.' : e.message; session = null; return; }
    // Folders that are not where the session says: ask where they are now.
    const gone = [];
    await Promise.all(session.folders.map(async p => { try { await api('/api/ls?path=' + encodeURIComponent(p)); } catch (e) { gone.push(p); } }));
    if (gone.length) {
      miss.append(el('p', 'err', gone.length === 1 ? 'This data folder is not at its saved location. Where is it now? Leave it empty to open without it.' : 'These data folders are not at their saved locations. Where are they now? Leave a field empty to open without that folder.'));
      gone.forEach(p => { const r = el('label', 'fl'), i = el('input'); i.dataset.from = p; i.placeholder = '/path/to/' + p.split('/').pop(); i.spellcheck = false; r.append(el('span', 'mono', p), i); miss.append(r); });
    }
    ok.disabled = false;
  };
  ok.onclick = async () => {
    ok.disabled = true; msg.className = ''; msg.textContent = isZip ? 'Unpacking…' : 'Opening…';
    try {
      let w;
      if (isZip) {
        const r = await (await api('/api/unpack?dest=' + encodeURIComponent(dest.value.trim()), { method: 'POST', body: file.files[0] })).json();
        w = mapPaths(r.session, p => p.startsWith(r.prefix) ? r.dest + '/' + p.slice(r.prefix.length) : p);
      } else {
        const map = {};
        miss.querySelectorAll('input').forEach(i => { if (i.value.trim()) map[i.dataset.from] = i.value.trim().replace(/\/$/, ''); });
        w = mapPaths(session, rerooter(map));
      }
      await api('/api/backup', { method: 'POST', body: JSON.stringify(wsData()) });
      opening = true; clearTimeout(saveT);
      delete w.flowgrid; delete w.saved;
      await api('/api/workspace', { method: 'PUT', body: JSON.stringify(w) });
      sessionStorage.setItem('flowgrid.opened', (w.name || 'the analysis') + (isZip ? ' (data in ' + dest.value.trim() + ')' : ''));
      location.reload();
    } catch (e) { opening = false; msg.className = 'err'; msg.textContent = e.message; ok.disabled = false; }
  };
  $('#oCancel').onclick = () => dlg.close();
  dlg.showModal();
}
$('#saveBtn').onclick = saveDialog;
$('#openBtn').onclick = openDialog;
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  if (e.key === 's') { e.preventDefault(); saveDialog(); }
  else if (e.key === 'o') { e.preventDefault(); openDialog(); }
});

/* ---------------- folder dialog ---------------- */
// What the folder dialog says about a prefix shared by the .fcs files directly in the folder.
function folderPrefixMsg(d) {
  const names = (d.fcs || []).map(n => n.replace(/\.fcs$/i, ''));
  if (names.length < 2) return '';
  let pre = names[0];
  for (const n of names) while (pre && !n.startsWith(pre)) pre = pre.slice(0, -1);
  const k = pre.lastIndexOf('_');
  if (k < 1) return '';
  pre = pre.slice(0, k + 1);
  if (names.some(n => n.length <= pre.length)) return '';
  const hid = (S.hidePrefixes || []).find(p => pre.startsWith(p)), all = 'All ' + names.length + ' file names start with ' + pre;
  if (hid === pre) return all + ', which is already hidden in sample names.';
  if (hid) return all + '. ' + hid + ' is already hidden; FlowGrid will offer to hide the rest when you import.';
  if ((S.prefixDeclined || []).includes(pre)) return all + '. You chose to keep showing it (Tools > Hide name prefixes to hide it).';
  return all + '. FlowGrid will offer to hide it in sample names when you import.';
}
async function browse(path) {
  const info = $('#fInfo'), list = $('#fList');
  try {
    const d = await (await api('/api/ls?path=' + encodeURIComponent(path))).json();
    $('#fPath').value = d.path;
    info.className = ''; info.textContent = d.nfcs + ' .fcs file' + (d.nfcs === 1 ? '' : 's') + ' directly in this folder; subfolders are imported too.';
    const pm = folderPrefixMsg(d), pi = $('#fPrefix');
    pi.textContent = pm; pi.hidden = !pm;
    const loaded = S.folders.some(f => f.path === d.path);
    if (loaded) { info.textContent += ' This folder is already loaded.'; }
    $('#fImport').disabled = loaded; $('#fImport').title = loaded ? 'This folder is already in the Experiments panel' : '';
    list.replaceChildren();
    if (d.parent !== d.path) { const up = el('div', '', '↑  ..'); up.onclick = () => browse(d.parent); list.append(up); }
    d.dirs.forEach(n => { const r = el('div', '', n); r.onclick = () => browse(d.path.replace(/\/$/, '') + '/' + n); list.append(r); });
    localStorage.setItem('flowgrid.lastDir', d.path);
  } catch (e) { info.className = 'err'; info.textContent = e.message; }
}
$('#addFolder').onclick = () => { $('#folderDlg').showModal(); browse(localStorage.getItem('flowgrid.lastDir') || '~'); };
$('#fPath').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); browse($('#fPath').value); } };
$('#fCancel').onclick = () => $('#folderDlg').close();
$('#fImport').onclick = async () => {
  try { await addFolder($('#fPath').value); $('#folderDlg').close(); }
  catch (e) { $('#fInfo').className = 'err'; $('#fInfo').textContent = e.message; }
};

/* ---------------- toolbar, keys, persistence ---------------- */
document.querySelectorAll('#tools button').forEach(b => b.onclick = () => setTool(b.dataset.tool));
const addMenu = open => { $('#addMenu').hidden = !open; $('#addBtn').setAttribute('aria-expanded', open); $('#addBtn').classList.toggle('on', open); if (open) $('#addDot').focus(); };
$('#addBtn').onclick = () => addMenu($('#addMenu').hidden);
$('#addDot').onclick = () => { addMenu(false); addPlot('dot', (S.plots.find(p => p.id === focusId) || {}).pop); };
$('#addHist').onclick = () => { addMenu(false); addPlot('hist', (S.plots.find(p => p.id === focusId) || {}).pop); };
$('#addMenu').onkeydown = e => {
  const items = [$('#addDot'), $('#addHist')], i = items.indexOf(document.activeElement);
  if (e.key === 'Escape') { e.stopPropagation(); addMenu(false); $('#addBtn').focus(); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus(); }
};
document.addEventListener('pointerdown', e => { if (!$('#addMenu').hidden && !e.target.closest('.addwrap')) addMenu(false); }, true);
document.addEventListener('keydown', e => {
  if (e.target.closest('input,select,textarea,dialog')) return;
  if (e.key === 'Escape') { closePop(); if (applyMode) { applyMode = null; renderTree(); refresh(); } else if (draw) { draw = null; refresh(); } else setTool('pointer'); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && sel) deleteGate(sel);
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!fileOrder.length || applyMode) return;
    e.preventDefault();
    const i = fileOrder.indexOf(S.active), j = Math.max(0, Math.min(fileOrder.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
    if (j !== i) setActive(fileOrder[j]);
  } else if (!e.ctrlKey && !e.metaKey) {
    const t = { v: 'pointer', p: 'polygon', r: 'rect', e: 'ellipse' }[e.key.toLowerCase()];
    if (t) setTool(t);
  }
});

let saveT = 0;
const wsData = () => ({
  v: 2, folders: S.folders.map(f => f.path), collapsed: S.collapsed, active: S.active, gates: S.gates, derived: S.derived, kin: S.kin, hidePrefixes: S.hidePrefixes, prefixDeclined: S.prefixDeclined, treeGroupBy: S.treeGroupBy,
  nextPlot: S.nextPlot, nextGate: S.nextGate,
  plots: S.plots.map(({ id, gx, gy, gw, gh, sample, pop, x, y, xs, ys, xr, yr }) => ({ id, gx, gy, gw, gh, sample, pop, x, y, xs, ys, xr, yr })),
});
let opening = false;  // set while replacing the workspace from a file, so a pending autosave cannot overwrite it
function save() {
  clearTimeout(saveT);
  if (opening) return;
  $('#saved').textContent = '';
  saveT = setTimeout(async () => {
    if (opening) return;
    const body = JSON.stringify(wsData());
    try { await api('/api/workspace', { method: 'PUT', body }); $('#saved').textContent = 'Saved'; }
    catch (e) { $('#saved').textContent = 'Not saved'; }
  }, 500);
}
async function init() {
  let w = {};
  try { w = await (await api('/api/workspace')).json(); } catch (e) {}
  for (const path of w.folders || []) {
    try { const tree = await (await api('/api/scan?path=' + encodeURIComponent(path))).json(); S.folders.push({ path: tree.path, tree }); } catch (e) {}
  }
  S.collapsed = w.collapsed || []; S.gates = w.gates || []; S.derived = w.derived || []; S.kin = w.kin || {}; S.hidePrefixes = w.hidePrefixes || []; S.prefixDeclined = w.prefixDeclined || []; S.treeGroupBy = w.treeGroupBy || ''; S.nextPlot = w.nextPlot || 1; S.nextGate = w.nextGate || 1;
  renderTree();
  S.active = w.active && fileInfo.has(w.active) ? w.active : null;
  // Workspaces saved before gates were per-file: those gates applied to everything, so give each file a copy.
  if (S.gates.some(g => !g.sample)) {
    const old = S.gates.filter(g => !g.sample);
    S.gates = S.gates.filter(g => g.sample);
    fileOrder.forEach(f => old.forEach(g => S.gates.push(Object.assign(JSON.parse(JSON.stringify(g)), { sample: f }))));
  }
  (w.plots || []).forEach(p => { S.plots.push(p); makePlot(p); });
  renderTree(); headers(); growGrid(); renderPops();
  if (S.active) setActive(S.active);
  const op = sessionStorage.getItem('flowgrid.opened');
  if (op) { sessionStorage.removeItem('flowgrid.opened'); note = 'Opened ' + op + '. The previous analysis was backed up in ~/.flowgrid/backups.'; refresh(); offerPrefixes(S.folders.map(f => f.path)); }
}
$('#toolHint').textContent = TOOL_HINT.pointer;
init();
