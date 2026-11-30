'use strict';
// チャンクのNBT（1.18以降の形式）⇔ テキスト用オブジェクトの変換。
//
// 方針:
//  * ブロック・バイオーム・ブロックエンティティ・エンティティなど「人が編集する意味のあるもの」は構造化して残す。
//  * 光量・Heightmaps・LastUpdate・isLightOn は捨てる（サーバーが読み込み時に再計算する。差分ノイズにもなる）。
//  * それ以外の未知のルートタグ（structuresなど）は extra にSNBT文字列として丸ごと残す。
const nbt = require('./nbt');
const snbt = require('./snbt');
const rle = require('./rle');
const { ceilLog2, unpack, pack } = require('./packed');

const MIN_DATA_VERSION = 2825; // 1.18（チャンク形式が sections / block_states になった版）
const DROPPED = new Set(['Heightmaps', 'isLightOn', 'LastUpdate', 'Lights', 'LiquidsToBeTicked', 'ToBeTicked', 'TileTicks']);
const HANDLED = new Set(['DataVersion', 'xPos', 'yPos', 'zPos', 'Status', 'InhabitedTime',
  'sections', 'block_entities', ...DROPPED]);

const get = (m, k) => (m.has(k) ? m.get(k).value : undefined);

// ---------------------------------------------------------------- ブロックステート文字列

function stateToString(entry) {
  const name = get(entry, 'Name');
  if (typeof name !== 'string') throw new Error('パレットにNameがありません');
  const props = get(entry, 'Properties');
  if (!props || props.size === 0) return name;
  const kv = Array.from(props.keys()).sort().map((k) => `${k}=${props.get(k).value}`);
  return `${name}[${kv.join(',')}]`;
}

const STATE_RE = /^([^\[\]=,]+)(?:\[(.*)\])?$/;

function stringToState(s) {
  const m = STATE_RE.exec(s);
  if (!m) throw new Error(`ブロックステートの書式が不正です: "${s}"`);
  const map = new Map([['Name', nbt.tag('string', m[1])]]);
  if (m[2] !== undefined && m[2] !== '') {
    const props = new Map();
    for (const kv of m[2].split(',')) {
      const eq = kv.indexOf('=');
      if (eq <= 0) throw new Error(`ブロックステートのプロパティが不正です: "${s}"`);
      props.set(kv.slice(0, eq), nbt.tag('string', kv.slice(eq + 1)));
    }
    map.set('Properties', nbt.compound(props));
  }
  return map;
}

// ---------------------------------------------------------------- パレット付きコンテナ

/** 使われているエントリだけを文字列順に並べ直したパレットと、置き換え後のインデックス列を作る */
function canonicalize(names, indices) {
  const usedSet = new Set();
  for (let i = 0; i < indices.length; i++) usedSet.add(indices[i]);
  const used = Array.from(usedSet).sort((a, b) => (names[a] < names[b] ? -1 : names[a] > names[b] ? 1 : 0));
  // 同名エントリが複数あるときは先頭にまとめる
  const finalNames = [];
  const remap = new Map();
  for (const old of used) {
    let pos = finalNames.indexOf(names[old]);
    if (pos < 0) { pos = finalNames.length; finalNames.push(names[old]); }
    remap.set(old, pos);
  }
  const out = new Uint16Array(indices.length);
  for (let i = 0; i < indices.length; i++) out[i] = remap.get(indices[i]);
  return { palette: finalNames, indices: out };
}

const paletteToObject = (palette) => Object.fromEntries(palette.map((n, i) => [String(i), n]));

