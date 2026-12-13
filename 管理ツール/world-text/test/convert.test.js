'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseJava, formatJava, parseBedrock, formatBedrock } = require('../src/convert/state');
const { createConverter } = require('../src/convert/blocks');
const { convertText } = require('../src/convert');
const { validateText } = require('../src/world');
const { chunkFromText: javaChunkFromText } = require('../src/chunk');
const { chunkFromText: bedrockChunkFromText } = require('../src/bedrock-chunk');
const rle = require('../src/rle');
const javaCatalog = require('../mappings/java-blocks.json').blocks;
const bedrockCatalog = require('../mappings/bedrock-blocks.json');
const names = require('../mappings/block-names.json');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'world-text-convert-'));
const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };
const conv = createConverter();

test('state: Java・統合版のブロックステート文字列を読み書きできる', () => {
  assert.deepStrictEqual(parseJava('minecraft:oak_stairs[facing=north,half=bottom]'), { name: 'minecraft:oak_stairs', props: { facing: 'north', half: 'bottom' } });
  assert.strictEqual(formatJava('minecraft:stone', {}), 'minecraft:stone');
  const s = 'minecraft:oak_stairs[minecraft:corner="none",upside_down_bit=false,weirdo_direction=3]@18168865';
  const p = parseBedrock(s);
  assert.deepStrictEqual(p.props, { 'minecraft:corner': 'none', upside_down_bit: false, weirdo_direction: 3 });
  assert.strictEqual(formatBedrock(p.name, p.props, p.version), s);
  assert.strictEqual(parseBedrock('{name:"x"}'), null);
});

test('名前の対応表: 双方のカタログにあり、衝突しない', () => {
  const entries = Object.entries(names).filter(([k]) => !k.startsWith('_'));
  for (const [j, b] of entries) {
    assert.ok(javaCatalog[j], `Javaのカタログに無い: ${j}`);
    assert.ok(bedrockCatalog.blocks[b], `統合版のカタログに無い: ${b}`);
  }
  const targets = new Set(entries.map(([, b]) => b));
  assert.strictEqual(targets.size, entries.length, '変換先の名前が重複しています');
  // 同名で対応づけるJavaのブロックの名前が、改名の変換先とぶつかっていない（ぶつかると逆変換が曖昧になる）
  const special = new Set(['minecraft:snow', 'minecraft:light']); // blocks.js で名前ごと特別に扱うもの
  for (const n of Object.keys(javaCatalog)) {
    if (names[n] || special.has(n)) continue;
    assert.ok(!targets.has(n), `${n} は、ほかのブロックの変換先と同名です`);
  }
});

test('ブロック: 階段・半ブロック・丸太・水没の基本', () => {
  const stairs = conv.toBedrock('minecraft:oak_stairs[facing=north,half=top,shape=inner_left,waterlogged=true]');
  assert.ok(stairs.ok);
  assert.strictEqual(stairs.water, true);
  assert.deepStrictEqual(parseBedrock(stairs.state).props, { 'minecraft:corner': 'none', upside_down_bit: true, weirdo_direction: 3 });

  const dbl = conv.toBedrock('minecraft:oak_slab[type=double,waterlogged=false]');
  assert.strictEqual(parseBedrock(dbl.state).name, 'minecraft:oak_double_slab');
  const top = conv.toBedrock('minecraft:oak_slab[type=top,waterlogged=false]');
  assert.deepStrictEqual(parseBedrock(top.state).props, { 'minecraft:vertical_half': 'top' });

  const log = conv.toBedrock('minecraft:oak_log[axis=x]');
  assert.deepStrictEqual(parseBedrock(log.state).props, { pillar_axis: 'x' });

  const stone = conv.toBedrock('minecraft:stone_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]');
  assert.strictEqual(parseBedrock(stone.state).name, 'minecraft:normal_stone_stairs');
  const cobble = conv.toBedrock('minecraft:cobblestone_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]');
  assert.strictEqual(parseBedrock(cobble.state).name, 'minecraft:stone_stairs');
});

