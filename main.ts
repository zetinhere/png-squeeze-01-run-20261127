// PNG Squeeze — a lossless PNG recompressor for make.fun's png-squeeze-01.
// One program answers a set of 8 screenshots (1280x720 RGBA) in a single run:
// it decodes each input, reduces its colour form (palette / grey / RGB / RGBA),
// picks a filter per row by an entropy cost, and writes it back with a custom
// optimal-parsing deflate (hash-chain LZ77 + dynamic-programming parse +
// length-limited Huffman, fixed-vs-dynamic per block), falling back to zlib
// level 9 whenever that is smaller. Everything is deterministic: fixed block
// sizes, fixed iteration counts, no clock, no randomness, no environment use.
//
// Node 22 only, built-in modules only, no dependencies. Run as:
//   node main.ts            (reads /input, writes /output; env overrides
//                            MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR exist
//                            for local testing, as the kit's starter does)
import { inflateSync, deflateSync } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// CRC-32 (PNG) and Adler-32 (zlib)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG decoding (any filter, colour types 0/2/3/4/6, bit depth 8) -> RGBA bytes
// ---------------------------------------------------------------------------
const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHAN = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || PNG_SIG.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC in ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8) throw new Error('bit depth is not 8');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  if (!header || !ended || idat.length === 0) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHAN[colourType];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter type ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e];
      rgba[d + 1] = palette[e + 1];
      rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, colour census (at most 256)
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value.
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette form: transparent entries first, then by `order` ('count' or
// 'luminance'). Returns { plte, trns, indices }.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// PNG filters
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter the samples: every row its own filter, chosen by an entropy cost.
// Pass 1 picks each row's filter by the minimum-sum heuristic and gathers
// each filter's byte histogram over all rows; pass 2 re-picks each row by the
// sum of -log2 frequency costs of its filtered bytes under that filter.
function filterSelect(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const all = new Uint8Array(5 * height * stride);
  const hist = new Uint32Array(5 * 256);
  const choice = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      all.set(trials[t], (t * height + y) * stride);
      const h = hist.subarray(t * 256, t * 256 + 256);
      for (let i = 0; i < stride; i++) h[trials[t][i]]++;
      const s = signedSum(trials[t]);
      if (s < best) {
        best = s;
        type = t;
      }
    }
    choice[y] = type;
  }
  // Entropy costs, scaled by 256, from each filter's histogram.
  const cost = new Uint32Array(5 * 256);
  const total = height * stride;
  for (let t = 0; t < 5; t++) {
    for (let b = 0; b < 256; b++) {
      cost[t * 256 + b] = Math.round((-Math.log2((hist[t * 256 + b] + 1) / (total + 256))) * 256);
    }
  }
  for (let y = 0; y < height; y++) {
    let best = Infinity;
    let type = choice[y];
    for (let t = 0; t < 5; t++) {
      const row = all.subarray((t * height + y) * stride, (t * height + y + 1) * stride);
      const c = cost.subarray(t * 256, t * 256 + 256);
      let s = 0;
      for (let i = 0; i < stride; i++) s += c[row[i]];
      if (s < best) {
        best = s;
        type = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(all.subarray((type * height + y) * stride, (type * height + y + 1) * stride), at + 1);
  }
  return raw;
}

// Minsum-only filter choice (kept for comparison in development).
function filterMinsum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const s = signedSum(trials[t]);
      if (s < best) {
        best = s;
        type = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// One fixed filter for every row.
function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    filterRow(type, cur, prev, bpp, row);
    raw[y * (stride + 1)] = type;
    raw.set(row, y * (stride + 1) + 1);
  }
  return raw;
}

