'use strict';
// チャンク（テキスト形式の JSON）の Java版 ⇔ 統合版 の変換。ブロックとバイオームだけを変換する。
//
// 変換しないもの（件数を数えて報告する）: ブロックエンティティ・エンティティ・extra（構造物など）。
// 光量・高さマップなど、ゲームが作り直すものは持ち越さない（統合版の高さマップだけは、ブロックから計算して書く）。
const rle = require('../rle');
const snbt = require('../snbt');
const { javaSignToBedrock, bedrockSignToJava, javaBlockEntityToBedrock, bannerToJava } = require('./blockentity');
const { canonicalize, paletteToObject, paletteFromObject } = require('../chunk');

const JAVA_AIR = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);
const MIN_SECTION = { 'minecraft:overworld': -4 };
const MAX_SECTION = { 'minecraft:overworld': 19 };
const minSection = (dim) => (dim in MIN_SECTION ? MIN_SECTION[dim] : 0);
const maxSection = (dim) => (dim in MAX_SECTION ? MAX_SECTION[dim] : 15);

/** テキストの1ストレージ { palette, layers? } → { names, indices }（indices は y*256+z*16+x の並び。Java・統合版のテキストで共通） */
function decodeStorage(st, what) {
  const names = paletteFromObject(st.palette, what);
  let indices = new Uint16Array(4096);
  if (names.length > 1) {
    if (!Array.isArray(st.layers) || st.layers.length !== 16) throw new Error(`${what}: layersは16行にしてください`);
    st.layers.forEach((line, y) => indices.set(rle.decode(line, 256, names.length, `${what}.layers[${y}]`), y * 256));
  }
  return { names, indices };
}

// ---- ドアのちょうつがい
// 統合版のドアは、ちょうつがい（door_hinge_bit）を上半分だけが持ち、下半分は常に false。Java は両方の半分が同じ値を持つ。
// そのため、統合版 → Java では、真上の上半分のちょうつがいを、下半分にも写す。
const DOOR_LOWER = /^minecraft:[a-z_]*door\[(?=[^\]]*door_hinge_bit=false)(?=[^\]]*upper_block_bit=false)/;
const DOOR_UPPER_RIGHT = /^minecraft:[a-z_]*door\[(?=[^\]]*door_hinge_bit=true)(?=[^\]]*upper_block_bit=true)/;

/** secs: Map(y → { names, indices })（indices は y*256+z*16+x）。下半分のドアで、真上が「右ちょうつがいの上半分」のものを、door_hinge_bit=true に書き換える */
function fixDoorHinges(secs) {
  for (const [y, sec] of secs) {
    if (!sec.names.some((n) => DOOR_LOWER.test(n))) continue;
    const variant = new Map(); // 元の palette 番号 → 書き換えた palette 番号
    const above = secs.get(y + 1);
    for (let i = 0; i < 4096; i++) {
      const p = sec.indices[i];
      if (!DOOR_LOWER.test(sec.names[p])) continue;
      let up;
      if (i < 3840) up = sec.names[sec.indices[i + 256]];
      else if (above) up = above.names[above.indices[i - 3840]];
      if (up === undefined || !DOOR_UPPER_RIGHT.test(up)) continue;
      let q = variant.get(p);
      if (q === undefined) {
        q = sec.names.length;
        sec.names.push(sec.names[p].replace('door_hinge_bit=false', 'door_hinge_bit=true'));
        variant.set(p, q);
      }
      sec.indices[i] = q;
    }
  }
}

function encodeStorage(names, indices) {
  const c = canonicalize(names, indices);
  const t = { palette: paletteToObject(c.palette) };
  if (c.palette.length > 1) {
    t.layers = [];
    for (let y = 0; y < 16; y++) t.layers.push(rle.encode(c.indices, y * 256, y * 256 + 256));
  }
  return t;
}

/** Java の 4x4x4 バイオーム（cells は y*16+z*4+x）→ 16x16x16 の並び（y*256+z*16+x） */
function expandBiomes(cells) {
  const out = new Uint16Array(4096);
  for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
    out[y * 256 + z * 16 + x] = cells[(y >> 2) * 16 + (z >> 2) * 4 + (x >> 2)];
  }
  return out;
}

