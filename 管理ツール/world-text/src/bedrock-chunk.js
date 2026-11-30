'use strict';
// Bedrock版(統合版)のチャンク: LevelDBのキー・値 ⇔ テキスト用オブジェクト。
//
// チャンクのキー: x(int32 LE) z(int32 LE) [ディメンション(int32 LE。0なら省略)] タグ(1byte) [サブチャンク番号(タグ47のみ)]
// ブロックの並び: インデックス = x*256 + z*16 + y。テキストでは Java版と同じく「高さ1段=1行(z*16+x の256マス)」にする。
const nbt = require('./nbt');
const snbt = require('./snbt');
const rle = require('./rle');
const { ceilLog2 } = require('./packed');
const { canonicalize, paletteToObject, paletteFromObject } = require('./chunk');

const TAG = { DATA3D: 43, VERSION: 44, SUBCHUNK: 47, BLOCK_ENTITY: 49, PENDING_TICKS: 51, FINALIZED: 54 };
const KNOWN_TAGS = new Set([...Array(28).keys()].map((i) => i + 43).concat([118])); // 43..70 と 118
const BITS_OK = new Set([0, 1, 2, 3, 4, 5, 6, 8, 16]);
const MAX_COORD = 1 << 24;
const hex = (b) => Buffer.from(b).toString('hex');

// ---------------------------------------------------------------- キーの分類

/** チャンク形式のキーなら { x, z, dim, tag, sub } を返す。そうでなければ null */
function parseChunkKey(key) {
  const L = key.length;
  if (L !== 9 && L !== 10 && L !== 13 && L !== 14) return null;
  const x = key.readInt32LE(0);
  const z = key.readInt32LE(4);
  if (Math.abs(x) >= MAX_COORD || Math.abs(z) >= MAX_COORD) return null;
  const withDim = L >= 13;
  const tag = key[withDim ? 12 : 8];
  if (!KNOWN_TAGS.has(tag)) return null;
  const hasSub = L === 10 || L === 14;
  if (hasSub && tag !== TAG.SUBCHUNK) return null;
  if (!hasSub && tag === TAG.SUBCHUNK) return null;
  const dim = withDim ? key.readInt32LE(8) : 0;
  return { x, z, dim, tag, sub: hasSub ? key.readInt8(L - 1) : null };
}

function chunkKey(x, z, dim, tag, sub) {
  const parts = [Buffer.alloc(8)];
  parts[0].writeInt32LE(x, 0);
  parts[0].writeInt32LE(z, 4);
  if (dim !== 0) { const d = Buffer.alloc(4); d.writeInt32LE(dim); parts.push(d); }
  parts.push(Buffer.from([tag]));
  if (sub !== null && sub !== undefined) parts.push(Buffer.from([sub & 0xff]));
  return Buffer.concat(parts);
}

const DIGP = Buffer.from('digp');
const ACTOR = Buffer.from('actorprefix');

/** digp キーなら { x, z, dim } を返す */
function parseDigpKey(key) {
  if ((key.length !== 12 && key.length !== 16) || !key.subarray(0, 4).equals(DIGP)) return null;
  return { x: key.readInt32LE(4), z: key.readInt32LE(8), dim: key.length === 16 ? key.readInt32LE(12) : 0 };
}

function digpKey(x, z, dim) {
  const b = Buffer.alloc(dim !== 0 ? 16 : 12);
  DIGP.copy(b);
  b.writeInt32LE(x, 4);
  b.writeInt32LE(z, 8);
  if (dim !== 0) b.writeInt32LE(dim, 12);
  return b;
}

const actorKey = (idBytes) => Buffer.concat([ACTOR, idBytes]);
const isActorKey = (key) => key.length === 19 && key.subarray(0, 11).equals(ACTOR);

/**
 * LevelDBの全エントリを、チャンクごとにまとめる。
 * 戻り値: { chunks: Map("dim,x,z" → { dim, x, z, tags: Map(tag → Buffer), subs: Map(sub → Buffer), digp: Buffer|null }),
 *          actors: Map(idHex → Buffer), misc: [{ key, value }] }
 * 実体のないエンティティ(digp)だけのチャンクも chunks に入る。どのdigpからも参照されないactorはmiscに入れる。
 */