// The fewest-distinct-pairs heuristic's cost: how many distinct pairs of
// neighbouring bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Adaptive per-row filters from one pass over the five trial rows: the
// minimum-sum, fewest-pairs and entropy-cost choices, each as its own raw
// dataset. The entropy choice needs a second pass over the stored trials.
function filterAdaptive(samples, width, height, bpp) {
  const stride = width * bpp;
  const minsum = new Uint8Array(height * (stride + 1));
  const pairs = new Uint8Array(height * (stride + 1));
  const entropy = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const all = new Uint8Array(5 * height * stride);
  const hist = new Uint32Array(5 * 256);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestSum = Infinity;
    let typeSum = 0;
    let bestPairs = Infinity;
    let typePairs = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      all.set(trials[t], (t * height + y) * stride);
      const h = hist.subarray(t * 256, t * 256 + 256);
      for (let i = 0; i < stride; i++) h[trials[t][i]]++;
      const s = signedSum(trials[t]);
      if (s < bestSum) {
        bestSum = s;
        typeSum = t;
      }
      const p = pairsOf(trials[t], seen, ++stamp);
      if (p < bestPairs) {
        bestPairs = p;
        typePairs = t;
      }
    }
    const at = y * (stride + 1);
    minsum[at] = typeSum;
    minsum.set(trials[typeSum], at + 1);
    pairs[at] = typePairs;
    pairs.set(trials[typePairs], at + 1);
  }
  const cost = new Uint32Array(5 * 256);
  const total = height * stride;
  for (let t = 0; t < 5; t++) {
    for (let b = 0; b < 256; b++) {
      cost[t * 256 + b] = Math.round((-Math.log2((hist[t * 256 + b] + 1) / (total + 256))) * 256);
    }
  }
  for (let y = 0; y < height; y++) {
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      const row = all.subarray((t * height + y) * stride, (t * height + y + 1) * stride);
      const c = cost.subarray(t * 256, t * 256 + 256);
      let s = 0;
      for (let i = 0; i < stride; i++) s += c[row[i]];
      if (s < best) {
        best = s;
        type = t;
      }
    }
    const at = y * (stride + 1);
    entropy[at] = type;
    entropy.set(all.subarray((type * height + y) * stride, (type * height + y + 1) * stride), at + 1);
  }
  return { minsum, pairs, entropy };
}

// Brute-force per-row filters, as the kit's scale screen does it: each trial
// row compressed by zlib level 4 with the previous 32 KiB of chosen data as
// its dictionary, the smallest kept.
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const opts = before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before };
      const c = deflateSync(trial[t], opts).length;
      if (c < best) {
        best = c;
        type = t;
      }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Deflate: hash-chain LZ77 + optimal-parsing dynamic programming + Huffman
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE = (() => {
  const t = new Int32Array(259);
  for (let c = 0; c < 29; c++) for (let l = LEN_BASE[c]; l <= LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1 && l <= 258; l++) t[l] = c;
  return t;
})();
const DIST_CODE = (() => {
  const t = new Int32Array(32769);
  for (let c = 0; c < 30; c++) for (let d = DIST_BASE[c]; d <= DIST_BASE[c] + (1 << DIST_EXTRA[c]) - 1; d++) t[d] = c;
  return t;
})();
const FIXED_LIT = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST = new Uint8Array(30).fill(5);

