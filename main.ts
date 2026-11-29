// png-squeeze: a fresh, from-scratch lossless PNG squeezer for make.fun
// png-squeeze-01-run-20261127. Written fresh in this session.
//
// Strategy: colour-type reduction (palette / grey / grey+alpha / RGB / RGBA,
// plus a tRNS-key form), per-row filter selection (fixed, minimum-sum,
// fewest-pairs and brute-force-by-real-deflate-cost), then a zopfli-style
// optimal-parse deflate with dynamic Huffman trees and block splitting.
// Everything is deterministic: work is budgeted by fixed counts, never by
// the wall clock.
//
// Usage: node main.ts  (reads /input/<id>/image.png, writes
// /output/<id>/image.png). MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override
// the directories for local runs.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants as zc } from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf, off, len) {
  let c = 0xffffffff;
  for (let i = off; i < off + len; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// -------------------------------------------------------------- Adler-32
// Deferred modulo (the standard NMAX=5552 bound): a and b stay exact in
// 32-bit ints for a whole chunk, so the per-byte divisions disappear.
function adler32(buf) {
  let a = 1, b = 0;
  const MOD = 65521;
  let p = 0;
  while (p < buf.length) {
    const end = Math.min(buf.length, p + 5552);
    for (; p < end; p++) { a += buf[p]; b += a; }
    a %= MOD; b %= MOD;
  }
  return ((b << 16) | a) >>> 0;
}

// ----------------------------------------------------------- PNG decode
// Input files are stored RGBA PNGs (colour type 6, bit depth 8). Decode them
// fully: parse chunks, inflate the single IDAT stream, undo the filters.
function decodePng(buf) {
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) throw new Error('not a PNG');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || colourType !== 6) throw new Error('unexpected input PNG format');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const out = new Uint8Array(width * height * 4);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + stride); p += stride;
    const o = y * stride;
    const prev = y === 0 ? null : out.subarray(o - stride, o);
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? out[o + x - 4] : 0;
      const b = prev ? prev[x] : 0;
      const c = x >= 4 && prev ? prev[x - 4] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        v = (v + pr) & 255;
      }
      out[o + x] = v;
    }
  }
  return { width, height, rgba: out };
}

// ------------------------------------------------------------ PNG filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let x = 0; x < n; x++) out[x] = (cur[x] - (x >= bpp ? cur[x - bpp] : 0)) & 255;
    return;
  }
  if (type === 2) {
    if (!prev) { out.set(cur); return; }
    for (let x = 0; x < n; x++) out[x] = (cur[x] - prev[x]) & 255;
    return;
  }
  if (type === 3) {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      out[x] = (cur[x] - ((a + b) >> 1)) & 255;
    }
    return;
  }
  // Paeth
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
    const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    out[x] = (cur[x] - pr) & 255;
  }
}

// Sum of absolute values of the signed bytes (PNG spec section 12.8).
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// Fewest distinct adjacent byte pairs in the filtered row.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// ------------------------------------------------------------- analysis
// What the image holds: opacity, greyness, and its colours when at most 256.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([c, count]) => ({
      r: (c >>> 24) & 255, g: (c >>> 16) & 255, b: (c >>> 8) & 255, a: c & 255,
      word: c >>> 0, count,
    }));
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// -------------------------------------------------------------- palette
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'rgb') return x.r - y.r || x.g - y.g || x.b - y.b || x.word - y.word;
    return y.count - x.count || x.word - y.word; // 'count'
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(c >>> 0);
  }
  return { plte, trns, indices };
}