function groupEntries(entries) {
  const chunks = new Map();
  const get = (dim, x, z) => {
    const id = `${dim},${x},${z}`;
    if (!chunks.has(id)) chunks.set(id, { dim, x, z, tags: new Map(), subs: new Map(), digp: null });
    return chunks.get(id);
  };
  const actors = new Map();
  const rest = [];
  for (const e of entries) {
    const ck = parseChunkKey(e.key);
    if (ck) {
      const c = get(ck.dim, ck.x, ck.z);
      if (ck.tag === TAG.SUBCHUNK) c.subs.set(ck.sub, e.value); else c.tags.set(ck.tag, e.value);
      continue;
    }
    const dk = parseDigpKey(e.key);
    if (dk) {
      if (e.value.length % 8 !== 0) rest.push(e);
      else if (e.value.length > 0) get(dk.dim, dk.x, dk.z).digp = e.value; // 空のdigpは「エンティティなし」と同じなので捨てる
      continue;
    }
    if (isActorKey(e.key)) { actors.set(hex(e.key.subarray(11)), e); continue; }
    rest.push(e);
  }
  const referenced = new Set();
  for (const c of chunks.values()) {
    if (!c.digp) continue;
    for (let i = 0; i < c.digp.length; i += 8) referenced.add(hex(c.digp.subarray(i, i + 8)));
  }
  const misc = rest;
  for (const [id, e] of actors) if (!referenced.has(id)) misc.push(e);
  const byId = new Map();
  for (const [id, e] of actors) if (referenced.has(id)) byId.set(id, e.value);
  return { chunks, actors: byId, misc };
}

// ---------------------------------------------------------------- ブロックステート文字列