function shrinkBiomes(indices) {
  const cells = new Uint16Array(64);
  for (let y = 0; y < 4; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) {
    cells[y * 16 + z * 4 + x] = indices[(y * 4) * 256 + (z * 4) * 16 + x * 4];
  }
  return cells;
}

/** SNBT 文字列の最上位の id（ブロックエンティティ・エンティティの種類名） */
const entityId = (text) => {
  try {
    const t = snbt.parse(text);
    const id = t.value.get('id');
    return id ? String(id.value) : '?';
  } catch { return '?'; }
};

// ---- ベッドの色
// 統合版のベッドは、色をブロックエンティティ（{id:"Bed", color:<0〜15>b}）で持つ。Java はブロック名（blue_bed など）。
const BED_COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];
const BED_COLOR_OF = /^minecraft:([a-z_]+)_bed(\[|$)/;
const mod16 = (v) => ((v % 16) + 16) % 16;

/** Bedrock のテキストのブロックエンティティから、ベッドの位置 "x,y,z" → 色の名前 を作る */
function bedColors(blockEntities) {
  const out = new Map();
  for (const be of blockEntities || []) {
    if (!be || typeof be.nbt !== 'string' || !/id:"Bed"/.test(be.nbt)) continue;
    try {
      const c = snbt.parse(be.nbt).value.get('color');
      const name = c && BED_COLORS[Number(c.value)];
      if (name) out.set(be.pos.join(','), name);
    } catch { /* 読めないものは、無視（赤になる） */ }
  }
  return out;
}

/** 変換できなかったものの置き換え */
function substitute(onUnmapped, original, airState) {
  if (onUnmapped === 'air') return airState;
  if (onUnmapped === 'keep') return original;
  return null; // error: 呼び出し側で記録して失敗にする
}

class Report {
  constructor() {
    this.chunks = 0;
    this.unmapped = new Map(); // 変換できなかった状態 → { reason, chunks }
    this.dropped = new Map(); // 変換しなかったブロックエンティティ/エンティティの種類 → 個数
    this.biomeWarnings = new Set();
  }
  unmap(state, reason, chunkKey) {
    const e = this.unmapped.get(state) || { reason, chunks: new Set() };
    e.chunks.add(chunkKey);
    this.unmapped.set(state, e);
  }
  drop(kind, n = 1) { this.dropped.set(kind, (this.dropped.get(kind) || 0) + n); }
}

// ---------------------------------------------------------------- Java → 統合版

function javaChunkToBedrock(text, ctx) {
  const { conv, biomes, report, dim } = ctx;
  const key = `${text.chunk[0]},${text.chunk[1]}`;
  const air = conv.bedrockPlain('minecraft:air');
  const waterState = conv.bedrockPlain('minecraft:water', { liquid_depth: 0 });
  const out = { chunk: text.chunk, chunkVersion: ctx.bedrockChunkVersion, finalized: 2 };
  const sections = [];
  const heights = new Uint16Array(256);
  const biomeStorages = new Map();
  const javaSecs = [...(text.sections || [])].sort((a, b) => a.y - b.y);
  const bedEntities = [];
  const secInfo = new Map(); // セクション y → { indices, names0 }（ブロックエンティティを付けるセルの、変換後のブロックを調べる）

  for (const sec of javaSecs) {
    const jb = decodeStorage(sec.blocks, `セクション${sec.y}.blocks`);
    // ベッド: 色を、統合版のブロックエンティティにする
    const bedColor = jb.names.map((n) => { const m = BED_COLOR_OF.exec(n); return m ? BED_COLORS.indexOf(m[1]) : -1; });
    if (bedColor.some((c) => c >= 0)) {
      for (let i = 0; i < 4096; i++) {
        const c = bedColor[jb.indices[i]];
        if (c < 0) continue;
        bedEntities.push({ pos: [text.chunk[0] * 16 + (i & 15), sec.y * 16 + (i >> 8), text.chunk[1] * 16 + ((i >> 4) & 15)], nbt: `{BlockEntityVersion:0,color:${c}b,id:"Bed"}` });
      }
    }
    const mapped = jb.names.map((n) => {
      const r = conv.toBedrock(n);
      if (r.ok) return r;
      report.unmap(n, r.reason, key);
      const sub = substitute(ctx.onUnmapped, n, air);
      return { ok: false, state: sub, water: false };
    });
    const names0 = mapped.map((m) => m.state || air);
    secInfo.set(sec.y, { indices: jb.indices, names0, jnames: jb.names });
    const hasWater = mapped.some((m) => m.water);
    const isAir = jb.names.map((n) => JAVA_AIR.has(n));
    // 高さマップ（統合版 Data3D。x*16+z の並びと仮定）: 柱ごとの最も高い非空気ブロックの y + 65
    for (let i = 0; i < 4096; i++) {
      if (isAir[jb.indices[i]]) continue;
      const y = sec.y * 16 + (i >> 8);
      const col = (i & 15) * 16 + ((i >> 4) & 15);
      const h = y + 64 + 1;
      if (h > heights[col]) heights[col] = h;
    }
    if (names0.length === 1 && names0[0] === air && !hasWater) { /* 空のセクションは書かない */ } else {
      const storages = [encodeStorage(names0, jb.indices)];
      if (hasWater) {
        const wi = new Uint16Array(4096);
        for (let i = 0; i < 4096; i++) wi[i] = mapped[jb.indices[i]].water ? 1 : 0;
        storages.push(encodeStorage([air, waterState], wi));
      }
      sections.push({ y: sec.y, format: 9, storages });
    }
    // バイオーム
    if (sec.biomes) {
      const bnames = paletteFromObject(sec.biomes.palette, `セクション${sec.y}.biomes`);
      const cells = bnames.length > 1 ? rle.decode(sec.biomes.cells, 64, bnames.length, `セクション${sec.y}.biomes.cells`) : new Uint16Array(64);
      biomeStorages.set(sec.y, { names: bnames.map((n) => String(biomes.toBedrockId(n, report))), indices: expandBiomes(cells) });
    }
  }
  out.sections = sections;

  // Data3D のバイオーム: 最下段から最上段まで1セクションずつ。無い段は直前と同じ
  const lo = minSection(dim);
  const hi = maxSection(dim);
  const storages = [];
  let prev = null;
  for (let y = lo; y <= hi; y++) {
    const b = biomeStorages.get(y) || prev || { names: [String(biomes.toBedrockId('minecraft:plains', report))], indices: new Uint16Array(4096) };
    storages.push(encodeStorage(b.names, b.indices));
    prev = b;
  }
  out.biomes = { heightmap: rle.encode(heights), storages };
  // ブロックエンティティ（看板の文字・入れ物の中身など）。変換後に、そのセルが空気でないときだけ付ける（看板は、看板のブロックのときだけ）
  const cellBlock = (pos) => {
    const info = secInfo.get(Math.floor(pos[1] / 16));
    return info ? info.names0[info.indices[mod16(pos[1]) * 256 + mod16(pos[2]) * 16 + mod16(pos[0])]] : air;
  };
  const javaStateAt = (pos) => {
    const info = secInfo.get(Math.floor(pos[1] / 16));
    return info ? info.jnames[info.indices[mod16(pos[1]) * 256 + mod16(pos[2]) * 16 + mod16(pos[0])]] : undefined;
  };
  const converted = [];
  const carriedKeys = new Set();
  for (const be of text.blockEntities || []) {
    const id = entityId(be.nbt);
    if (id === 'minecraft:bed') { carriedKeys.add(be.pos.join(',')); continue; } // ベッドの色は、上で付けた
    const here = cellBlock(be.pos);
    if (here === air) continue;
    if (id === 'minecraft:sign' && !/^minecraft:[a-z_]*(standing|wall)_sign/.test(here)) continue;
    if (id === 'minecraft:hanging_sign' && !/_hanging_sign/.test(here)) continue;
    const nbt = javaBlockEntityToBedrock(be, (kind) => report.drop(kind), javaStateAt(be.pos));
    if (nbt === null) continue;
    carriedKeys.add(be.pos.join(','));
    if (nbt !== '') converted.push({ pos: be.pos, nbt }); // '' は、書くものが無い（種類の空のスポナーなど）
  }
  if (bedEntities.length || converted.length) out.blockEntities = [...bedEntities, ...converted];
  for (const be of text.blockEntities || []) if (!carriedKeys.has(be.pos.join(','))) report.drop(`ブロックエンティティ ${entityId(be.nbt)}`);
  for (const e of text.entities || []) report.drop(`エンティティ ${entityId(e)}`);
  report.chunks++;
  return out;
}

// ---------------------------------------------------------------- 統合版 → Java

const isBedrockWater = (s) => /^minecraft:(flowing_)?water(\[|@|$)/.test(s);

function bedrockChunkToJava(text, ctx) {
  const { conv, biomes, report, dim } = ctx;
  const key = `${text.chunk[0]},${text.chunk[1]}`;
  const lo = minSection(dim);
  const hi = maxSection(dim);
  const bySection = new Map((text.sections || []).map((s) => [s.y, s]));

  // バイオーム（Data3D）: storages[i] が y = lo + i のセクション。'same' は直前と同じ
  const bioBySection = new Map();
  if (text.biomes && Array.isArray(text.biomes.storages)) {
    let prev = null;
    text.biomes.storages.forEach((st, i) => {
      const cur = st === 'same' ? prev : decodeStorage(st, `biomes.storages[${i}]`);
      if (cur) bioBySection.set(lo + i, cur);
      prev = cur;
    });
  }
  const plains = { names: ['1'], indices: new Uint16Array(4096) };

  const beds = bedColors(text.blockEntities);
  const banners = new Map(); // 位置 → ベースの色の名前
  const javaEntities = [];
  for (const be of text.blockEntities || []) {
    if (!/id:"Banner"/.test(be.nbt || '')) continue;
    const bj = bannerToJava(be.nbt);
    if (!bj) continue;
    banners.set(be.pos.join(','), bj.color);
    javaEntities.push({ pos: be.pos, nbt: `{${bj.patterns}id:"minecraft:banner"}` });
  }
  const secYs = new Set(bySection.keys());
  for (let y = lo; y <= hi; y++) secYs.add(y);
  const decoded = new Map(); // y → 1枚目のストレージ（ドアのちょうつがいを直してから使う）
  for (const [y, sec] of bySection) decoded.set(y, decodeStorage(sec.storages[0], `セクション${y}.storages[0]`));
  fixDoorHinges(decoded);
  const sections = [];
  for (const y of [...secYs].sort((a, b) => a - b)) {
    const sec = bySection.get(y);
    const sec0 = sec ? decoded.get(y) : { names: ['minecraft:air'], indices: new Uint16Array(4096) };
    const sec1 = sec && sec.storages[1] ? decodeStorage(sec.storages[1], `セクション${y}.storages[1]`) : null;
    const water1 = sec1 ? sec1.names.map(isBedrockWater) : [];
    const combo = new Map(); // `${i0}|${w}` → Java の palette 番号
    const names = [];
    const indices = new Uint16Array(4096);
    for (let i = 0; i < 4096; i++) {
      const i0 = sec0.indices[i];
      const w = sec1 && water1[sec1.indices[i]] ? 1 : 0;
      const k = i0 * 2 + w;
      let n = combo.get(k);
      if (n === undefined) {
        const b = sec0.names[i0];
        let r;
        if (/^minecraft:air(@|$)/.test(b) && w) r = conv.toJava(conv.bedrockPlain('minecraft:water', { liquid_depth: 0 }), false);
        else r = conv.toJava(b, w === 1 && !isBedrockWater(b));
        let state;
        if (r.ok) state = r.state;
        else {
          report.unmap(b, r.reason, key);
          state = substitute(ctx.onUnmapped, b, 'minecraft:air') || 'minecraft:air';
        }
        n = names.length;
        names.push(state);
        combo.set(k, n);
      }
      indices[i] = n;
    }
    if (banners.size) { // 旗の色: white_banner / white_wall_banner を、ブロックエンティティの色の旗に置き換える
      const recolored = new Map();
      for (const [k, color] of banners) {
        const [bx, by, bz] = k.split(',').map(Number);
        if (Math.floor(by / 16) !== y) continue;
        const i = mod16(by) * 256 + mod16(bz) * 16 + mod16(bx);
        const cur = names[indices[i]];
        if (!/^minecraft:white_(wall_)?banner(\[|$)/.test(cur)) continue;
        const rk = `${indices[i]}|${color}`;
        let n2 = recolored.get(rk);
        if (n2 === undefined) { n2 = names.length; names.push(cur.replace('minecraft:white_', `minecraft:${color}_`)); recolored.set(rk, n2); }
        indices[i] = n2;
      }
    }
    if (beds.size) { // ベッドの色: ブロックエンティティの色で、red_bed を、その色のベッドに置き換える
      const recolored = new Map(); // `${palette番号}|${色}` → 新しい palette 番号
      for (const [k, color] of beds) {
        const [bx, by, bz] = k.split(',').map(Number);
        if (Math.floor(by / 16) !== y) continue;
        const i = mod16(by) * 256 + mod16(bz) * 16 + mod16(bx);
        const cur = names[indices[i]];
        if (!/^minecraft:red_bed(\[|$)/.test(cur)) continue;
        const rk = `${indices[i]}|${color}`;
        let n2 = recolored.get(rk);
        if (n2 === undefined) { n2 = names.length; names.push(cur.replace('minecraft:red_bed', `minecraft:${color}_bed`)); recolored.set(rk, n2); }
        indices[i] = n2;
      }
    }
    const blocks = encodeStorage(names, indices);
    const b = bioBySection.get(y) || plains;
    const cells = shrinkBiomes(b.indices);
    const bnames = b.names.map((id) => biomes.toJavaName(id, report));
    const cb = canonicalize(bnames, cells);
    const biomesText = { palette: paletteToObject(cb.palette) };
    if (cb.palette.length > 1) biomesText.cells = rle.encode(cb.indices);
    sections.push({ y, blocks, biomes: biomesText });
  }

  for (const be of text.blockEntities || []) {
    if (/id:"Bed"/.test(be.nbt || '') || /id:"Banner"/.test(be.nbt || '')) continue;
    if (/id:"Sign"/.test(be.nbt || '')) { const nbt = bedrockSignToJava(be.nbt); if (nbt) { javaEntities.push({ pos: be.pos, nbt }); continue; } }
    report.drop(`ブロックエンティティ ${entityId(be.nbt)}`);
  }
  for (const e of text.entities || []) report.drop(`エンティティ ${e.nbt ? entityId(e.nbt) : e.id}`);
  report.chunks++;
  const javaChunk = {
    chunk: text.chunk,
    dataVersion: ctx.dataVersion,
    status: 'minecraft:full',
    inhabitedTime: 0,
    yPos: lo,
    sections,
  };
  if (javaEntities.length) javaChunk.blockEntities = javaEntities;
  return javaChunk;
}

// ---------------------------------------------------------------- バイオーム表

function createBiomes(table) {
  const toId = new Map(Object.entries(table).filter(([k]) => !k.startsWith('_')));
  const toName = new Map([...toId].map(([n, id]) => [String(id), n]));
  return {
    toBedrockId(name, report) {
      if (toId.has(name)) return toId.get(name);
      report.biomeWarnings.add(`Java版のバイオーム ${name} は対応表に無いので plains にしました`);
      return toId.get('minecraft:plains');
    },
    toJavaName(id, report) {
      if (toName.has(String(id))) return toName.get(String(id));
      report.biomeWarnings.add(`統合版のバイオームID ${id} は対応表に無いので plains にしました`);
      return 'minecraft:plains';
    },
  };
}

module.exports = { javaChunkToBedrock, bedrockChunkToJava, fixDoorHinges, javaSignToBedrock, bedrockSignToJava, createBiomes, Report, decodeStorage, encodeStorage };