test('ブロック: 雪・光・点灯したかまど・水・壁・柵', () => {
  assert.deepStrictEqual(parseBedrock(conv.toBedrock('minecraft:snow[layers=3]').state).props, { covered_bit: false, height: 2 });
  assert.strictEqual(parseBedrock(conv.toBedrock('minecraft:light[level=7,waterlogged=false]').state).name, 'minecraft:light_block_7');
  assert.strictEqual(parseBedrock(conv.toBedrock('minecraft:water[level=0]').state).props.liquid_depth, 0);
  const wall = conv.toBedrock('minecraft:cobblestone_wall[east=low,north=none,south=tall,up=true,waterlogged=false,west=none]');
  const wp = parseBedrock(wall.state).props;
  assert.strictEqual(wp.wall_connection_type_east, 'short');
  assert.strictEqual(wp.wall_connection_type_south, 'tall');
  assert.strictEqual(wp.wall_post_bit, true);
  const fence = conv.toBedrock('minecraft:oak_fence[east=true,north=false,south=true,waterlogged=false,west=false]');
  assert.strictEqual(parseBedrock(fence.state).props['minecraft:connection_east'], true);
});

test('ブロック: 規則が無いものは推測せず変換不能になる', () => {
  for (const s of [
    'minecraft:note_block[instrument=basedrum,note=1,powered=false]',
    'minecraft:note_block[instrument=harp,note=0,powered=false]',
    'minecraft:oak_wall_hanging_sign[facing=south,waterlogged=false]',
  ]) {
    const r = conv.toBedrock(s);
    assert.strictEqual(r.ok, false, s);
    assert.ok(r.reason.length > 0);
  }
  // 4方向の向き（cardinal_direction）は、実機で確認できるまで既定では変換しない
  assert.strictEqual(conv.toBedrock('minecraft:furnace[facing=north,lit=false]').ok, false);
  const opt = createConverter({ assumeCardinal: true });
  const f = opt.toBedrock('minecraft:furnace[facing=north,lit=false]');
  assert.ok(f.ok);
  assert.strictEqual(parseBedrock(f.state).props['minecraft:cardinal_direction'], 'north');
});