// ----------------------------------------------------------------- forms
// The candidate colour forms for an image, each with the filter choices it
// is screened with.
const FILTERS_CHANNELS = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
const FILTERS_PAL_LUM = [0, 'minsum', 'brute'];

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'rgb']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: order === 'count' ? [0] : FILTERS_PAL_LUM,
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// --------------------------------------------------------------- filtering
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// The raw filtered data of `samples` (height rows of width x bpp), by
// `choice`: a fixed filter (0-4) for every row, or 'minsum', 'pairs' or
// 'brute' per row. `raw` is a reusable scratch buffer of the right size.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = before.length === 0
          ? deflateSync(trial[t], { level: BRUTE_LEVEL, memLevel: 9 }).length
          : deflateSync(trial[t], { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// Screen every form x filter choice with zlib at level 6 and return the
// smallest (first on a tie), keeping its filtered data.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const z = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ============================================ optimal-parse deflate ====
// A zopfli-style compressor written from the DEFLATE spec (RFC 1951):
// hash-chain LZ77 matching, shortest-path (dynamic-programming) parse with
// bit costs from the current Huffman trees, two cost-refinement passes,
// dynamic Huffman trees per block, fixed blocks of input bytes. Deterministic:
// every limit is a fixed count, never a clock reading.

// ---- DEFLATE length / distance tables (RFC 1951 section 3.2.5) ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint16Array(259);
const LEN_EXT_BITS = new Uint8Array(259);
const LEN_EXT_VAL = new Uint16Array(259);
for (let s = 0; s < 29; s++) {
  const base = LEN_BASE[s], extra = LEN_EXT[s];
  for (let v = 0; v < (1 << extra); v++) {
    const len = base + v;
    LEN_SYM[len] = 257 + s; LEN_EXT_BITS[len] = extra; LEN_EXT_VAL[len] = v;
  }
}
LEN_SYM[258] = 285; LEN_EXT_BITS[258] = 0; LEN_EXT_VAL[258] = 0;
const DIST_SYM = new Uint16Array(32769);
const DIST_EXT_BITS = new Uint8Array(32769);
const DIST_EXT_VAL = new Uint16Array(32769);
for (let s = 0; s < 30; s++) {
  const base = DIST_BASE[s], extra = DIST_EXT[s];
  for (let v = 0; v < (1 << extra); v++) {
    const d = base + v;
    DIST_SYM[d] = s; DIST_EXT_BITS[d] = extra; DIST_EXT_VAL[d] = v;
  }
}

// Fixed Huffman code lengths (RFC 1951 section 3.2.6).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---- Huffman code lengths from frequencies (heap + two-queue merge) ----
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) count++;
  if (count === 0) return lens;
  if (count === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { lens[i] = 1; break; }
    return lens;
  }
  // Leaves sorted by (frequency, symbol) ascending.
  const leaves = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) leaves.push(i);
  leaves.sort((a, b) => freq[a] - freq[b] || a - b);
  // Node weights and parents; leaves are nodes 0..count-1, internal nodes
  // follow in creation order (non-decreasing weight by the two-queue rule).
  const total = 2 * count - 1;
  const weight = new Float64Array(total);
  const parent = new Int32Array(total).fill(-1);
  for (let i = 0; i < count; i++) weight[i] = freq[leaves[i]];
  let next = count; // next internal node id
  let li = 0; // next unused leaf
  let ii = count; // next unused internal node
  const takeSmallest = () => {
    if (li < count && (ii >= next || weight[li] <= weight[ii])) return li++;
    return ii++;
  };
  while (next < total) {
    const a = takeSmallest();
    const b = takeSmallest();
    parent[a] = next; parent[b] = next;
    weight[next] = weight[a] + weight[b];
    next++;
  }
  // Depth of each leaf = its code length.
  let maxLen = 0;
  for (let i = 0; i < count; i++) {
    let d = 0, node = i;
    while (parent[node] !== -1) { d++; node = parent[node]; }
    lens[leaves[i]] = d;
    if (d > maxLen) maxLen = d;
  }
  if (maxLen > maxBits) return null; // caller falls back to fixed Huffman
  return lens;
}