const BARE = /^[^\[\]@=,"]+$/;

function stateToString(entry) {
  const name = entry.get('name');
  const states = entry.get('states');
  const version = entry.get('version');
  const extraKeys = [...entry.keys()].filter((k) => k !== 'name' && k !== 'states' && k !== 'version');
  let compact = name && name.type === 'string' && BARE.test(name.value) && extraKeys.length === 0
    && (!states || states.type === 'compound') && (!version || version.type === 'int');
  const kv = [];
  if (compact && states) {
    for (const k of Array.from(states.value.keys()).sort()) {
      const t = states.value.get(k);
      if (!BARE.test(k)) { compact = false; break; }
      if (t.type === 'byte' && (t.value === 0 || t.value === 1)) kv.push(`${k}=${t.value === 1}`);
      else if (t.type === 'int') kv.push(`${k}=${t.value}`);
      else if (t.type === 'string') kv.push(`${k}=${JSON.stringify(t.value)}`);
      else { compact = false; break; }
    }
  }
  if (!compact) return snbt.stringify(nbt.compound(entry));
  return name.value + (kv.length ? `[${kv.join(',')}]` : '') + (version ? `@${version.value}` : '');
}

function stringToState(s) {
  if (s.startsWith('{')) {
    const t = snbt.parse(s);
    if (t.type !== 'compound') throw new Error(`ブロックステートの書式が不正です: ${s}`);
    return t.value;
  }
  let i = 0;
  while (i < s.length && !'[@'.includes(s[i])) i++;
  const name = s.slice(0, i);
  if (!BARE.test(name)) throw new Error(`ブロックステートの書式が不正です: "${s}"`);
  const states = new Map();
  if (s[i] === '[') {
    i++;
    for (;;) {
      let j = i;
      while (j < s.length && s[j] !== '=') j++;
      const k = s.slice(i, j);
      if (!BARE.test(k) || s[j] !== '=') throw new Error(`ブロックステートのプロパティが不正です: "${s}"`);
      j++;
      let value;
      if (s[j] === '"') {
        let m = j + 1;
        while (m < s.length && s[m] !== '"') m += s[m] === '\\' ? 2 : 1;
        value = nbt.tag('string', JSON.parse(s.slice(j, m + 1)));
        j = m + 1;
      } else {
        let m = j;
        while (m < s.length && s[m] !== ',' && s[m] !== ']') m++;
        const raw = s.slice(j, m);
        if (raw === 'true') value = nbt.tag('byte', 1);
        else if (raw === 'false') value = nbt.tag('byte', 0);
        else if (/^-?\d+$/.test(raw)) value = nbt.tag('int', Number(raw) | 0);
        else throw new Error(`ブロックステートの値が不正です: "${s}"`);
        j = m;
      }
      states.set(k, value);
      if (s[j] === ',') { i = j + 1; continue; }
      if (s[j] === ']') { i = j + 1; break; }
      throw new Error(`ブロックステートの書式が不正です: "${s}"`);
    }
  }
  let version = null;
  if (i < s.length) {
    const m = /^@(-?\d+)$/.exec(s.slice(i));
    if (!m) throw new Error(`ブロックステートの書式が不正です: "${s}"`);
    version = Number(m[1]) | 0;
  }
  const out = new Map([['name', nbt.tag('string', name)], ['states', nbt.compound(states)]]);
  if (version !== null) out.set('version', nbt.tag('int', version));
  return out;
}

// ---------------------------------------------------------------- パックされたストレージ

class Cursor {
  constructor(buf, pos) { this.buf = buf; this.pos = pos; }
  need(n) { if (this.pos + n > this.buf.length) throw new Error('データが途中で終わっています'); }
  u8() { this.need(1); return this.buf[this.pos++]; }
  i32() { this.need(4); const v = this.buf.readInt32LE(this.pos); this.pos += 4; return v; }
}

function unpackWords(cur, bits) {
  const per = Math.floor(32 / bits);
  const words = Math.ceil(4096 / per);
  cur.need(words * 4);
  const mask = (1 << bits) - 1;
  const out = new Uint16Array(4096);
  for (let i = 0; i < 4096; i++) {
    const w = cur.buf.readUInt32LE(cur.pos + Math.floor(i / per) * 4);
    out[i] = (w >>> ((i % per) * bits)) & mask;
  }
  cur.pos += words * 4;
  return out;
}

function packWords(indices, bits) {
  const per = Math.floor(32 / bits);
  const words = Math.ceil(4096 / per);
  const buf = Buffer.alloc(words * 4);
  for (let i = 0; i < 4096; i++) {
    const at = Math.floor(i / per) * 4;
    buf.writeUInt32LE((buf.readUInt32LE(at) | (indices[i] << ((i % per) * bits))) >>> 0, at);
  }
  return buf;
}

const storageBits = (n) => [1, 2, 3, 4, 5, 6, 8, 16].find((b) => (1 << b) >= n);

/** ブロックのストレージ1つ: { names: [文字列], indices } */
function readBlockStorage(cur) {
  const f = cur.u8();
  const bits = f >> 1;
  if (f & 1) throw new Error('ネットワーク形式(runtime)のストレージは未対応です');
  if (!BITS_OK.has(bits)) throw new Error(`未対応のbits: ${bits}`);
  let indices = new Uint16Array(4096);
  let count = 1;
  if (bits > 0) { indices = unpackWords(cur, bits); count = cur.i32(); }
  if (count < 1 || count > 4096) throw new Error(`パレットの数が不正です: ${count}`);
  const names = [];
  for (let i = 0; i < count; i++) {
    const r = nbt.parseAt(cur.buf, cur.pos);
    cur.pos = r.pos;
    names.push(stateToString(r.tag.value));
  }
  for (let i = 0; i < 4096; i++) if (indices[i] >= count) throw new Error('パレット範囲外のブロックがあります');
  return { names, indices };
}

function writeBlockStorage(parts, names, indices) {
  const entries = names.map((n) => nbt.serialize(nbt.compound(stringToState(n)), '', { le: true }));
  if (names.length === 1) {
    parts.push(Buffer.from([0]), entries[0]);
    return;
  }
  const bits = storageBits(names.length);
  const count = Buffer.alloc(4);
  count.writeInt32LE(names.length);
  parts.push(Buffer.from([bits << 1]), packWords(indices, bits), count, ...entries);
}

/** idx = x*256 + z*16 + y の並びを、高さごとの行(z*16+x)に並べ替える */
function toLayers(indices) {
  const layers = [];
  for (let y = 0; y < 16; y++) {
    const row = new Uint16Array(256);
    for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) row[z * 16 + x] = indices[x * 256 + z * 16 + y];
    layers.push(rle.encode(row));
  }
  return layers;
}

function fromLayers(lines, max, what) {
  if (!Array.isArray(lines) || lines.length !== 16) throw new Error(`${what}: layersは16行(y=0..15)の配列にしてください`);
  const out = new Uint16Array(4096);
  lines.forEach((line, y) => {
    const row = rle.decode(line, 256, max, `${what}.layers[${y}]`);
    for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) out[x * 256 + z * 16 + y] = row[z * 16 + x];
  });
  return out;
}

function storageToText(names, indices) {
  const c = canonicalize(names, indices);
  const t = { palette: paletteToObject(c.palette) };
  if (c.palette.length > 1) t.layers = toLayers(c.indices);
  return t;
}