test('ブロック: ドア・金床・棚は、実機（統合版 1.26.62）のデータで確認した向きで変換する', () => {
  const props = (s) => parseBedrock(conv.toBedrock(s).state).props;
  const CD = 'minecraft:cardinal_direction';
  // 実機で、原点から外向きに歩きながら置いたもの: 進む方向（= Java の facing）→ 保存された値
  const arms = { west: 'north', north: 'east', east: 'south', south: 'west' };
  for (const [facing, saved] of Object.entries(arms)) {
    const lower = props(`minecraft:oak_door[facing=${facing},half=lower,hinge=right,open=false,powered=false]`);
    const upper = props(`minecraft:oak_door[facing=${facing},half=upper,hinge=right,open=true,powered=false]`);
    assert.strictEqual(lower[CD], saved, `ドア ${facing}`);
    assert.strictEqual(upper[CD], saved);
    assert.strictEqual(lower.door_hinge_bit, false, '下半分のちょうつがいは常に false');
    assert.strictEqual(upper.door_hinge_bit, true, '右ちょうつがいは、上半分が true');
    assert.strictEqual(props(`minecraft:oak_door[facing=${facing},half=upper,hinge=left,open=false,powered=true]`).door_hinge_bit, false);
    assert.strictEqual(upper.open_bit, true);
    assert.strictEqual(upper.upper_block_bit, true);
    assert.strictEqual(lower.upper_block_bit, false);
  }
  assert.strictEqual(parseBedrock(conv.toBedrock('minecraft:oak_door[facing=north,half=lower,hinge=left,open=false,powered=false]').state).name, 'minecraft:wooden_door');
  assert.strictEqual(parseBedrock(conv.toBedrock('minecraft:iron_door[facing=north,half=lower,hinge=left,open=false,powered=false]').state).name, 'minecraft:iron_door');
  // 統合版 → Java（実機の値から）
  const j = (b, w = false) => conv.toJava(b, w).state;
  assert.strictEqual(j('minecraft:wooden_door[door_hinge_bit=true,minecraft:cardinal_direction="north",open_bit=true,upper_block_bit=true]@18168865'), 'minecraft:oak_door[facing=west,half=upper,hinge=right,open=true]');
  // 金床: 歩いた方向の時計回りが Java の facing で、統合版は、その逆
  const anvils = { west: 'south', north: 'west', east: 'north', south: 'east' }; // 進む方向 → 保存された値
  const cw = { north: 'east', east: 'south', south: 'west', west: 'north' };
  for (const [walk, saved] of Object.entries(anvils)) {
    assert.strictEqual(props(`minecraft:anvil[facing=${cw[walk]}]`)[CD], saved, `金床 ${walk}`);
    assert.strictEqual(j(`minecraft:anvil[minecraft:cardinal_direction="${saved}"]@1`), `minecraft:anvil[facing=${cw[walk]}]`);
  }
  assert.ok(conv.toBedrock('minecraft:chipped_anvil[facing=north]').ok);
  // 棚: 歩いた方向の逆が Java の facing（正面がプレイヤーを向く）で、統合版も同じ値
  const shelves = { west: 'east', north: 'south', east: 'west', south: 'north' };
  for (const [walk, saved] of Object.entries(shelves)) {
    const r = conv.toBedrock(`minecraft:oak_shelf[facing=${saved},powered=false,side_chain=unconnected,waterlogged=false]`);
    assert.strictEqual(parseBedrock(r.state).props[CD], saved, `棚 ${walk}`);
    assert.strictEqual(parseBedrock(r.state).props.powered_shelf_type, 0);
  }
  // つながる棚・通電した棚は、意味が未確認なので変換しない
  assert.strictEqual(conv.toBedrock('minecraft:oak_shelf[facing=east,powered=false,side_chain=left,waterlogged=false]').ok, false);
  assert.strictEqual(conv.toBedrock('minecraft:oak_shelf[facing=east,powered=true,side_chain=unconnected,waterlogged=false]').ok, false);
  assert.strictEqual(conv.toJava('minecraft:oak_shelf[minecraft:cardinal_direction="east",powered_bit=false,powered_shelf_type=1]@1', false).ok, false);
});

test('ブロック: トラップドア・フェンスゲートは、実機（統合版 1.26.62）のデータで確認した向きで変換する', () => {
  const props = (s) => parseBedrock(conv.toBedrock(s).state).props;
  const CD = 'minecraft:cardinal_direction';
  // 実機: 原点から外向きに歩きながら、地面に置いた。トラップドアは「プレイヤーの向きの逆」が Java の facing（地面に置いたとき）
  const walk = { west: { facing: 'east', direction: 0 }, east: { facing: 'west', direction: 1 }, north: { facing: 'south', direction: 2 }, south: { facing: 'north', direction: 3 } };
  for (const [w, { facing, direction }] of Object.entries(walk)) {
    const bottom = props(`minecraft:oak_trapdoor[facing=${facing},half=bottom,open=false,powered=false,waterlogged=false]`);
    assert.strictEqual(bottom.direction, direction, `トラップドア ${w}`);
    assert.strictEqual(bottom.upside_down_bit, false);
    assert.strictEqual(bottom.open_bit, false);
    const top = props(`minecraft:oak_trapdoor[facing=${facing},half=top,open=true,powered=true,waterlogged=false]`);
    assert.strictEqual(top.upside_down_bit, true);
    assert.strictEqual(top.open_bit, true);
    // 統合版 → Java
    const back = conv.toJava(conv.toBedrock(`minecraft:oak_trapdoor[facing=${facing},half=top,open=true,powered=false,waterlogged=false]`).state, false).state;
    assert.strictEqual(back, `minecraft:oak_trapdoor[facing=${facing},half=top,open=true,waterlogged=false]`);
  }
  assert.ok(conv.toBedrock('minecraft:iron_trapdoor[facing=north,half=bottom,open=false,powered=false,waterlogged=false]').ok);
  assert.ok(conv.toBedrock('minecraft:waxed_copper_trapdoor[facing=north,half=bottom,open=false,powered=false,waterlogged=false]').ok);
  // フェンスゲート: 閉じたゲートで確認。歩いた方向（= Java の facing）の逆が、統合版の値
  const gates = { west: 'east', north: 'south', east: 'west', south: 'north' };
  for (const [w, saved] of Object.entries(gates)) {
    const r = props(`minecraft:oak_fence_gate[facing=${w},in_wall=false,open=false,powered=false]`);
    assert.strictEqual(r[CD], saved, `ゲート ${w}`);
    assert.strictEqual(r.in_wall_bit, false);
    assert.strictEqual(r.open_bit, false);
    assert.strictEqual(conv.toJava(conv.toBedrock(`minecraft:oak_fence_gate[facing=${w},in_wall=true,open=true,powered=false]`).state, false).state,
      `minecraft:oak_fence_gate[facing=${w},in_wall=true,open=true]`);
  }
});