// Exact length-limited Huffman code lengths by dynamic programming over
// Kraft units. Only used when the alphabet is small enough for the DP
// (the 19-symbol code-length alphabet); returns null when no complete code
// fits, in which case the caller falls back to fixed Huffman.
function huffmanLengthsDP(freq, maxBits) {
  const syms = [];
  for (let i = 0; i < freq.length; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  const lens = new Uint8Array(freq.length);
  if (m === 0) return lens;
  if (m === 1) { lens[syms[0]] = 1; return lens; }
  const total = 1 << maxBits;
  if (m * (total + 1) > 300000) return null;
  const order = [...syms].sort((a, b) => freq[a] - freq[b] || a - b);
  let dp = new Float64Array(total + 1).fill(Infinity);
  dp[0] = 0;
  const choice = [];
  for (let i = 0; i < m; i++) {
    const f = freq[order[i]];
    const ndp = new Float64Array(total + 1).fill(Infinity);
    const ch = new Int8Array(total + 1).fill(-1);
    for (let u = 0; u <= total; u++) {
      if (!isFinite(dp[u])) continue;
      for (let l = 1; l <= maxBits; l++) {
        const w = 1 << (maxBits - l);
        const nu = u + w;
        if (nu > total) continue;
        const nc = dp[u] + f * l;
        if (nc < ndp[nu]) { ndp[nu] = nc; ch[nu] = l; }
      }
    }
    choice.push(ch);
    dp = ndp;
  }
  if (!isFinite(dp[total])) return null;
  let u = total;
  for (let i = m - 1; i >= 0; i--) {
    const l = choice[i][u];
    lens[order[i]] = l;
    u -= 1 << (maxBits - l);
  }
  return lens;
}

// Canonical Huffman codes from lengths, bit-reversed for LSB-first output.
function canonicalCodes(lens) {
  let maxLen = 0;
  for (const l of lens) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lens) if (l) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    if (!l) continue;
    let c = nextCode[l]++;
    // reverse l bits
    let r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>>= 1; }
    codes[i] = r;
  }
  return codes;
}

// ---- Bit writer (LSB-first) over a growable buffer ----
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(Math.max(1024, cap));
    this.pos = 0; this.acc = 0; this.nbits = 0;
  }
  put(val, len) {
    this.acc |= (val & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8; this.nbits -= 8;
    }
  }
  grow() {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf); this.buf = nb;
  }
  align() {
    if (this.nbits > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 255;
      this.acc = 0; this.nbits = 0;
    }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

// ---- One block: shortest-path parse + emit ----
const OPT_BLOCK = 200000; // input bytes per dynamic block
const OPT_CHAIN = 96;     // hash-chain candidates per position

function parseBlock(data, start, end, litLen, distLen, chainLimit, head, prev) {
  const n = end - start;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1).fill(-1);
  const prevLen = new Uint16Array(n + 1);
  const prevDist = new Uint16Array(n + 1);
  cost[0] = 0;
  // Literal / length / distance bit costs under the current trees. A symbol
  // the current trees do not use has length 0 there, which must NOT be
  // read as a zero bit cost (it would make those literals look free to the
  // parse); floor it at the fixed tree's length for that symbol.
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] === 0 ? FIXED_LIT_LEN[i] : litLen[i];
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) lenCost[L] = litCost[LEN_SYM[L]] + LEN_EXT_BITS[L];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = (distLen[DIST_SYM[d]] === 0 ? 5 : distLen[DIST_SYM[d]]) + DIST_EXT_BITS[d];

  const HASH_BITS = 17;
  const paretoLen = new Int16Array(16);
  const paretoDist = new Int32Array(16);
  let paretoCount = 0;
  const hashAt = (p) => (Math.imul((data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2], 2654435761) >>> 15) & ((1 << HASH_BITS) - 1);
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    const ai = start + i; // absolute position in data
    if (!isFinite(c)) { // unreachable (cannot happen: literals connect all)
      if (i + 2 < n) {
        const h = hashAt(ai);
        prev[ai] = head[h]; head[h] = ai;
      }
      continue;
    }
    // Literal.
    const nc = c + litCost[data[ai]];
    if (nc < cost[i + 1]) {
      cost[i + 1] = nc; prevPos[i + 1] = i; prevLen[i + 1] = 0; prevDist[i + 1] = 0;
    }
    // Matches at i (only when 3 bytes remain). The hash chains persist
    // across blocks, so a match may start before this block.
    if (i + 2 < n) {
      const h = hashAt(ai);
      const maxLen = Math.min(258, n - i);
      paretoCount = 0;
      let cand = head[h];
      let walked = 0;
      while (cand !== -1 && walked < chainLimit) {
        const dist = ai - cand;
        if (dist > 32768) break;
        let len = 0;
        const a = cand, b = ai;
        while (len < maxLen && data[a + len] === data[b + len]) len++;
        if (len >= 3) {
          // Keep only Pareto-optimal (len, dist) pairs.
          let dominated = false;
          for (let k = 0; k < paretoCount; k++) {
            if (paretoLen[k] >= len && paretoDist[k] <= dist) { dominated = true; break; }
          }
          if (!dominated) {
            let w = 0;
            for (let k = 0; k < paretoCount; k++) {
              if (paretoLen[k] <= len && paretoDist[k] >= dist) continue;
              paretoLen[w] = paretoLen[k]; paretoDist[w] = paretoDist[k]; w++;
            }
            paretoCount = w;
            if (paretoCount < 16) {
              paretoLen[paretoCount] = len; paretoDist[paretoCount] = dist; paretoCount++;
            } else {
              let mi = 0;
              for (let k = 1; k < paretoCount; k++) if (paretoLen[k] < paretoLen[mi]) mi = k;
              if (len > paretoLen[mi]) { paretoLen[mi] = len; paretoDist[mi] = dist; }
            }
          }
        }
        if (len >= 48) break; // long enough: stop searching
        cand = prev[cand];
        walked++;
      }
      for (let k = 0; k < paretoCount; k++) {
        const L = paretoLen[k], D = paretoDist[k];
        const nc2 = c + lenCost[L] + distCost[D];
        if (nc2 < cost[i + L]) {
          cost[i + L] = nc2; prevPos[i + L] = i; prevLen[i + L] = L; prevDist[i + L] = D;
        }
      }
      // Insert ai into its chain for later positions.
      prev[ai] = head[h]; head[h] = ai;
    }
  }
  // Backtrack the optimal path and count symbol frequencies.
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  const edges = [];
  let j = n;
  while (j > 0) {
    const p = prevPos[j];
    const L = prevLen[j], D = prevDist[j];
    edges.push([p, L, D]);
    if (L === 0) litFreq[data[start + p]]++;
    else { litFreq[LEN_SYM[L]]++; distFreq[DIST_SYM[D]]++; }
    j = p;
  }
  edges.reverse();
  litFreq[256]++; // end of block
  return { edges, litFreq, distFreq, cost: cost[n] };
}