// Huffman code lengths from frequencies, limited to maxLen bits. Built with
// a heap, then clamped to maxLen and repaired to a valid Kraft sum by
// lengthening the least frequent symbols that still have room.
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Min-heap of tree nodes: [freq, id]; ids < n are leaves, >= n internal.
  const heap = [];
  const nodes = [];
  const push = (f, id) => {
    heap.push([f, id]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (const s of used) {
    nodes[s] = { left: -1, right: -1 };
    push(freq[s], s);
  }
  let next = n;
  while (heap.length > 1) {
    const [f1, a] = pop();
    const [f2, b] = pop();
    nodes[next] = { left: a, right: b };
    push(f1 + f2, next);
    next++;
  }
  const root = pop()[1];
  const walk = (id, depth) => {
    if (id < n) {
      lengths[id] = depth;
      return;
    }
    walk(nodes[id].left, depth + 1);
    walk(nodes[id].right, depth + 1);
  };
  walk(root, 0);
  // Limit lengths to maxLen, keeping a complete prefix code (Kraft sum 1):
  // clamp over-long codes, repair an oversubscribed Kraft sum by lengthening
  // the least frequent symbols with room, then complete the code by
  // shortening the longest codes, least frequent first. zlib rejects an
  // incomplete code (other than a single code of length 1), so a code that
  // is merely valid is not enough.
  const K = 1 << maxLen;
  let kraft = 0;
  for (const s of used) {
    if (lengths[s] > maxLen) lengths[s] = maxLen;
    kraft += 1 << (maxLen - lengths[s]);
  }
  if (kraft > K) {
    const byFreq = [...used].sort((a, b) => freq[a] - freq[b] || a - b);
    while (kraft > K) {
      let done = false;
      for (const s of byFreq) {
        if (lengths[s] < maxLen) {
          kraft -= 1 << (maxLen - lengths[s] - 1);
          lengths[s]++;
          done = true;
          break;
        }
      }
      if (!done) break;
    }
  }
  while (kraft < K) {
    let bestS = -1;
    let bestLen = 0;
    for (const s of used) {
      if (lengths[s] > bestLen || (lengths[s] === bestLen && bestS >= 0 && freq[s] < freq[bestS])) {
        bestLen = lengths[s];
        bestS = s;
      }
    }
    if (bestS < 0 || bestLen <= 1) break;
    kraft += 1 << (maxLen - bestLen);
    lengths[bestS]--;
  }
  return lengths;
}

// Canonical Huffman codes from lengths; codes are bit-reversed for emission.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const max = Math.max(...lengths);
  const count = new Int32Array(max + 2);
  for (let i = 0; i < n; i++) count[lengths[i]]++;
  count[0] = 0;
  const next = new Int32Array(max + 2);
  let code = 0;
  for (let b = 1; b <= max; b++) {
    code = (code + count[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    let c = next[l]++;
    // Reverse the code's bits: deflate emits Huffman codes MSB first into
    // an LSB-first bit stream.
    let r = 0;
    for (let k = 0; k < l; k++) {
      r = (r << 1) | (c & 1);
      c >>>= 1;
    }
    codes[i] = r;
  }
  return codes;
}

// LSB-first bit writer over a growing byte array.
class BitWriter {
  constructor() {
    this.out = new Uint8Array(1 << 16);
    this.at = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  grow(need) {
    if (this.at + need > this.out.length) {
      const bigger = new Uint8Array(Math.max(this.out.length * 2, this.at + need));
      bigger.set(this.out.subarray(0, this.at));
      this.out = bigger;
    }
  }
  emit(value, len) {
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.grow(1);
      this.out[this.at++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  align() {
    if (this.bitCnt > 0) {
      this.grow(1);
      this.out[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() {
    this.align();
    return this.out.subarray(0, this.at);
  }
  bitLength() {
    return this.at * 8 + this.bitCnt;
  }
}

// ---------------------------------------------------------------------------
// One deflate block: LZ77 matches, optimal parse, Huffman, emission.
// Tokens: an Int32Array; a literal is its byte (0..255), a match is
// 0x2000000 | (len << 16) | dist. The end-of-block symbol is emitted by the
// caller, not stored.
// ---------------------------------------------------------------------------
const BLOCK = 131072;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 128;
const NICE_LEN = 64;

function hash3(d, i) {
  let h = ((d[i] << 8) | d[i + 1]) << 8 | d[i + 2];
  h = Math.imul(h, 2654435761) >>> (32 - HASH_BITS);
  return h & HASH_MASK;
}

// Find matches at every position of data[start, end): the longest match and
// the closest match (shortest distance, length >= 3) at each position.
function findMatches(data, start, end, lenAt, distAt, len2At, dist2At) {
  const n = end - start;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    lenAt[i] = 0;
    distAt[i] = 0;
    len2At[i] = 0;
    dist2At[i] = 0;
    if (i + 3 > n) continue; // too few bytes left to start a match
    const h = hash3(data, start + i);
    const maxLen = Math.min(258, n - i);
    let bestLen = 0;
    let bestDist = 0;
    let bestLen2 = 0;
    let bestDist2 = 0;
    let cand = head[h];
    let count = 0;
    while (cand >= 0 && count < MAX_CHAIN) {
      const dist = i - cand;
      if (dist > 32768) break;
      count++;
      // Quick reject: this candidate cannot beat the current best length.
      if (bestLen < maxLen && data[start + cand + bestLen] === data[start + i + bestLen]) {
        let len = 0;
        while (len < maxLen && data[start + cand + len] === data[start + i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= NICE_LEN || len === maxLen) {
            // A close match may still beat this on distance cost, but the
            // chain is newest-first, so any closer match was already seen.
            break;
          }
        }
        if (len >= 3 && (bestDist2 === 0 || dist < bestDist2 || (dist === bestDist2 && len > bestLen2))) {
          bestLen2 = len;
          bestDist2 = dist;
        }
      } else if (bestLen === 0 && data[start + cand] === data[start + i]) {
        // bestLen 0: the quick check above compares index bestLen == 0,
        // which is the same first byte; fall through to full compare.
        let len = 0;
        while (len < maxLen && data[start + cand + len] === data[start + i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
        }
        if (len >= 3 && (bestDist2 === 0 || dist < bestDist2)) {
          bestLen2 = len;
          bestDist2 = dist;
        }
      }
      cand = prev[cand];
    }
    lenAt[i] = bestLen;
    distAt[i] = bestDist;
    len2At[i] = bestLen2;
    dist2At[i] = bestDist2;
    prev[i] = head[h];
    head[h] = i;
  }
}

// Optimal parse of data[start, end) with the given symbol costs. Returns the
// token list and its symbol bit cost (excluding block header and end block).
function optimalParse(data, start, end, lenAt, distAt, len2At, dist2At, litCost, distCost) {
  const n = end - start;
  const dp = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1);
  const prevChoice = new Int32Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    // Literal.
    const lc = base + litCost[data[start + i]];
    if (lc < dp[i + 1]) {
      dp[i + 1] = lc;
      prevPos[i + 1] = i;
      prevChoice[i + 1] = 0;
    }
    // Matches: longest and closest, each at every length-code maximum.
    for (let m = 0; m < 2; m++) {
      const len = m === 0 ? lenAt[i] : len2At[i];
      const dist = m === 0 ? distAt[i] : dist2At[i];
      if (len < 3 || dist === 0) continue;
      const dc = DIST_CODE[dist];
      const dcost = distCost[dc] + DIST_EXTRA[dc];
      for (let code = 0; code < 29; code++) {
        if (LEN_BASE[code] > len) break;
        // Length code 27 covers 227-257 only; 258 is code 28's alone.
        let L = Math.min(len, LEN_BASE[code] + (1 << LEN_EXTRA[code]) - 1);
        if (code === 27 && L > 257) L = 257;
        const c = base + litCost[257 + code] + LEN_EXTRA[code] + dcost;
        if (c < dp[i + L]) {
          dp[i + L] = c;
          prevPos[i + L] = i;
          prevChoice[i + L] = 0x2000000 | (L << 16) | dist;
        }
      }
    }
  }
  // Backtrack.
  const toks = [];
  let j = n;
  while (j > 0) {
    const ch = prevChoice[j];
    if (ch === 0) {
      toks.push(data[start + j - 1]);
      j = prevPos[j];
    } else {
      toks.push(ch);
      j = prevPos[j];
    }
  }
  toks.reverse();
  return { toks: Int32Array.from(toks), bits: dp[n] };
}

function tokenFreqs(toks) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t < 0x2000000) litFreq[t]++;
    else {
      const len = (t >>> 16) & 0x1ff;
      const dist = t & 0xffff;
      litFreq[257 + LEN_CODE[len]]++;
      distFreq[DIST_CODE[dist]]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// Exact bit cost of a dynamic block header for these code lengths, plus the
// RLE symbol list and code-length-code lengths needed to emit it.
function dynamicHeaderInfo(litLengths, distLengths) {
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const combined = new Uint8Array(hlit + hdist);
  combined.set(litLengths.subarray(0, hlit), 0);
  combined.set(distLengths.subarray(0, hdist), hlit);
  // RLE of the combined lengths: [symbol, extra] with 16/17/18 as in deflate.
  const rle = [];
  let i = 0;
  while (i < combined.length) {
    const v = combined[i];
    let run = 1;
    while (i + run < combined.length && combined[i + run] === v) run++;
    const origRun = run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        rle.push([18, take]);
        run -= take;
      }
      if (run >= 3) {
        rle.push([17, run]);
        run = 0;
      }
      while (run > 0) {
        rle.push([0, 0]);
        run--;
      }
    } else {
      rle.push([v, 0]);
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        rle.push([16, take]);
        run -= take;
      }
      while (run > 0) {
        rle.push([v, 0]);
        run--;
      }
    }
    i += origRun;
  }
  // Code-length-code frequencies and lengths (max 7 bits).
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  // A one-symbol code-length code is not a usable prefix code; give a
  // second symbol length 1 as well.
  let clUsed = 0;
  for (let s = 0; s < 19; s++) if (clLengths[s] > 0) clUsed++;
  if (clUsed === 1) {
    for (let s = 0; s < 19; s++) {
      if (clLengths[s] === 0) {
        clLengths[s] = 1;
        break;
      }
    }
  }
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 14 + 3 * hclen;
  for (const [s] of rle) {
    bits += clLengths[s];
    if (s === 16) bits += 2;
    else if (s === 17) bits += 3;
    else if (s === 18) bits += 7;
  }
  return { hlit, hdist, hclen, rle, clLengths, bits };
}

// ---------------------------------------------------------------------------
// Block compression: two optimal-parse iterations, fixed vs dynamic, stored
// ---------------------------------------------------------------------------
function ensureTwoCodes(lengths) {
  let used = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) used++;
  if (used === 0) {
    lengths[0] = 1;
    lengths[1] = 1;
  } else if (used === 1) {
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] === 0) {
        lengths[i] = 1;
        break;
      }
    }
  }
}