test('チャンク: 統合版のドアの下半分に、真上の上半分のちょうつがいを写す', () => {
  const { fixDoorHinges } = require('../src/convert/chunks');
  const door = (hinge, upper) => `minecraft:wooden_door[door_hinge_bit=${hinge},minecraft:cardinal_direction="north",open_bit=false,upper_block_bit=${upper}]@1`;
  const a = { names: ['minecraft:air', door(false, false), door(true, true), door(false, true)], indices: new Uint16Array(4096) };
  a.indices[0] = 1; a.indices[256] = 2; // 同じセクション内: 右ちょうつがい
  a.indices[5] = 1; a.indices[261] = 3; // 左ちょうつがい: そのまま
  a.indices[3840] = 1;                  // セクションの一番上の段: 真上は、次のセクションの一番下の段
  const b = { names: ['minecraft:air', door(true, true)], indices: new Uint16Array(4096) };
  b.indices[0] = 1;
  fixDoorHinges(new Map([[0, a], [1, b]]));
  const hinge = (s, i) => /door_hinge_bit=true/.test(s.names[s.indices[i]]);
  assert.strictEqual(hinge(a, 0), true);
  assert.strictEqual(hinge(a, 3840), true, 'セクションをまたぐ');
  assert.strictEqual(hinge(a, 5), false, '左ちょうつがいは変えない');
  assert.strictEqual(hinge(a, 256), true, '上半分はそのまま');
  const lowerJava = conv.toJava(a.names[a.indices[0]], false).state;
  assert.strictEqual(lowerJava, 'minecraft:oak_door[facing=west,half=lower,hinge=right,open=false]');
});

/** 往復で変わってよいもの（統合版に無く、ゲームが計算し直す）を、そろえる */
function normalize(state) {
  const p = parseJava(state);
  if (p.name.endsWith('_stairs')) delete p.props.shape;
  if (p.name.endsWith('_leaves')) delete p.props.distance;
  if (p.name.endsWith('_trapdoor') || p.name.endsWith('_fence_gate')) delete p.props.powered; // 統合版に powered は無い
  if (p.name.endsWith('_door')) { // 統合版のドアに powered は無い。ちょうつがいは上半分だけが持つ（下半分は、チャンクの変換で上半分から写す）
    delete p.props.powered;
    if (p.props.half === 'lower') delete p.props.hinge;
  }
  delete p.props.snowy; // 統合版に無く、ゲームが計算し直す（グラスブロックなど）
  return formatJava(p.name, p.props);
}