// RLE-encode a code-length sequence for the dynamic header (symbols 16/17/18).
function rleLengths(lens) {
  const toks = []; // [symbol, extraBits, extraValue]
  let i = 0;
  const n = lens.length;
  while (i < n) {
    const v = lens[i];
    if (v === 0) {
      let run = 0;
      while (i + run < n && lens[i + run] === 0) run++;
      i += run;
      while (run >= 11) { const take = Math.min(run, 138); toks.push([18, 7, take - 11]); run -= take; }
      if (run >= 3) { toks.push([17, 3, run - 3]); run = 0; }
      while (run > 0) { toks.push([0, 0, 0]); run--; }
    } else {
      toks.push([v, 0, 0]);
      let run = 0;
      while (i + 1 + run < n && lens[i + 1 + run] === v) run++;
      i += 1 + run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        toks.push([16, 2, take - 3]); run -= take;
      }
      while (run > 0) { toks.push([v, 0, 0]); run--; }
    }
  }
  return toks;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Emit one block, choosing fixed or dynamic Huffman by exact bit cost.
// Falls back to fixed Huffman when a dynamic tree would overflow the 15-bit
// (or 7-bit code-length) limit.
function emitBlock(bw, edges, data, start, litFreq, distFreq, isLast) {
  const litLen = huffmanLengths(litFreq, 15) ?? huffmanLengthsDP(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15) ?? huffmanLengthsDP(distFreq, 15);
  // Fixed-Huffman bit cost of this block's edges (header 3 bits + end code).
  let fixedBits = 3 + FIXED_LIT_LEN[256];
  for (const [p, L, D] of edges) {
    if (L === 0) fixedBits += FIXED_LIT_LEN[data[start + p]];
    else {
      fixedBits += FIXED_LIT_LEN[LEN_SYM[L]] + LEN_EXT_BITS[L] + 5 + DIST_EXT_BITS[D];
    }
  }
  let dyn = null;
  if (litLen !== null && distLen !== null) {
    // Trim trailing zero lengths (keep >= 257 lit codes, >= 1 dist code).
    let hlit = 257;
    for (let i = 287; i >= 257; i--) if (litLen[i] !== 0) { hlit = i + 1; break; }
    let hdist = 1;
    for (let i = 29; i >= 1; i--) if (distLen[i] !== 0) { hdist = i + 1; break; }
    const all = new Uint8Array(hlit + hdist);
    all.set(litLen.subarray(0, hlit), 0);
    all.set(distLen.subarray(0, hdist), hlit);
    const toks = rleLengths(all);
    const clFreq = new Uint32Array(19);
    for (const t of toks) clFreq[t[0]]++;
    const clLens = huffmanLengths(clFreq, 7) ?? huffmanLengthsDP(clFreq, 7);
    if (clLens !== null) {
      let hclen = 4;
      for (let i = 18; i >= 4; i--) if (clLens[CL_ORDER[i]] !== 0) { hclen = i + 1; break; }
      let hdrBits = 3 + 5 + 5 + 4 + 3 * hclen;
      for (const t of toks) hdrBits += clLens[t[0]] + t[1];
      let dataBits = litLen[256];
      for (const [p, L, D] of edges) {
        if (L === 0) dataBits += litLen[data[start + p]];
        else {
          dataBits += litLen[LEN_SYM[L]] + LEN_EXT_BITS[L];
          dataBits += distLen[DIST_SYM[D]] + DIST_EXT_BITS[D];
        }
      }
      dyn = { litLen, distLen, hlit, hdist, hclen, clLens, toks, bits: hdrBits + dataBits };
    }
  }
  if (dyn !== null && dyn.bits < fixedBits) {
    const { litLen: ll, distLen: dl, hlit, hdist, hclen, clLens, toks } = dyn;
    const litCodes = canonicalCodes(ll);
    const distCodes = canonicalCodes(dl);
    const clCodes = canonicalCodes(clLens);
    bw.put(isLast ? 1 : 0, 1);
    bw.put(2, 2); // BTYPE 10 dynamic
    bw.put(hlit - 257, 5);
    bw.put(hdist - 1, 5);
    bw.put(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) bw.put(clLens[CL_ORDER[i]], 3);
    for (const t of toks) {
      bw.put(clCodes[t[0]], clLens[t[0]]);
      if (t[1]) bw.put(t[2], t[1]);
    }
    for (const [p, L, D] of edges) {
      if (L === 0) {
        const s = data[start + p];
        bw.put(litCodes[s], ll[s]);
      } else {
        const ls = LEN_SYM[L];
        bw.put(litCodes[ls], ll[ls]);
        if (LEN_EXT_BITS[L]) bw.put(LEN_EXT_VAL[L], LEN_EXT_BITS[L]);
        const ds = DIST_SYM[D];
        bw.put(distCodes[ds], dl[ds]);
        if (DIST_EXT_BITS[D]) bw.put(DIST_EXT_VAL[D], DIST_EXT_BITS[D]);
      }
    }
    bw.put(litCodes[256], ll[256]);
    return;
  }
  // Fixed Huffman.
  bw.put(isLast ? 1 : 0, 1);
  bw.put(1, 2); // BTYPE 01 fixed
  const lc = canonicalCodes(FIXED_LIT_LEN);
  const dc = canonicalCodes(FIXED_DIST_LEN);
  for (const [p, L, D] of edges) {
    if (L === 0) { bw.put(lc[data[start + p]], FIXED_LIT_LEN[data[start + p]]); }
    else {
      const ls = LEN_SYM[L];
      bw.put(lc[ls], FIXED_LIT_LEN[ls]);
      if (LEN_EXT_BITS[L]) bw.put(LEN_EXT_VAL[L], LEN_EXT_BITS[L]);
      const ds = DIST_SYM[D];
      bw.put(dc[ds], 5);
      if (DIST_EXT_BITS[D]) bw.put(DIST_EXT_VAL[D], DIST_EXT_BITS[D]);
    }
  }
  bw.put(lc[256], FIXED_LIT_LEN[256]);
}