function paletteFromObject(obj, what) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${what}: paletteはオブジェクトである必要があります`);
  const keys = Object.keys(obj);
  if (keys.length === 0) throw new Error(`${what}: paletteが空です`);
  const out = new Array(keys.length);
  for (const k of keys) {
    if (!/^\d+$/.test(k) || Number(k) >= keys.length) throw new Error(`${what}: paletteのキーは0から始まる連番にしてください ("${k}")`);
    if (typeof obj[k] !== 'string') throw new Error(`${what}: paletteの値は文字列にしてください (${k})`);
    out[Number(k)] = obj[k];
  }
  return out;
}

// ---------------------------------------------------------------- セクション

function sectionToText(sec) {
  const y = get(sec, 'Y');
  const text = { y };

  // ブロック
  const bs = get(sec, 'block_states');
  let names;
  let indices = new Uint16Array(4096);
  if (bs && bs.has('palette')) {
    names = get(bs, 'palette').items.map(stateToString);
    const data = get(bs, 'data');
    if (names.length > 1) {
      if (!data) throw new Error(`セクション${y}: block_statesのdataがありません`);
      indices = unpack(data, Math.max(4, ceilLog2(names.length)), 4096);
      for (let i = 0; i < 4096; i++) {
        if (indices[i] >= names.length) throw new Error(`セクション${y}: パレット範囲外のブロックがあります`);
      }
    }
  } else {
    names = ['minecraft:air'];
  }
  const blocks = canonicalize(names, indices);
  text.blocks = { palette: paletteToObject(blocks.palette) };
  if (blocks.palette.length > 1) {
    const layers = [];
    for (let ly = 0; ly < 16; ly++) layers.push(rle.encode(blocks.indices, ly * 256, ly * 256 + 256));
    text.blocks.layers = layers;
  }

  // バイオーム（4x4x4=64セル）
  const bi = get(sec, 'biomes');
  if (bi && bi.has('palette')) {
    const bnames = get(bi, 'palette').items;
    const data = get(bi, 'data');
    let cells = new Uint16Array(64);
    if (bnames.length > 1) {
      if (!data) throw new Error(`セクション${y}: biomesのdataがありません`);
      cells = unpack(data, ceilLog2(bnames.length), 64);
      for (let i = 0; i < 64; i++) {
        if (cells[i] >= bnames.length) throw new Error(`セクション${y}: バイオームのパレット範囲外です`);
      }
    }
    const b = canonicalize(bnames, cells);
    text.biomes = { palette: paletteToObject(b.palette) };
    if (b.palette.length > 1) text.biomes.cells = rle.encode(b.indices);
  }
  return text;
}

function sectionFromText(t) {
  if (!t || !Number.isInteger(t.y)) throw new Error('セクションにyがありません');
  const where = `セクション${t.y}`;
  const sec = new Map([['Y', nbt.tag('byte', t.y)]]);

  if (!t.blocks) throw new Error(`${where}: blocksがありません`);
  const names = paletteFromObject(t.blocks.palette, `${where}.blocks`);
  const bsMap = new Map([['palette', nbt.tag('list', { type: 'compound', items: names.map(stringToState) })]]);
  if (names.length > 1) {
    if (!Array.isArray(t.blocks.layers) || t.blocks.layers.length !== 16) {
      throw new Error(`${where}: blocks.layersは16行(Y=0..15)の配列にしてください`);
    }
    const indices = new Uint16Array(4096);
    t.blocks.layers.forEach((line, ly) => {
      indices.set(rle.decode(line, 256, names.length, `${where}.blocks.layers[${ly}]`), ly * 256);
    });
    bsMap.set('data', nbt.tag('longArray', pack(indices, Math.max(4, ceilLog2(names.length)))));
  }
  sec.set('block_states', nbt.compound(bsMap));

  if (t.biomes) {
    const bnames = paletteFromObject(t.biomes.palette, `${where}.biomes`);
    const bMap = new Map([['palette', nbt.tag('list', { type: 'string', items: bnames })]]);
    if (bnames.length > 1) {
      const cells = rle.decode(t.biomes.cells, 64, bnames.length, `${where}.biomes.cells`);
      bMap.set('data', nbt.tag('longArray', pack(cells, ceilLog2(bnames.length))));
    }
    sec.set('biomes', nbt.compound(bMap));
  }
  return sec;
}

// ---------------------------------------------------------------- チャンク全体

const num = (v) => (typeof v === 'bigint' ? Number(v) : v);

/**
 * チャンクのルートcompound（Map）→ テキスト用オブジェクト。
 * entities はエンティティ領域のcompound（Map）の配列、または null。
 */
function chunkToText(root, entities) {
  if (root.has('Level')) {
    throw new Error('1.18より前のチャンク形式です。一度1.18以降のサーバーで読み込んで保存し直してください');
  }
  const dataVersion = get(root, 'DataVersion');
  if (typeof dataVersion !== 'number' || dataVersion < MIN_DATA_VERSION) {
    throw new Error(`未対応のDataVersionです: ${dataVersion}`);
  }
  const text = {
    chunk: [get(root, 'xPos'), get(root, 'zPos')],
    dataVersion,
    status: get(root, 'Status'),
    inhabitedTime: num(get(root, 'InhabitedTime') ?? 0n),
    yPos: get(root, 'yPos'),
  };

  const secList = get(root, 'sections');
  text.sections = (secList ? secList.items : []).map(sectionToText).sort((a, b) => a.y - b.y);

  const bes = get(root, 'block_entities');
  const blockEntities = [];
  for (const be of (bes ? bes.items : [])) {
    const pos = [get(be, 'x'), get(be, 'y'), get(be, 'z')];
    const rest = new Map(be);
    rest.delete('x'); rest.delete('y'); rest.delete('z');
    blockEntities.push({ pos, nbt: snbt.stringify(nbt.compound(rest)) });
  }
  blockEntities.sort((a, b) => a.pos[1] - b.pos[1] || a.pos[2] - b.pos[2] || a.pos[0] - b.pos[0]);
  if (blockEntities.length) text.blockEntities = blockEntities;

  if (entities && entities.length) text.entities = entities.map((e) => snbt.stringify(nbt.compound(e)));

  const extra = {};
  for (const k of Array.from(root.keys()).sort()) {
    if (!HANDLED.has(k)) extra[k] = snbt.stringify(root.get(k));
  }
  if (Object.keys(extra).length) text.extra = extra;
  return text;
}

/** エンティティだけが残っているチャンク用 */
function entitiesOnlyToText(cx, cz, dataVersion, entities) {
  return {
    chunk: [cx, cz],
    dataVersion,
    entitiesOnly: true,
    entities: entities.map((e) => snbt.stringify(nbt.compound(e))),
  };
}

/** テキスト用オブジェクト → { terrain: ルートcompound(Map) | null, entities: { dataVersion, items } | null } */
function chunkFromText(text) {
  if (!text || !Array.isArray(text.chunk) || text.chunk.length !== 2 || !text.chunk.every(Number.isInteger)) {
    throw new Error('chunkは [x, z] の整数配列にしてください');
  }
  if (!Number.isInteger(text.dataVersion)) throw new Error('dataVersionがありません');
  const [cx, cz] = text.chunk;

  let terrain = null;
  if (!text.entitiesOnly) {
    if (typeof text.status !== 'string') throw new Error('statusは文字列にしてください');
    if (!Number.isInteger(text.yPos)) throw new Error('yPosは整数にしてください');
    if (!Array.isArray(text.sections)) throw new Error('sectionsは配列にしてください');
    const root = new Map();
    root.set('DataVersion', nbt.tag('int', text.dataVersion));
    root.set('xPos', nbt.tag('int', cx));
    root.set('yPos', nbt.tag('int', text.yPos));
    root.set('zPos', nbt.tag('int', cz));
    root.set('Status', nbt.tag('string', text.status));
    root.set('LastUpdate', nbt.tag('long', 0n));
    root.set('InhabitedTime', nbt.tag('long', BigInt(text.inhabitedTime ?? 0)));
    root.set('isLightOn', nbt.tag('byte', 0)); // 光量はサーバーが再計算する
    const seen = new Set();
    const secs = text.sections.map(sectionFromText).sort((a, b) => a.get('Y').value - b.get('Y').value);
    for (const s of secs) {
      const y = s.get('Y').value;
      if (seen.has(y)) throw new Error(`セクションy=${y}が重複しています`);
      seen.add(y);
    }
    root.set('sections', nbt.tag('list', { type: 'compound', items: secs }));

    const bes = (text.blockEntities || []).map((b, i) => {
      if (!b || !Array.isArray(b.pos) || b.pos.length !== 3 || !b.pos.every(Number.isInteger)) {
        throw new Error(`blockEntities[${i}].posは [x, y, z] にしてください`);
      }
      if (typeof b.nbt !== 'string') throw new Error(`blockEntities[${i}].nbtは文字列(SNBT)にしてください`);
      const t = snbt.parse(b.nbt);
      if (t.type !== 'compound') throw new Error(`blockEntities[${i}].nbtはcompoundにしてください`);
      const m = new Map(t.value);
      m.set('x', nbt.tag('int', b.pos[0]));
      m.set('y', nbt.tag('int', b.pos[1]));
      m.set('z', nbt.tag('int', b.pos[2]));
      return m;
    });
    root.set('block_entities', nbt.tag('list', { type: bes.length ? 'compound' : 'end', items: bes }));

    for (const [k, v] of Object.entries(text.extra || {})) {
      if (HANDLED.has(k)) throw new Error(`extra.${k} は予約済みのキーです`);
      if (typeof v !== 'string') throw new Error(`extra.${k}は文字列(SNBT)にしてください`);
      root.set(k, snbt.parse(v));
    }
    terrain = root;
  }

  let entities = null;
  if (Array.isArray(text.entities) && text.entities.length) {
    const items = text.entities.map((s, i) => {
      if (typeof s !== 'string') throw new Error(`entities[${i}]は文字列(SNBT)にしてください`);
      const t = snbt.parse(s);
      if (t.type !== 'compound') throw new Error(`entities[${i}]はcompoundにしてください`);
      return t.value;
    });
    entities = { dataVersion: text.dataVersion, cx, cz, items };
  }
  return { terrain, entities };
}

/** エンティティ領域のチャンクNBT（ルートMap）を作る */
function entitiesToNbt(e) {
  return new Map([
    ['DataVersion', nbt.tag('int', e.dataVersion)],
    ['Position', nbt.tag('intArray', Int32Array.from([e.cx, e.cz]))],
    ['Entities', nbt.tag('list', { type: 'compound', items: e.items })],
  ]);
}

module.exports = { chunkToText, chunkFromText, entitiesOnlyToText, entitiesToNbt, MIN_DATA_VERSION, canonicalize, paletteToObject, paletteFromObject };
