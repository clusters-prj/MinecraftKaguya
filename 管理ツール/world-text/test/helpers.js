'use strict';
// テスト用に1.21形式のワールドを合成する。pack/unpackとは別に、BigIntで書いた参照実装でパックする。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const nbt = require('../src/nbt');
const anvil = require('../src/anvil');

const T = nbt.tag;
const C = (obj) => nbt.compound(new Map(Object.entries(obj)));

/** 参照実装: 値を1個ずつBigIntでlongに詰める（longをまたがない方式） */
function referencePack(values, bits) {
  const perLong = Math.floor(64 / bits);
  const longs = new BigInt64Array(Math.ceil(values.length / perLong));
  const acc = new Array(longs.length).fill(0n);
  values.forEach((v, i) => {
    acc[Math.floor(i / perLong)] |= BigInt(v) << BigInt((i % perLong) * bits);
  });
  acc.forEach((x, i) => { longs[i] = BigInt.asIntN(64, x); });
  return longs;
}

// 決定的な疑似乱数
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
}

const blockState = (name, props) => {
  const m = new Map([['Name', T('string', name)]]);
  if (props) m.set('Properties', nbt.compound(new Map(Object.entries(props).map(([k, v]) => [k, T('string', v)]))));
  return m;
};

/** paletteSize種類のブロックが散らばったセクションを作る。blocksOut に元のブロック名列(4096個)を返す */
function makeSection(y, palette, random, blocksOut) {
  const indices = [];
  for (let i = 0; i < 4096; i++) indices.push(Math.floor(random() ** 2 * palette.length));
  if (blocksOut) blocksOut.push(...indices.map((i) => palette[i].str));
  const bsMap = new Map([['palette', T('list', { type: 'compound', items: palette.map((p) => p.nbt) })]]);
  if (palette.length > 1) {
    bsMap.set('data', T('longArray', referencePack(indices, Math.max(4, Math.ceil(Math.log2(palette.length))))));
  }
  return bsMap;
}

function genPalette(n) {
  const out = [{ str: 'minecraft:air', nbt: blockState('minecraft:air') }];
  for (let i = 1; i < n; i++) {
    if (i % 3 === 0) {
      out.push({ str: `minecraft:oak_stairs[facing=${['north', 'south', 'east', 'west'][i % 4]},half=bottom]`,
        nbt: blockState('minecraft:oak_stairs', { half: 'bottom', facing: ['north', 'south', 'east', 'west'][i % 4] }) });
    } else {
      out.push({ str: `test:block_${i}`, nbt: blockState(`test:block_${i}`) });
    }
  }
  // 重複しうる名前を避けるため、stairsは facing が4種のみ → n が大きいと重複するのでユニーク化
  const seen = new Set();
  return out.filter((p) => !seen.has(p.str) && seen.add(p.str));
}

function makeChunk(cx, cz, seed, expected) {
  const random = rng(seed);
  const sections = [];
  const defs = [
    { y: -4, palette: genPalette(1) },        // 一様（空気）
    { y: -3, palette: genPalette(3) },        // 4bit
    { y: -2, palette: genPalette(20) },       // 5bit
    { y: -1, palette: genPalette(40) },       // 6bit
    { y: 0, palette: genPalette(300) },       // 9bit
  ];
  for (const d of defs) {
    const blocks = [];
    const bs = makeSection(d.y, d.palette, random, blocks);
    expected.set(`${cx},${cz},${d.y}`, blocks);
    const biomeNames = ['minecraft:plains', 'minecraft:desert', 'minecraft:forest', 'minecraft:river', 'minecraft:ocean'];
    const nb = d.y === -4 ? 1 : 5;
    const cells = Array.from({ length: 64 }, () => Math.floor(random() * nb));
    const biomes = new Map([['palette', T('list', { type: 'string', items: biomeNames.slice(0, nb) })]]);
    if (nb > 1) biomes.set('data', T('longArray', referencePack(cells, Math.ceil(Math.log2(nb)))));
    sections.push(new Map([
      ['Y', T('byte', d.y)],
      ['block_states', nbt.compound(bs)],
      ['biomes', nbt.compound(biomes)],
      ['SkyLight', T('byteArray', new Int8Array(2048).fill(-1))], // 捨てられる
    ]));
  }
  const chest = new Map([
    ['id', T('string', 'minecraft:chest')],
    ['x', T('int', cx * 16 + 3)], ['y', T('int', 5)], ['z', T('int', cz * 16 + 4)],
    ['Items', T('list', { type: 'compound', items: [
      new Map([['Slot', T('byte', 0)], ['id', T('string', 'minecraft:diamond')], ['count', T('int', 3)],
        ['components', C({ 'minecraft:custom_name': T('string', '"きらきら\\"宝\\" \'x\'\n"') })]]),
    ] })],
  ]);
  return new Map([
    ['DataVersion', T('int', 4189)],
    ['xPos', T('int', cx)], ['yPos', T('int', -4)], ['zPos', T('int', cz)],
    ['Status', T('string', 'minecraft:full')],
    ['LastUpdate', T('long', 123456n)],
    ['InhabitedTime', T('long', 987n)],
    ['isLightOn', T('byte', 1)],
    ['Heightmaps', C({ MOTION_BLOCKING: T('longArray', new BigInt64Array(37)) })],
    ['sections', T('list', { type: 'compound', items: sections })],
    ['block_entities', T('list', { type: 'compound', items: [chest] })],
    ['structures', C({ starts: C({}), References: C({ 'minecraft:village': T('longArray', BigInt64Array.from([-5n, 7n])) }) })],
    ['block_ticks', T('list', { type: 'end', items: [] })],
  ]);
}