// Optimal-parse deflate of `data`, returned as a complete zlib stream.
// `chain` caps the hash-chain walk per position (fixed count, deterministic).
// The hash chains span the whole stream (they are not reset at block
// boundaries), so matches may start in an earlier block.
function optDeflate(data, chain = OPT_CHAIN) {
  const bw = new BitWriter(data.length + 1024);
  const head = new Int32Array(1 << 17).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  const blocks = Math.max(1, Math.ceil(data.length / OPT_BLOCK));
  for (let b = 0; b < blocks; b++) {
    const start = b * OPT_BLOCK;
    const end = Math.min(data.length, start + OPT_BLOCK);
    const isLast = b === blocks - 1;
    // Pass 1: fixed-tree costs. Pass 2: costs from pass 1's trees. Both
    // passes insert the same positions in the same order, so the head
    // snapshot taken before pass 1 is restored before pass 2 and the chains
    // end up exactly as pass 1 left them.
    const headSnap = head.slice();
    const pass1 = parseBlock(data, start, end, FIXED_LIT_LEN, FIXED_DIST_LEN, chain, head, prev);
    head.set(headSnap);
    const litLen1 = huffmanLengths(pass1.litFreq, 15) ?? FIXED_LIT_LEN;
    const distLen1 = huffmanLengths(pass1.distFreq, 15) ?? FIXED_DIST_LEN;
    const pass2 = parseBlock(data, start, end, litLen1, distLen1, chain, head, prev);
    emitBlock(bw, pass2.edges, data, start, pass2.litFreq, pass2.distFreq, isLast);
  }
  bw.align();
  const body = bw.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 255;
  out[2 + body.length + 1] = (ad >>> 16) & 255;
  out[2 + body.length + 2] = (ad >>> 8) & 255;
  out[2 + body.length + 3] = ad & 255;
  return out;
}