test('ブロック: Java版のカタログの全プロパティ値で、往復しても同じになる', () => {
  let checked = 0;
  for (const [name, props] of Object.entries(javaCatalog)) {
    const keys = Object.keys(props);
    // 基準の状態（各プロパティの先頭の値）と、プロパティを1つずつ変えた状態
    const base = Object.fromEntries(keys.map((k) => [k, props[k][0]]));
    const variants = [base];
    for (const k of keys) for (const v of props[k].slice(1)) variants.push({ ...base, [k]: v });
    for (const v of variants) {
      const s = formatJava(name, v);
      const r = conv.toBedrock(s);
      if (!r.ok) continue; // 規則が無いものは別のテストで確認している
      const back = conv.toJava(r.state, r.water);
      assert.ok(back.ok, `${s} → ${r.state} が戻せません: ${back.reason}`);
      assert.strictEqual(normalize(back.state), normalize(s), `${s} → ${r.state} → ${back.state}`);
      checked++;
    }
  }
  assert.ok(checked > 1000, `往復を確認できた状態が少なすぎます: ${checked}`);
});

// ---------------------------------------------------------------- チャンク・フォルダ全体

const layersOf = (indices) => Array.from({ length: 16 }, (_, y) => rle.encode(indices, y * 256, y * 256 + 256));
const idx = (f) => { const a = new Uint16Array(4096); for (let i = 0; i < 4096; i++) a[i] = f(i); return a; };

/** Java版のテキストフォルダを作る */
function makeJavaText(dir) {
  const flat = idx((i) => (i < 256 ? 1 : 0)); // y=0 の層だけ石
  const mixed = idx((i) => (i === 0 ? 2 : i === 1 ? 3 : i === 2 ? 4 : i < 256 ? 1 : 0));
  const sections = [];
  for (let y = -4; y < 20; y++) {
    const blocks = y === -4
      ? { palette: { 0: 'minecraft:air', 1: 'minecraft:bedrock' }, layers: layersOf(flat) }
      : y === 0
        ? {
          palette: {
            0: 'minecraft:air', 1: 'minecraft:stone',
            2: 'minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=true]',
            3: 'minecraft:oak_log[axis=z]',
            4: 'minecraft:oak_slab[type=double,waterlogged=false]',
          },
          layers: layersOf(mixed),
        }
        : { palette: { 0: 'minecraft:air' } };
    sections.push({ y, blocks, biomes: { palette: { 0: 'minecraft:plains' } } });
  }
  const chunk = { chunk: [0, 0], dataVersion: 4903, status: 'minecraft:full', inhabitedTime: 0, yPos: -4, sections,
    blockEntities: [{ pos: [1, 2, 3], nbt: '{Items:[{id:"minecraft:apple"}],id:"minecraft:chest"}' }] };
  const dimDir = path.join(dir, 'dimensions', 'minecraft', 'overworld', 'chunks', 'r.0.0');
  fs.mkdirSync(dimDir, { recursive: true });
  fs.writeFileSync(path.join(dimDir, 'c.0.0.json'), JSON.stringify(chunk));
  fs.writeFileSync(path.join(dir, 'world.json'), JSON.stringify({ format: 1, dataVersion: 4903, layout: 'dimensions', dimensions: ['minecraft:overworld'] }));
  fs.writeFileSync(path.join(dir, 'level.snbt'), '{}');
  return chunk;
}

/** 統合版のテキストフォルダ（ベース用。チャンクは無し） */
function makeBedrockBase(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'world.json'), JSON.stringify({ format: 1, edition: 'bedrock', dataVersion: null, layout: 'bedrock', levelDat: { storageVersion: 10, rootName: '' }, dimensions: ['minecraft:overworld'] }));
  fs.writeFileSync(path.join(dir, 'level.snbt'), '{}');
}