function storageFromText(t, what) {
  const names = paletteFromObject(t && t.palette, what);
  const indices = names.length > 1 ? fromLayers(t.layers, names.length, what) : new Uint16Array(4096);
  return { names, indices };
}

// ---------------------------------------------------------------- サブチャンク

function subChunkToText(buf, keySub) {
  const cur = new Cursor(buf, 0);
  const version = cur.u8();
  let count = 1;
  let y = keySub;
  if (version === 8 || version === 9) {
    count = cur.u8();
    if (version === 9) {
      y = cur.buf.readInt8(cur.pos);
      cur.pos++;
      if (y !== keySub) throw new Error(`サブチャンクのy(${y})がキーの番号(${keySub})と違います`);
    }
  } else if (version !== 1) {
    throw new Error(`未対応のサブチャンク形式です: version ${version}`);
  }
  const storages = [];
  for (let i = 0; i < count; i++) {
    const s = readBlockStorage(cur);
    storages.push(storageToText(s.names, s.indices));
  }
  if (cur.pos !== buf.length) throw new Error('サブチャンクの末尾に余分なデータがあります');
  return { y, format: version, storages };
}

function subChunkFromText(t) {
  if (!t || !Number.isInteger(t.y) || t.y < -128 || t.y > 127) throw new Error('セクションのyは-128〜127の整数にしてください');
  if (![1, 8, 9].includes(t.format)) throw new Error(`セクションy=${t.y}: formatは1/8/9のいずれかです`);
  if (!Array.isArray(t.storages) || t.storages.length < 1) throw new Error(`セクションy=${t.y}: storagesが空です`);
  if (t.format === 1 && t.storages.length !== 1) throw new Error(`セクションy=${t.y}: format 1 のstorageは1つだけです`);
  const parts = [Buffer.from([t.format])];
  if (t.format !== 1) parts.push(Buffer.from([t.storages.length]));
  if (t.format === 9) parts.push(Buffer.from([t.y & 0xff]));
  t.storages.forEach((st, i) => {
    const s = storageFromText(st, `セクションy=${t.y}.storages[${i}]`);
    writeBlockStorage(parts, s.names, s.indices);
  });
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- Data3D（高さマップとバイオーム）

function data3dToText(buf) {
  if (buf.length < 512) throw new Error('Data3Dが短すぎます');
  const heights = new Uint16Array(256);
  for (let i = 0; i < 256; i++) heights[i] = buf.readUInt16LE(i * 2);
  const cur = new Cursor(buf, 512);
  const storages = [];
  while (cur.pos < buf.length) {
    const f = cur.u8();
    if (f === 0xff) { storages.push('same'); continue; }
    const bits = f >> 1;
    if (!BITS_OK.has(bits)) throw new Error(`バイオームの未対応のbits: ${bits}`);
    let indices = new Uint16Array(4096);
    let ids;
    if (bits === 0) {
      ids = [cur.i32()];
    } else {
      indices = unpackWords(cur, bits);
      const n = cur.i32();
      if (n < 1 || n > 4096) throw new Error('バイオームのパレット数が不正です');
      ids = [];
      for (let i = 0; i < n; i++) ids.push(cur.i32());
      for (let i = 0; i < 4096; i++) if (indices[i] >= n) throw new Error('バイオームのパレット範囲外です');
    }
    storages.push(storageToText(ids.map(String), indices));
  }
  return { heightmap: rle.encode(heights), storages };
}

function data3dFromText(t) {
  if (!t || typeof t.heightmap !== 'string' || !Array.isArray(t.storages)) throw new Error('biomesはheightmapとstoragesが必要です');
  const heights = rle.decode(t.heightmap, 256, 65536, 'biomes.heightmap');
  const parts = [Buffer.alloc(512)];
  heights.forEach((h, i) => parts[0].writeUInt16LE(h, i * 2));
  t.storages.forEach((st, i) => {
    if (st === 'same') { parts.push(Buffer.from([0xff])); return; }
    const s = storageFromText(st, `biomes.storages[${i}]`);
    const ids = s.names.map((n) => {
      if (!/^-?\d+$/.test(n)) throw new Error(`biomes.storages[${i}]: バイオームIDは整数の文字列にしてください ("${n}")`);
      return Number(n) | 0;
    });
    const idBuf = Buffer.alloc(ids.length * 4);
    ids.forEach((v, k) => idBuf.writeInt32LE(v, k * 4));
    if (ids.length === 1) { parts.push(Buffer.from([1]), idBuf); return; }
    const bits = storageBits(ids.length);
    const count = Buffer.alloc(4);
    count.writeInt32LE(ids.length);
    parts.push(Buffer.from([(bits << 1) | 1]), packWords(s.indices, bits), count, idBuf);
  });
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- NBTが連なる値（ブロックエンティティ等）

/** 値をNBTの並びとして読み、書き戻して同じバイト列になるときだけ返す。ならなければ null */
function nbtSequence(buf) {
  try {
    const list = nbt.parseSequence(buf);
    const again = Buffer.concat(list.map((r) => nbt.serialize(r.tag, r.name, { le: true })));
    return again.equals(buf) ? list : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- チャンク全体

/** groupEntries の1チャンク分 → テキスト用オブジェクト。actors は idHex → 値 */
function chunkToText(c, actors) {
  const text = { chunk: [c.x, c.z] };
  const extra = {};
  const t = c.tags;
  if (t.has(TAG.VERSION)) {
    if (t.get(TAG.VERSION).length === 1) text.chunkVersion = t.get(TAG.VERSION)[0]; else extra[TAG.VERSION] = hex(t.get(TAG.VERSION));
  }
  if (t.has(TAG.FINALIZED)) {
    if (t.get(TAG.FINALIZED).length === 4) text.finalized = t.get(TAG.FINALIZED).readInt32LE(0); else extra[TAG.FINALIZED] = hex(t.get(TAG.FINALIZED));
  }
  if (c.subs.size) {
    text.sections = Array.from(c.subs.keys()).sort((a, b) => a - b).map((sub) => {
      try { return subChunkToText(c.subs.get(sub), sub); } catch (e) { throw new Error(`セクション${sub}: ${e.message}`); }
    });
  }
  if (t.has(TAG.DATA3D)) {
    try { text.biomes = data3dToText(t.get(TAG.DATA3D)); } catch (e) { throw new Error(`Data3D: ${e.message}`); }
  }
  if (t.has(TAG.BLOCK_ENTITY)) {
    const list = nbtSequence(t.get(TAG.BLOCK_ENTITY));
    const ok = list && list.every((r) => r.name === '' && ['x', 'y', 'z'].every((k) => r.tag.value.has(k) && r.tag.value.get(k).type === 'int'));
    if (ok) {
      text.blockEntities = list.map((r) => {
        const m = new Map(r.tag.value);
        const pos = ['x', 'y', 'z'].map((k) => { const v = m.get(k).value; m.delete(k); return v; });
        return { pos, nbt: snbt.stringify(nbt.compound(m)) };
      });
    } else {
      extra[TAG.BLOCK_ENTITY] = hex(t.get(TAG.BLOCK_ENTITY));
    }
  }
  if (t.has(TAG.PENDING_TICKS)) {
    const list = nbtSequence(t.get(TAG.PENDING_TICKS));
    if (list && list.every((r) => r.name === '')) text.pendingTicks = list.map((r) => snbt.stringify(r.tag));
    else extra[TAG.PENDING_TICKS] = hex(t.get(TAG.PENDING_TICKS));
  }
  const handled = new Set(Object.values(TAG));
  for (const [tag, value] of t) if (!handled.has(tag)) extra[tag] = hex(value);
  if (c.digp) {
    text.entities = [];
    for (let i = 0; i < c.digp.length; i += 8) {
      const id = hex(c.digp.subarray(i, i + 8));
      const v = actors.get(id);
      if (!v) { text.entities.push({ id }); continue; }
      const list = nbtSequence(v);
      if (list && list.length === 1 && list[0].name === '') text.entities.push({ id, nbt: snbt.stringify(list[0].tag) });
      else text.entities.push({ id, hex: hex(v) });
    }
  }
  const keys = Object.keys(extra).sort((a, b) => Number(a) - Number(b));
  if (keys.length) text.extra = Object.fromEntries(keys.map((k) => [k, extra[k]]));
  return text;
}

/** テキスト用オブジェクト → LevelDBのエントリの配列 [{ key, value }] */
function chunkFromText(text, dim) {
  if (!text || !Array.isArray(text.chunk) || text.chunk.length !== 2 || !text.chunk.every(Number.isInteger)) {
    throw new Error('chunkは [x, z] の整数配列にしてください');
  }
  const [x, z] = text.chunk;
  const out = [];
  const put = (tag, value, sub) => out.push({ key: chunkKey(x, z, dim, tag, sub), value });

  if (text.chunkVersion !== undefined) {
    if (!Number.isInteger(text.chunkVersion) || text.chunkVersion < 0 || text.chunkVersion > 255) throw new Error('chunkVersionは0〜255の整数にしてください');
    put(TAG.VERSION, Buffer.from([text.chunkVersion]));
  }
  if (text.finalized !== undefined) {
    if (!Number.isInteger(text.finalized)) throw new Error('finalizedは整数にしてください');
    const b = Buffer.alloc(4);
    b.writeInt32LE(text.finalized);
    put(TAG.FINALIZED, b);
  }
  if (text.sections !== undefined) {
    if (!Array.isArray(text.sections)) throw new Error('sectionsは配列にしてください');
    const seen = new Set();
    for (const s of text.sections) {
      const v = subChunkFromText(s);
      if (seen.has(s.y)) throw new Error(`セクションy=${s.y}が重複しています`);
      seen.add(s.y);
      put(TAG.SUBCHUNK, v, s.y);
    }
  }
  if (text.biomes !== undefined) put(TAG.DATA3D, data3dFromText(text.biomes));
  if (text.blockEntities !== undefined) {
    const bufs = text.blockEntities.map((b, i) => {
      if (!b || !Array.isArray(b.pos) || b.pos.length !== 3 || !b.pos.every(Number.isInteger)) throw new Error(`blockEntities[${i}].posは [x, y, z] にしてください`);
      if (typeof b.nbt !== 'string') throw new Error(`blockEntities[${i}].nbtは文字列(SNBT)にしてください`);
      const tg = snbt.parse(b.nbt);
      if (tg.type !== 'compound') throw new Error(`blockEntities[${i}].nbtはcompoundにしてください`);
      const m = new Map(tg.value);
      m.set('x', nbt.tag('int', b.pos[0])); m.set('y', nbt.tag('int', b.pos[1])); m.set('z', nbt.tag('int', b.pos[2]));
      return nbt.serialize(nbt.compound(m), '', { le: true });
    });
    if (bufs.length) put(TAG.BLOCK_ENTITY, Buffer.concat(bufs));
  }
  if (text.pendingTicks !== undefined) {
    const bufs = text.pendingTicks.map((s, i) => {
      const tg = snbt.parse(s);
      if (tg.type !== 'compound') throw new Error(`pendingTicks[${i}]はcompoundにしてください`);
      return nbt.serialize(tg, '', { le: true });
    });
    if (bufs.length) put(TAG.PENDING_TICKS, Buffer.concat(bufs));
  }
  for (const [k, v] of Object.entries(text.extra || {})) {
    if (!/^\d+$/.test(k) || Number(k) > 255) throw new Error(`extra.${k}: キーはタグ番号(0〜255)にしてください`);
    if (typeof v !== 'string' || !/^([0-9a-f]{2})*$/.test(v)) throw new Error(`extra.${k}: 値は16進数の文字列にしてください`);
    const tag = Number(k);
    if (out.some((e) => e.key.equals(chunkKey(x, z, dim, tag, null)))) throw new Error(`extra.${k} は他の項目と重複しています`);
    put(tag, Buffer.from(v, 'hex'));
  }
  if (text.entities !== undefined) {
    if (!Array.isArray(text.entities)) throw new Error('entitiesは配列にしてください');
    const ids = [];
    text.entities.forEach((e, i) => {
      if (!e || typeof e.id !== 'string' || !/^[0-9a-f]{16}$/.test(e.id)) throw new Error(`entities[${i}].idは16桁の16進数にしてください`);
      const id = Buffer.from(e.id, 'hex');
      ids.push(id);
      if (e.nbt !== undefined) {
        const tg = snbt.parse(e.nbt);
        if (tg.type !== 'compound') throw new Error(`entities[${i}].nbtはcompoundにしてください`);
        out.push({ key: actorKey(id), value: nbt.serialize(tg, '', { le: true }) });
      } else if (e.hex !== undefined) {
        out.push({ key: actorKey(id), value: Buffer.from(e.hex, 'hex') });
      }
    });
    if (ids.length) out.push({ key: digpKey(x, z, dim), value: Buffer.concat(ids) });
  }
  return out;
}

module.exports = { groupEntries, chunkToText, chunkFromText, parseChunkKey, stateToString, stringToState, subChunkToText, subChunkFromText, data3dToText, data3dFromText, nbtSequence };