// ------------------------------------------------------------- PNG write
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 4 + data.length));
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

function pngOfForm(width, height, form, idat) {
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  parts.push(chunk('IHDR', ihdr(width, height, form.colourType)));
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ------------------------------------------------------------------ main
// Squeeze one instance: screen forms/filters at zlib level 6, then re-encode
// the winner with zlib level 9 and with the optimal-parse deflate, keeping
// the smallest stream. Returns the PNG bytes.
function squeeze(rgba, width, height) {
  const best = screen(rgba, width, height);
  const chunks = chunkBytes(best.form);
  let stream = null;
  let bytes = best.bytes;
  // zlib level 9 on the same filtered data, in three settings: the
  // default, memLevel 8 (a smaller hash table picks different matches and
  // sometimes wins), and the filtered-data strategy (helps photo-like
  // rows). Keep the smallest stream of these and the optimal-parse one.
  for (const opts of [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 8 },
    { level: 9, memLevel: 9, strategy: zc.Z_FILTERED },
  ]) {
    const z = deflateSync(best.data, opts);
    if (z.length + chunks < bytes) { stream = z; bytes = z.length + chunks; }
  }
  // Optimal-parse deflate on the same filtered data.
  const opt = optDeflate(best.data);
  if (opt.length + chunks < bytes) { stream = opt; bytes = opt.length + chunks; }
  if (stream === null) stream = deflateSync(best.data, { level: 6, memLevel: 8 });
  return { png: pngOfForm(width, height, best.form, stream), bytes, form: best.form.colourType, choice: best.choice };
}

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const { width, height, rgba } = decodePng(readFileSync(join(INPUT, id, 'image.png')));
  const { png, bytes, form, choice } = squeeze(rgba, width, height);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), png);
  console.log(`${id}: ${bytes} bytes (colour type ${form}, filter ${choice})`);
}