// Exact token bit cost under given code lengths (excluding block header and
// end-of-block, which the caller adds).
function tokenBits(toks, litLengths, distLengths) {
  let bits = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t < 0x2000000) bits += litLengths[t];
    else {
      const len = (t >>> 16) & 0x1ff;
      const dist = t & 0xffff;
      const lc = LEN_CODE[len];
      const dc = DIST_CODE[dist];
      bits += litLengths[257 + lc] + LEN_EXTRA[lc] + distLengths[dc] + DIST_EXTRA[dc];
    }
  }
  return bits;
}

function fixedTokenBits(toks) {
  let bits = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t < 0x2000000) bits += FIXED_LIT[t];
    else {
      const len = (t >>> 16) & 0x1ff;
      const dist = t & 0xffff;
      const lc = LEN_CODE[len];
      const dc = DIST_CODE[dist];
      bits += FIXED_LIT[257 + lc] + LEN_EXTRA[lc] + 5 + DIST_EXTRA[dc];
    }
  }
  return bits;
}

function emitTokens(w, toks, litCodes, litLengths, distCodes, distLengths) {
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t < 0x2000000) {
      w.emit(litCodes[t], litLengths[t]);
    } else {
      const len = (t >>> 16) & 0x1ff;
      const dist = t & 0xffff;
      const lc = LEN_CODE[len];
      const dc = DIST_CODE[dist];
      w.emit(litCodes[257 + lc], litLengths[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.emit(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      w.emit(distCodes[dc], distLengths[dc]);
      if (DIST_EXTRA[dc] > 0) w.emit(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitDynamicHeader(w, info, litLengths, distLengths) {
  w.emit(info.hlit - 257, 5);
  w.emit(info.hdist - 1, 5);
  w.emit(info.hclen - 4, 4);
  for (let i = 0; i < info.hclen; i++) w.emit(info.clLengths[CL_ORDER[i]], 3);
  const clCodes = canonicalCodes(info.clLengths);
  for (const [s, extra] of info.rle) {
    w.emit(clCodes[s], info.clLengths[s]);
    if (s === 16) w.emit(extra - 3, 2);
    else if (s === 17) w.emit(extra - 3, 3);
    else if (s === 18) w.emit(extra - 11, 7);
  }
}

// Compress one block of data[start, end) into the bit writer.
function compressBlock(data, start, end, isLast, w) {
  const n = end - start;
  const lenAt = new Int32Array(n);
  const distAt = new Int32Array(n);
  const len2At = new Int32Array(n);
  const dist2At = new Int32Array(n);
  findMatches(data, start, end, lenAt, distAt, len2At, dist2At);

  // Iteration 1: fixed-Huffman costs.
  const fixedLitCost = new Float64Array(288);
  const fixedDistCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) fixedLitCost[i] = FIXED_LIT[i];
  for (let i = 0; i < 30; i++) fixedDistCost[i] = 5;
  const p1 = optimalParse(data, start, end, lenAt, distAt, len2At, dist2At, fixedLitCost, fixedDistCost);
  const f1 = tokenFreqs(p1.toks);
  const litLen1 = huffmanLengths(f1.litFreq, 15);
  const distLen1 = huffmanLengths(f1.distFreq, 15);
  ensureTwoCodes(litLen1);
  ensureTwoCodes(distLen1);

  // Iteration 2: costs from the first parse's frequencies.
  const dynLitCost = new Float64Array(288);
  const dynDistCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) dynLitCost[i] = litLen1[i];
  for (let i = 0; i < 30; i++) dynDistCost[i] = distLen1[i];
  const p2 = optimalParse(data, start, end, lenAt, distAt, len2At, dist2At, dynLitCost, dynDistCost);
  const f2 = tokenFreqs(p2.toks);
  const litLen2 = huffmanLengths(f2.litFreq, 15);
  const distLen2 = huffmanLengths(f2.distFreq, 15);
  ensureTwoCodes(litLen2);
  ensureTwoCodes(distLen2);

  // Iteration 3: costs from the second parse's frequencies (zopfli-style
  // re-estimation; gains a little where the second parse's tree fits better).
  const dynLitCost3 = new Float64Array(288);
  const dynDistCost3 = new Float64Array(30);
  for (let i = 0; i < 288; i++) dynLitCost3[i] = litLen2[i];
  for (let i = 0; i < 30; i++) dynDistCost3[i] = distLen2[i];
  const p3 = optimalParse(data, start, end, lenAt, distAt, len2At, dist2At, dynLitCost3, dynDistCost3);
  const f3 = tokenFreqs(p3.toks);
  const litLen3 = huffmanLengths(f3.litFreq, 15);
  const distLen3 = huffmanLengths(f3.distFreq, 15);
  ensureTwoCodes(litLen3);
  ensureTwoCodes(distLen3);
  // Iteration 4: one more re-estimation pass.
  const dynLitCost4 = new Float64Array(288);
  const dynDistCost4 = new Float64Array(30);
  for (let i = 0; i < 288; i++) dynLitCost4[i] = litLen3[i];
  for (let i = 0; i < 30; i++) dynDistCost4[i] = distLen3[i];
  const p4 = optimalParse(data, start, end, lenAt, distAt, len2At, dist2At, dynLitCost4, dynDistCost4);
  const f4 = tokenFreqs(p4.toks);
  const litLen4 = huffmanLengths(f4.litFreq, 15);
  const distLen4 = huffmanLengths(f4.distFreq, 15);
  ensureTwoCodes(litLen4);
  ensureTwoCodes(distLen4);

  // Score each parse under both fixed and dynamic Huffman; keep the best.
  const score = (toks, litLengths, distLengths) => {
    const fixed = 3 + fixedTokenBits(toks) + 7;
    const info = dynamicHeaderInfo(litLengths, distLengths);
    const dynamic = 3 + info.bits + tokenBits(toks, litLengths, distLengths) + litLengths[256];
    return { fixed, dynamic, info, total: Math.min(fixed, dynamic) };
  };
  const s1 = score(p1.toks, litLen1, distLen1);
  const s2 = score(p2.toks, litLen2, distLen2);
  const s3 = score(p3.toks, litLen3, distLen3);
  const s4 = score(p4.toks, litLen4, distLen4);
  const parses = [
    { toks: p1.toks, litLengths: litLen1, distLengths: distLen1, ...s1 },
    { toks: p2.toks, litLengths: litLen2, distLengths: distLen2, ...s2 },
    { toks: p3.toks, litLengths: litLen3, distLengths: distLen3, ...s3 },
    { toks: p4.toks, litLengths: litLen4, distLengths: distLen4, ...s4 },
  ];
  let best = parses[0];
  for (const c of parses) if (c.total < best.total) best = c;

  // Stored blocks, if smaller.
  const chunks = Math.max(1, Math.ceil(n / 65535));
  const storedBits = 8 * (1 + 4 * chunks + n);
  if (storedBits < best.total) {
    w.emit(isLast ? 1 : 0, 1);
    w.emit(0, 2);
    w.align();
    for (let k = 0; k < chunks; k++) {
      const from = k * 65535;
      const len = Math.min(65535, n - from);
      w.grow(4 + len);
      w.out[w.at++] = len & 0xff;
      w.out[w.at++] = len >>> 8;
      w.out[w.at++] = ~len & 0xff;
      w.out[w.at++] = (~len >>> 8) & 0xff;
      w.out.set(data.subarray(start + from, start + from + len), w.at);
      w.at += len;
    }
    return;
  }

  const useDynamic = best.dynamic <= best.fixed;
  w.emit(isLast ? 1 : 0, 1);
  if (useDynamic) {
    w.emit(2, 2);
    emitDynamicHeader(w, best.info, best.litLengths, best.distLengths);
    const litCodes = canonicalCodes(best.litLengths);
    const distCodes = canonicalCodes(best.distLengths);
    emitTokens(w, best.toks, litCodes, best.litLengths, distCodes, best.distLengths);
    w.emit(litCodes[256], best.litLengths[256]);
  } else {
    w.emit(1, 2);
    const litCodes = canonicalCodes(FIXED_LIT);
    const distCodes = canonicalCodes(FIXED_DIST);
    emitTokens(w, best.toks, litCodes, FIXED_LIT, distCodes, FIXED_DIST);
    w.emit(litCodes[256], 7);
  }
}

// The raw deflate stream of `data` (no zlib wrapper).
function deflateOptimal(data) {
  const w = new BitWriter();
  let start = 0;
  while (start < data.length) {
    const end = Math.min(data.length, start + BLOCK);
    compressBlock(data, start, end, end === data.length, w);
    start = end;
  }
  return w.bytes();
}

function zlibWrap(deflateBytes, raw) {
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflateBytes, 2);
  const a = adler32(raw);
  out[2 + deflateBytes.length] = (a >>> 24) & 0xff;
  out[2 + deflateBytes.length + 1] = (a >>> 16) & 0xff;
  out[2 + deflateBytes.length + 2] = (a >>> 8) & 0xff;
  out[2 + deflateBytes.length + 3] = a & 0xff;
  return out;
}

// The zlib stream of `data`: our optimal-parsing deflate, or zlib level 9
// when that is smaller. `z9` is a zlib level 9 stream of the same data made
// already (by screening), reused instead of recomputed.
function deflateStream(data, z9 = null) {
  const mine = zlibWrap(deflateOptimal(data), data);
  const theirs = z9 ?? deflateSync(data, { level: 9, memLevel: 9 });
  return mine.length <= theirs.length ? mine : new Uint8Array(theirs.buffer, theirs.byteOffset, theirs.length);
}

// ---------------------------------------------------------------------------
// PNG assembly
// ---------------------------------------------------------------------------
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// One image: try the colour forms, filter and compress each, keep smallest.
// ---------------------------------------------------------------------------
function encodeImage(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ colourType: 3, bpp: 1, order: 'count' });
    forms.push({ colourType: 3, bpp: 1, order: 'luminance' });
    if (grey) forms.push({ colourType: 0, bpp: 1 });
  } else {
    const key = opaque ? null : transparentKey(rgba, grey);
    let ct;
    let trns = null;
    if (grey) {
      ct = opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Uint8Array.of(0, key);
    } else {
      ct = opaque || key !== null ? 2 : 6;
      if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
    forms.push({ colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], trns });
  }
  let best = null;
  for (const form of forms) {
    let samples;
    let plte = null;
    let trns = form.trns ?? null;
    if (form.colourType === 3) {
      const p = paletteForm(rgba, colours, form.order);
      samples = p.indices;
      plte = p.plte;
      trns = p.trns;
    } else {
      samples = samplesOf(rgba, form.colourType);
    }
    // Filter strategies, as the kit's screen tries them: one fixed filter
    // for every row, the adaptive minimum-sum / fewest-pairs / entropy
    // choices, and brute force. Screen each with zlib level 9 (fast) and
    // run our deflate only on the winner: a fixed filter often wins outright
    // on captures, where per-row filtering breaks matches across rows.
    const cands = [];
    for (const t of [0, 1, 2, 4]) cands.push(filterFixed(samples, width, height, form.bpp, t));
    const adaptive = filterAdaptive(samples, width, height, form.bpp);
    cands.push(adaptive.minsum, adaptive.pairs, adaptive.entropy);
    cands.push(filterBrute(samples, width, height, form.bpp));
    // Screen with zlib level 6 (fast, ranks like level 9), then run level 9
    // only on the two best: level 9 on every candidate costs seconds.
    const screened = cands.map((raw) => ({ raw, z6: deflateSync(raw, { level: 6, memLevel: 9 }).length }));
    screened.sort((a, b) => a.z6 - b.z6);
    let winner = null;
    for (const { raw } of screened.slice(0, 2)) {
      const z9 = deflateSync(raw, { level: 9, memLevel: 9 });
      if (winner === null || z9.length < winner.z9.length) winner = { raw, z9 };
    }
    const stream = deflateStream(winner.raw, winner.z9);
    const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
    if (plte !== null) chunks.push(['PLTE', plte]);
    if (trns !== null) chunks.push(['tRNS', trns]);
    chunks.push(['IDAT', stream]);
    chunks.push(['IEND', new Uint8Array(0)]);
    const png = pngOf(chunks);
    if (best === null || png.length < best.length) best = png;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Main: answer every instance of the set in one run.
// ---------------------------------------------------------------------------
function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
  }
}

if (process.argv[1] && process.argv[1].endsWith('main.ts')) main();