function makeEntities(cx, cz) {
  const e = new Map([
    ['id', T('string', 'minecraft:cow')],
    ['Pos', T('list', { type: 'double', items: [cx * 16 + 0.5, 70, cz * 16 + 1.25] })],
    ['UUID', T('intArray', Int32Array.from([1, -2, 3, -4]))],
    ['Health', T('float', 10.1)],
    ['Motion', T('list', { type: 'double', items: [0, -0.0784000015258789, 1e-7] })],
    ['Tags', T('list', { type: 'string', items: ['a', 'b"c'] })],
  ]);
  return new Map([
    ['DataVersion', T('int', 4189)],
    ['Position', T('intArray', Int32Array.from([cx, cz]))],
    ['Entities', T('list', { type: 'compound', items: [e] })],
  ]);
}

/** worldDir に旧配置(legacy)のワールドを作る。expected に ブロック名列 を入れて返す */
function buildWorld(worldDir) {
  const expected = new Map();
  fs.mkdirSync(path.join(worldDir, 'region'), { recursive: true });
  fs.mkdirSync(path.join(worldDir, 'entities'), { recursive: true });
  fs.mkdirSync(path.join(worldDir, 'DIM-1', 'region'), { recursive: true });
  fs.mkdirSync(path.join(worldDir, 'data'), { recursive: true });

  const level = C({ Data: C({
    DataVersion: T('int', 4189), LevelName: T('string', 'テスト'),
    LastPlayed: T('long', 1700000000000n), Player: C({ Inventory: T('list', { type: 'end', items: [] }) }),
  }) });
  fs.writeFileSync(path.join(worldDir, 'level.dat'), zlib.gzipSync(nbt.serialize(level)));
  fs.writeFileSync(path.join(worldDir, 'data', 'scoreboard.dat'),
    zlib.gzipSync(nbt.serialize(C({ data: C({ Objectives: T('list', { type: 'end', items: [] }) }), DataVersion: T('int', 4189) }))));

  // オーバーワールド: r.0.0 に (0,0) (1,0) (31,31)、r.-1.0 に (-1,0)
  const regions = new Map();
  const ents = new Map();
  let seed = 1;
  for (const [cx, cz] of [[0, 0], [1, 0], [31, 31], [-1, 0]]) {
    const rx = cx >> 5; const rz = cz >> 5;
    const k = `${rx}.${rz}`;
    if (!regions.has(k)) { regions.set(k, []); ents.set(k, []); }
    const chunk = makeChunk(cx, cz, seed++, expected);
    regions.get(k).push({ lx: cx - rx * 32, lz: cz - rz * 32, data: nbt.serialize(nbt.compound(chunk)) });
  }
  // エンティティは (0,0) と、地形のない (2,2) に
  ents.get('0.0').push({ lx: 0, lz: 0, data: nbt.serialize(nbt.compound(makeEntities(0, 0))) });
  ents.get('0.0').push({ lx: 2, lz: 2, data: nbt.serialize(nbt.compound(makeEntities(2, 2))) });
  for (const [k, list] of regions) anvil.writeRegion(path.join(worldDir, 'region', `r.${k}.mca`), list);
  for (const [k, list] of ents) if (list.length) anvil.writeRegion(path.join(worldDir, 'entities', `r.${k}.mca`), list);

  // ネザー: 1チャンク
  const nether = makeChunk(0, 0, 99, new Map());
  anvil.writeRegion(path.join(worldDir, 'DIM-1', 'region', 'r.0.0.mca'),
    [{ lx: 0, lz: 0, data: nbt.serialize(nbt.compound(nether)) }]);
  return expected;
}

/** ディレクトリ内の全ファイルを 相対パス→内容 のMapにする */
function snapshot(dir) {
  const out = new Map();
  const walk = (d, rel) => {
    for (const n of fs.readdirSync(d).sort()) {
      const f = path.join(d, n);
      if (fs.statSync(f).isDirectory()) walk(f, rel + n + '/');
      else out.set(rel + n, fs.readFileSync(f));
    }
  };
  walk(dir, '');
  return out;
}

module.exports = { buildWorld, snapshot, referencePack, rng, C, T };