test('フォルダ変換: Java → 統合版 → Java で、ブロックとバイオームが戻る', () => {
  const root = tmp();
  const jdir = path.join(root, 'java');
  const bbase = path.join(root, 'bbase');
  const bout = path.join(root, 'bout');
  const jback = path.join(root, 'jback');
  const orig = makeJavaText(jdir);
  makeBedrockBase(bbase);

  const report = quiet(() => convertText(jdir, bout, { to: 'bedrock', base: bbase }));
  assert.strictEqual(report.chunks, 1);
  assert.strictEqual(report.dropped.get('ブロックエンティティ minecraft:chest'), 1);

  const bchunk = JSON.parse(fs.readFileSync(path.join(bout, 'dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json'), 'utf8'));
  const sec0 = bchunk.sections.find((s) => s.y === 0);
  assert.strictEqual(sec0.storages.length, 2, '水没した階段があるので、2枚目の層（水）ができる');
  assert.ok(bchunk.sections.every((s) => s.y === -4 || s.y === 0), '空のセクションは書かない');
  assert.strictEqual(bchunk.biomes.storages.length, 24);
  assert.strictEqual(bchunk.biomes.heightmap, '65*256', '高さマップ: 最上段は y=0 の石なので、すべての柱で 0+64+1');
  // 統合版として書き出せる形になっている
  assert.doesNotThrow(() => bedrockChunkFromText(bchunk, 0));
  // 統合版 world.json は base のもの
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(bout, 'world.json'), 'utf8')).edition, 'bedrock');

  quiet(() => convertText(bout, jback, { to: 'java', base: jdir }));
  assert.deepStrictEqual(validateText(jback), { problems: [], chunks: 1 });
  const back = JSON.parse(fs.readFileSync(path.join(jback, 'dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json'), 'utf8'));
  assert.doesNotThrow(() => javaChunkFromText(back));
  const flat = (c, y) => {
    const s = c.sections.find((x) => x.y === y).blocks;
    const pal = s.palette;
    if (!s.layers) return Array(4096).fill(normalize(pal['0']));
    const out = [];
    for (const row of s.layers) out.push(...Array.from(rle.decode(row, 256, Object.keys(pal).length, 'x'), (i) => normalize(pal[i])));
    return out;
  };
  for (const y of [-4, 0, 5]) assert.deepStrictEqual(flat(back, y), flat(orig, y), `セクション y=${y}`);
  assert.deepStrictEqual(back.sections.find((s) => s.y === 0).biomes, orig.sections.find((s) => s.y === 0).biomes);
  fs.rmSync(root, { recursive: true, force: true });
});

test('フォルダ変換: 変換できないブロックは、既定では何も書かずにエラー', () => {
  const root = tmp();
  const jdir = path.join(root, 'java');
  const bbase = path.join(root, 'bbase');
  const bout = path.join(root, 'bout');
  const orig = makeJavaText(jdir);
  orig.sections.find((s) => s.y === 0).blocks.palette[1] = 'minecraft:note_block[instrument=harp,note=0,powered=false]';
  fs.writeFileSync(path.join(jdir, 'dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json'), JSON.stringify(orig));
  makeBedrockBase(bbase);

  assert.throws(() => quiet(() => convertText(jdir, bout, { to: 'bedrock', base: bbase })), /変換できないブロック/);
  assert.ok(!fs.existsSync(bout), '失敗したら出力先を作らない');
  const r = quiet(() => convertText(jdir, bout, { to: 'bedrock', base: bbase, onUnmapped: 'air' }));
  assert.strictEqual(r.unmapped.size, 1);
  assert.ok(fs.existsSync(path.join(bout, 'world.json')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('フォルダ変換: 版の取り違えは拒否する', () => {
  const root = tmp();
  const jdir = path.join(root, 'java');
  const bbase = path.join(root, 'bbase');
  makeJavaText(jdir);
  makeBedrockBase(bbase);
  assert.throws(() => convertText(jdir, path.join(root, 'o1'), { to: 'java', base: bbase }), /すでに java 版/);
  assert.throws(() => convertText(jdir, path.join(root, 'o2'), { to: 'bedrock', base: jdir }), /bedrock 版のテキストフォルダ/);
  assert.throws(() => convertText(jdir, path.join(root, 'o3'), { to: 'bedrock' }), /--base/);
  fs.rmSync(root, { recursive: true, force: true });
});
