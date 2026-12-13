#!/usr/bin/env node
'use strict';
// 版の変換（convert）の確認用ワールドを作る。
//
// 規則を書いたブロックを、行ごとに並べた足場を作り、同じ配置の Java 版ワールドと、convert で作った統合版ワールドの両方を出す。
// 2つを並べて見比べると、向きや付き方のずれがすぐ分かる。座標ごとの「想定している見え方」の表（GUIDE.md）も出す。
//
// 使い方:
//   node verify/make-verify-world.js --java-text <Java版のテキストフォルダ（world/）> --bedrock-base <統合版の土台（bedrock-base/）> --out <出力フォルダ> [--only 旗,入れ物]
//   --only: 行の名前に、この文字列（カンマ区切りで、どれか）を含む行だけを作る。新しい規則を足したときに、その行だけを確認するのに使う
// 出力:
//   <out>/java-world/         … Java 版のワールド（フォルダ）
//   <out>/bedrock-world/      … 統合版のワールド（フォルダ）。zip にして拡張子を .mcworld にすると取り込める
//   <out>/GUIDE.md            … 座標と、想定している見え方
//
// 足場は y=106 の石。ブロックは y=107 から置く（スポーン地点を足場の上に書き換える）。範囲は x, z とも 0〜127。
const fs = require('fs');
const path = require('path');
const os = require('os');
const { formatJava } = require('../src/convert/state');
const { encodeStorage } = require('../src/convert/chunks');
const { convertText } = require('../src/convert');
const { importWorld } = require('../src/world');

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const javaTextDir = arg('--java-text');
const bedrockBase = arg('--bedrock-base');
const outDir = arg('--out');
const only = arg('--only') ? arg('--only').split(',').map((s) => s.trim()).filter(Boolean) : null;
if (!javaTextDir || !bedrockBase || !outDir) {
  console.error('使い方: node verify/make-verify-world.js --java-text <world/> --bedrock-base <bedrock-base/> --out <出力フォルダ>');
  process.exit(2);
}

const PLATFORM_Y = 106;
const Y = 107;
const SIZE = 128; // 8x8 チャンク
const DIRS = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] };
const F4 = ['north', 'east', 'south', 'west'];
const JP = { north: '北', east: '東', south: '南', west: '西', up: '上', down: '下' };
const S = (name, props = {}) => formatJava(`minecraft:${name}`, props);
const STONE = 'minecraft:stone';

// ---------------------------------------------------------------- 配置
const blocks = new Map(); // "x,y,z" → Java のブロックステート
const put = (x, y, z, state) => blocks.set(`${x},${y},${z}`, state);
const entities = new Map(); // "x,y,z" → Java のブロックエンティティ（SNBT）
const putBE = (x, y, z, nbt) => entities.set(`${x},${y},${z}`, nbt);
const rows = []; // { z, title, expect, cols: [{ x, label }] }

let rowIndex = 0;
/** 1行を作る。items: [{ label, build(x, z) }]。x は 3, 8, 13, … に並ぶ */
function addRow(title, expect, items) {
  if (only && !only.some((k) => title.includes(k))) return; // --only に合わない行は、作らない
  const z = 3 + 4 * rowIndex++;
  const cols = items.map((it, i) => {
    const x = 3 + 5 * i;
    it.build(x, z);
    return { x, label: it.label };
  });
  rows.push({ z, title, expect, cols });
}
const at = (x, z, f) => [x + DIRS[f][0], z + DIRS[f][1]];
const opposite = { north: 'south', south: 'north', east: 'west', west: 'east' };

// 立っているたいまつ
addRow('立っているたいまつ（普通・ソウル・銅）', '石の足場の上に、まっすぐ立つ。', ['torch', 'soul_torch', 'copper_torch'].map((n) => ({
  label: n, build: (x, z) => put(x, Y, z, S(n)),
})));
// 壁のたいまつ
addRow('壁のたいまつ（普通）', '支えの石の、その向き（facing）の側の面に付く。Java では、たいまつが、その向きへ少し傾く。', F4.map((f) => ({
  label: `facing=${f}（${JP[f]}側の面）`, build: (x, z) => { const [tx, tz] = at(x, z, f); put(x, Y, z, STONE); put(tx, Y, tz, S('wall_torch', { facing: f })); },
})));
addRow('壁のたいまつ（ソウル）', '上と同じ。', F4.map((f) => ({
  label: `facing=${f}`, build: (x, z) => { const [tx, tz] = at(x, z, f); put(x, Y, z, STONE); put(tx, Y, tz, S('soul_wall_torch', { facing: f })); },
})));
// ベッド
addRow('ベッド（青）＋ 色の確認', '足側から、頭（枕）側が、その向きに伸びる。色は、青・白・赤のとおり（統合版では、ブロックエンティティで色を持ち越す。色の番号は、白=0 だけ実機で確認、ほかは予想）。右の2つは、白と赤。', [
  ...F4.map((f) => ({ label: `blue_bed facing=${f}`, build: (x, z) => { const [hx, hz] = at(x, z, f); put(x, Y, z, S('blue_bed', { facing: f, occupied: 'false', part: 'foot' })); put(hx, Y, hz, S('blue_bed', { facing: f, occupied: 'false', part: 'head' })); } })),
  ...['white_bed', 'red_bed'].map((n) => ({ label: `${n} facing=north`, build: (x, z) => { put(x, Y, z, S(n, { facing: 'north', occupied: 'false', part: 'foot' })); put(x, Y, z - 1, S(n, { facing: 'north', occupied: 'false', part: 'head' })); } })),
]);
// 彫り込み本棚
const shelf = (f, slots) => S('chiseled_bookshelf', { facing: f, ...Object.fromEntries([0, 1, 2, 3, 4, 5].map((i) => [`slot_${i}_occupied`, slots.includes(i) ? 'true' : 'false'])) });
addRow('彫り込み本棚', '本の見える面が、その向き（facing）を向く。本の入っている棚の位置が、Java 版と同じ（左2つは slot_0 と slot_3）。', [
  ...F4.map((f) => ({ label: `facing=${f} 本: 0と3`, build: (x, z) => put(x, Y, z, shelf(f, [0, 3])) })),
  { label: 'facing=north 本: すべて', build: (x, z) => put(x, Y, z, shelf('north', [0, 1, 2, 3, 4, 5])) },
  { label: 'facing=north 本: 5だけ', build: (x, z) => put(x, Y, z, shelf('north', [5])) },
  { label: 'facing=north 本: 1と2', build: (x, z) => put(x, Y, z, shelf('north', [1, 2])) },
]);
// 砥石
addRow('砥石（床）', '足場の上に置いた砥石。向き（facing）で、円盤の面の向きが変わる。', F4.map((f) => ({
  label: `floor facing=${f}`, build: (x, z) => put(x, Y, z, S('grindstone', { face: 'floor', facing: f })),
})));
addRow('砥石（壁）＋ 壁際の確認', '支えの石の、その向きの側の面に付く。', F4.map((f) => ({
  label: `wall facing=${f}`, build: (x, z) => { const [tx, tz] = at(x, z, f); put(x, Y, z, STONE); put(tx, Y, tz, S('grindstone', { face: 'wall', facing: f })); },
})));
addRow('砥石（天井）', '支えの石の下にぶら下がる。向きで、円盤の面の向きが変わる。', F4.map((f) => ({
  label: `ceiling facing=${f}`, build: (x, z) => { put(x, Y + 1, z, STONE); put(x, Y, z, S('grindstone', { face: 'ceiling', facing: f })); },
})));
// ボタン
const buttons = (name) => [
  { label: 'floor', build: (x, z) => put(x, Y, z, S(name, { face: 'floor', facing: 'north', powered: 'false' })) },
  { label: 'ceiling', build: (x, z) => { put(x, Y + 1, z, STONE); put(x, Y, z, S(name, { face: 'ceiling', facing: 'north', powered: 'false' })); } },
  ...F4.map((f) => ({ label: `wall facing=${f}`, build: (x, z) => { const [tx, tz] = at(x, z, f); put(x, Y, z, STONE); put(tx, Y, tz, S(name, { face: 'wall', facing: f, powered: 'false' })); } })),
  { label: 'wall facing=east 押された', build: (x, z) => { put(x, Y, z, STONE); put(x + 1, Y, z, S(name, { face: 'wall', facing: 'east', powered: 'true' })); } },
];
addRow('ボタン（石）', '床は足場の上、天井は石の下、壁は支えの石の、その向きの面に付く。右端は押された状態（へこむ）。', buttons('stone_button'));
addRow('ボタン（磨かれた黒石）', '上と同じ。木以外の素材は、オークで確認した規則を流用している。', buttons('polished_blackstone_button'));
// レバー
const lever = (face, f, powered) => S('lever', { face, facing: f, powered: String(powered) });
addRow('レバー', '床・天井は、向きの「軸」だけを持つ（east と west は同じ見え方）。壁は、支えの石の、その向きの面に付く。右端は入れた状態。', [
  { label: 'floor facing=north', build: (x, z) => put(x, Y, z, lever('floor', 'north', false)) },
  { label: 'floor facing=east', build: (x, z) => put(x, Y, z, lever('floor', 'east', false)) },
  { label: 'ceiling facing=north', build: (x, z) => { put(x, Y + 1, z, STONE); put(x, Y, z, lever('ceiling', 'north', false)); } },
  { label: 'ceiling facing=east', build: (x, z) => { put(x, Y + 1, z, STONE); put(x, Y, z, lever('ceiling', 'east', false)); } },
  ...F4.map((f) => ({ label: `wall facing=${f}`, build: (x, z) => { const [tx, tz] = at(x, z, f); put(x, Y, z, STONE); put(tx, Y, tz, lever('wall', f, false)); } })),
  { label: 'floor facing=east 入れた', build: (x, z) => put(x, Y, z, lever('floor', 'east', true)) },
]);
// ツタ
const vine = (sides) => S('vine', { east: String(sides.includes('east')), north: String(sides.includes('north')), south: String(sides.includes('south')), up: 'false', west: String(sides.includes('west')) });
addRow('ツタ', '支えの石の、その向きの面に貼り付く（south=true なら、南にある石に付く）。ビットの割り当て（south=1, west=2, north=4, east=8）は予想。', [
  ['south'], ['west'], ['north'], ['east'], ['south', 'west'], ['north', 'east', 'south'],
].map((sides) => ({
  label: sides.join('+'), build: (x, z) => { put(x, Y, z, vine(sides)); for (const f of sides) { const [tx, tz] = at(x, z, f); put(tx, Y, tz, STONE); } },
})));
// グロウライケン
addRow('グロウライケン', '真ん中の石（y=108）の6つの面に、1枚ずつ貼る。面の割り当て（ビット）は予想。右は、石の上面と北面に、1ブロックで2面。', [
  { label: '6面（上・下・東西南北）', build: (x, z) => {
    put(x, Y + 1, z, STONE);
    put(x, Y + 2, z, S('glow_lichen', { down: 'true', east: 'false', north: 'false', south: 'false', up: 'false', waterlogged: 'false', west: 'false' }));
    put(x, Y, z, S('glow_lichen', { down: 'false', east: 'false', north: 'false', south: 'false', up: 'true', waterlogged: 'false', west: 'false' }));
    for (const f of F4) { const [tx, tz] = at(x, z, f); put(tx, Y + 1, tz, S('glow_lichen', { down: 'false', east: String(f === 'west'), north: String(f === 'south'), south: String(f === 'north'), up: 'false', waterlogged: 'false', west: String(f === 'east') })); }
  } },
  { label: '1ブロックで 下+北', build: (x, z) => { put(x, Y - 0, z, S('glow_lichen', { down: 'true', east: 'false', north: 'true', south: 'false', up: 'false', waterlogged: 'false', west: 'false' })); put(x, Y, z - 1, STONE); } },
]);
// レッドストーンの粉
const wire = (power, c = {}) => S('redstone_wire', { east: c.east || 'none', north: c.north || 'none', power: String(power), south: c.south || 'none', west: c.west || 'none' });
addRow('レッドストーンの粉', '名前・つながり・強さが同じ。強さが高いほど赤が明るい。左から: 強さ0の粉 / 一直線（強さ15）/ 十字（強さ8）/ 石の段を登る粉。', [
  { label: '強さ0', build: (x, z) => put(x, Y, z, wire(0)) },
  { label: '一直線 強さ15', build: (x, z) => { put(x, Y, z, wire(15, { east: 'side', west: 'side' })); put(x + 1, Y, z, wire(15, { east: 'side', west: 'side' })); put(x - 1, Y, z, wire(15, { east: 'side' })); } },
  { label: '十字 強さ8', build: (x, z) => { put(x, Y, z, wire(8, { east: 'side', north: 'side', south: 'side', west: 'side' })); put(x + 1, Y, z, wire(8, { west: 'side' })); put(x - 1, Y, z, wire(8, { east: 'side' })); put(x, Y, z + 1, wire(8, { north: 'side' })); put(x, Y, z - 1, wire(8, { south: 'side' })); } },
  { label: '石の段を登る', build: (x, z) => { put(x + 1, Y, z, STONE); put(x + 1, Y + 1, z, wire(5, { west: 'side' })); put(x, Y, z, wire(6, { east: 'up' })); } },
]);
// 感圧板
addRow('感圧板', '押された板は、少し沈む。左から: 石 / 石（押された）/ オーク / オーク（押された）/ 軽い板 強さ9 / 重い板 強さ0。', [
  { label: 'stone', build: (x, z) => put(x, Y, z, S('stone_pressure_plate', { powered: 'false' })) },
  { label: 'stone 押された', build: (x, z) => put(x, Y, z, S('stone_pressure_plate', { powered: 'true' })) },
  { label: 'oak', build: (x, z) => put(x, Y, z, S('oak_pressure_plate', { powered: 'false' })) },
  { label: 'oak 押された', build: (x, z) => put(x, Y, z, S('oak_pressure_plate', { powered: 'true' })) },
  { label: 'light_weighted 9', build: (x, z) => put(x, Y, z, S('light_weighted_pressure_plate', { power: '9' })) },
  { label: 'heavy_weighted 0', build: (x, z) => put(x, Y, z, S('heavy_weighted_pressure_plate', { power: '0' })) },
]);
// コンポスター
addRow('コンポスター', '溜まった量（level）が、中の高さに出る。0, 1, 2, 4, 6, 8（8 は満杯）。', [0, 1, 2, 4, 6, 8].map((l) => ({ label: `level=${l}`, build: (x, z) => put(x, Y, z, S('composter', { level: String(l) })) })));
// ハチの巣
addRow('ハチの巣・ハチの巣箱', '正面（入り口の面）が、その向き（facing）を向く。左4つがハチの巣、右4つがハチの巣箱。', [
  ...F4.map((f) => ({ label: `beehive ${f}`, build: (x, z) => put(x, Y, z, S('beehive', { facing: f, honey_level: '0' })) })),
  ...F4.map((f) => ({ label: `bee_nest ${f}`, build: (x, z) => put(x, Y, z, S('bee_nest', { facing: f, honey_level: '0' })) })),
]);
// 機織り機
addRow('機織り機', '正面が、その向き（facing）を向く。', F4.map((f) => ({ label: `facing=${f}`, build: (x, z) => put(x, Y, z, S('loom', { facing: f })) })));
// 醸造台
addRow('醸造台', '瓶の位置が、Java 版と同じ（左から: 0と2 / 1だけ / すべて）。', [[0, 2], [1], [0, 1, 2]].map((bs) => ({
  label: `瓶 ${bs.join('と')}`, build: (x, z) => put(x, Y, z, S('brewing_stand', { has_bottle_0: String(bs.includes(0)), has_bottle_1: String(bs.includes(1)), has_bottle_2: String(bs.includes(2)) })),
})));
// アメジスト
addRow('アメジストの芽・クラスター', '成長の途中の芽。向き（facing）の側へ伸びる。左から: 小（上）・中（上）・大（上）・クラスター（上）・小（北）・小（東）・小（下）。', [
  ...['small_amethyst_bud', 'medium_amethyst_bud', 'large_amethyst_bud', 'amethyst_cluster'].map((n) => ({ label: `${n} up`, build: (x, z) => put(x, Y, z, S(n, { facing: 'up', waterlogged: 'false' })) })),
  ...['north', 'east'].map((f) => ({ label: `small ${f}`, build: (x, z) => { const [bx, bz] = at(x, z, opposite[f]); put(bx, Y, bz, STONE); put(x, Y, z, S('small_amethyst_bud', { facing: f, waterlogged: 'false' })); } })),
  { label: 'small down', build: (x, z) => { put(x, Y + 1, z, STONE); put(x, Y, z, S('small_amethyst_bud', { facing: 'down', waterlogged: 'false' })); } },
]);
// 看板
addRow('立て看板・壁看板・音符ブロック（実機で確認済みの規則の確認）', '立て看板は rotation（0=南, 4=西, 8=北, 12=東）の方向に、文字面が向く。壁看板は、その向きの面に付く。文字は持ち越さない。', [
  ...[0, 4, 8, 12].map((r) => ({ label: `standing rotation=${r}`, build: (x, z) => put(x, Y, z, S('oak_sign', { rotation: String(r), waterlogged: 'false' })) })),
  ...F4.map((f) => ({ label: `wall facing=${f}`, build: (x, z) => { const [tx, tz] = at(x, z, f); put(x, Y, z, STONE); put(tx, Y, tz, S('oak_wall_sign', { facing: f, waterlogged: 'false' })); } })),
  { label: 'note_block', build: (x, z) => put(x, Y, z, S('note_block', { instrument: 'harp', note: '5', powered: 'false' })) },
]);
// 旗
const bannerBE = (patterns) => `{patterns:[${patterns.map(([c, p]) => `{color:"${c}",pattern:"minecraft:${p}"}`).join(',')}],components:{},id:"minecraft:banner"}`;
addRow('旗（立てた旗）', '色と柄が、Java 版と同じ。左から: 黒地に白の十字 / 白地に黄の上半分 / 赤地に青の右の縞 / 青地に白の円。旗の色の番号（黒=0, 白=15）は実機で確認、ほかの色と柄の記号は予想。', [
  ['black', [['white', 'cross']]], ['white', [['yellow', 'half_horizontal']]], ['red', [['blue', 'stripe_right']]], ['blue', [['white', 'circle']]],
].map(([base, pats]) => ({ label: `${base}の旗 ${pats.map(([c, p]) => `${c}の${p}`).join('+')}`, build: (x, z) => { put(x, Y, z, S(`${base}_banner`, { rotation: '0' })); putBE(x, Y, z, bannerBE(pats)); } })));
addRow('旗（壁の旗）', '上と同じ柄を、壁に付けたもの。支えの石の、その向きの側に付く。左から: 北・東・南・西。', F4.map((f, i) => ({
  label: `wall facing=${f}`, build: (x, z) => { const [tx, tz] = at(x, z, f); put(x, Y, z, STONE); put(tx, Y, tz, S(['black', 'white', 'red', 'blue'][i] + '_wall_banner', { facing: f })); putBE(tx, Y, tz, bannerBE([[['white', 'yellow', 'blue', 'white'][i], ['cross', 'half_horizontal', 'stripe_right', 'circle'][i]]])); },
})));
// 吊り看板
const hsBE = (lines) => `{back_text:{color:"black",has_glowing_text:0b,messages:["","","",""]},front_text:{color:"black",has_glowing_text:0b,messages:[${lines.map((l) => JSON.stringify(l)).join(',')}]},id:"minecraft:hanging_sign",is_waxed:0b}`;
addRow('吊り看板（天井から）', '石のブロックの下に、鎖で吊られる。文字が、Java 版と同じ。左から: 向き（rotation）0（南向き）・4（西向き）・8（北向き）・12（東向き）。', [0, 4, 8, 12].map((r) => ({
  label: `rotation=${r}`, build: (x, z) => { put(x, Y + 1, z, STONE); put(x, Y, z, S('oak_hanging_sign', { attached: 'false', rotation: String(r), waterlogged: 'false' })); putBE(x, Y, z, hsBE([`吊り ${r}`, 'てすと', '', ''])); },
})));
addRow('吊り看板（壁に付ける）', '石のブロックの横の、壁から出た腕から吊られる。看板の面は、壁と平行（向き facing が、面の向く方向）。左から: facing=south・north・east・west。', ['south', 'north', 'east', 'west'].map((f) => ({
  label: `facing=${f}`, build: (x, z) => {
    const side = f === 'south' || f === 'north' ? [[-1, 0], [1, 0]] : [[0, -1], [0, 1]];
    for (const [dx, dz] of side) put(x + dx, Y, z + dz, STONE);
    put(x, Y, z, S('oak_wall_hanging_sign', { facing: f, waterlogged: 'false' })); putBE(x, Y, z, hsBE([`壁 ${f}`, 'てすと', '', '']));
  },
})));
// コマンドブロック
const cbBE = (cmd, name, auto) => `{Command:${JSON.stringify(cmd)},CustomName:${JSON.stringify(name)},LastExecution:0L,LastOutput:{text:""},SuccessCount:0,TrackOutput:1b,UpdateLastExecution:1b,auto:${auto}b,components:{},conditionMet:0b,id:"minecraft:command_block",keepPacked:0b,powered:0b}`;
addRow('コマンドブロック', 'ブロックを右クリックすると、命令と名前が、Java 版と同じ。左から: 衝撃（オレンジ）/ 繰り返し（紫）/ チェーン（緑）/ 条件つき衝撃。', [
  { label: '衝撃 say てすと1', build: (x, z) => { put(x, Y, z, S('command_block', { conditional: 'false', facing: 'south' })); putBE(x, Y, z, cbBE('say てすと1', '名前1', 0)); } },
  { label: '繰り返し（常にアクティブ） say てすと2', build: (x, z) => { put(x, Y, z, S('repeating_command_block', { conditional: 'false', facing: 'south' })); putBE(x, Y, z, cbBE('say てすと2', '名前2', 1)); } },
  { label: 'チェーン say てすと3', build: (x, z) => { put(x, Y, z, S('chain_command_block', { conditional: 'false', facing: 'south' })); putBE(x, Y, z, cbBE('say てすと3', '名前3', 1)); } },
  { label: '条件つき衝撃 say てすと4', build: (x, z) => { put(x, Y, z, S('command_block', { conditional: 'true', facing: 'south' })); putBE(x, Y, z, cbBE('say てすと4', '名前4', 0)); } },
]);
// 入れ物の中身
const itm = (slot, count, id, comps = '') => `{Slot:${slot}b,count:${count},id:"${id}"${comps ? `,components:${comps}` : ''}}`;
addRow('入れ物の中身', '開くと、アイテムが入っている。左から: チェスト（りんご・名前つきの石・鋭さIIIのダイヤの剣・書かれた本・ポーション）/ かまど / 彫り込み本棚（本が3冊）/ 醸造台（瓶3本）/ シュルカーボックス。', [
  { label: 'chest', build: (x, z) => {
    put(x, Y, z, S('chest', { facing: 'south', type: 'single', waterlogged: 'false' }));
    putBE(x, Y, z, `{Items:[${[
      itm(0, 12, 'minecraft:apple'),
      itm(1, 1, 'minecraft:stone', '{custom_name:"名前つきの石",repair_cost:0}'),
      itm(2, 1, 'minecraft:diamond_sword', '{"minecraft:enchantments":{"minecraft:sharpness":3},damage:0}'),
      itm(3, 1, 'minecraft:written_book', '{"minecraft:written_book_content":{author:"著者",pages:[{raw:"1ページ目"},{raw:"2ページ目"}],title:{raw:"題名"}}}'),
      itm(4, 1, 'minecraft:potion', '{"minecraft:potion_contents":{potion:"minecraft:strong_strength"}}'),
    ].join(',')}],id:"minecraft:chest"}`);
  } },
  { label: 'furnace（材料・燃料・完成品、燃えている）', build: (x, z) => { put(x, Y, z, S('furnace', { facing: 'south', lit: 'true' })); putBE(x, Y, z, `{Items:[${itm(0, 17, 'minecraft:raw_iron')},${itm(1, 58, 'minecraft:charcoal')},${itm(2, 47, 'minecraft:iron_ingot')}],cooking_time_spent:104s,cooking_total_time:200s,lit_time_remaining:97s,lit_total_time:1600s,id:"minecraft:furnace"}`); } },
  { label: 'chiseled_bookshelf（本 0・4・5）', build: (x, z) => { put(x, Y, z, shelf('south', [0, 4, 5])); putBE(x, Y, z, `{Items:[${itm(0, 1, 'minecraft:book')},${itm(4, 1, 'minecraft:book')},${itm(5, 1, 'minecraft:book')}],last_interacted_slot:5,id:"minecraft:chiseled_bookshelf"}`); } },
  { label: 'brewing_stand（瓶3本: 水・凡庸・濃厚）', build: (x, z) => { put(x, Y, z, S('brewing_stand', { has_bottle_0: 'true', has_bottle_1: 'true', has_bottle_2: 'true' })); putBE(x, Y, z, `{Items:[${['water', 'mundane', 'thick'].map((p, i) => itm(i, 1, 'minecraft:potion', `{"minecraft:potion_contents":{potion:"minecraft:${p}"}}`)).join(',')}],id:"minecraft:brewing_stand"}`); } },
  { label: 'shulker_box（ゾンビのスポーンエッグ）', build: (x, z) => { put(x, Y, z, S('shulker_box', { facing: 'up' })); putBE(x, Y, z, `{Items:[${itm(0, 1, 'minecraft:zombie_spawn_egg')}],id:"minecraft:shulker_box"}`); } },
]);
// ピストン
addRow('ピストン', '向き（facing）の側に、押し出す面（木の面）が向く。', ['north', 'east', 'south', 'west', 'up', 'down'].map((f) => ({
  label: `piston facing=${f}`, build: (x, z) => put(x, Y, z, S('piston', { extended: 'false', facing: f })),
})));

// ---------------------------------------------------------------- Java 版のテキストを作る
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-world-'));
const javaText = path.join(work, 'java-text');
fs.mkdirSync(javaText, { recursive: true });
for (const f of fs.readdirSync(javaTextDir)) { if (f !== 'dimensions') fs.cpSync(path.join(javaTextDir, f), path.join(javaText, f), { recursive: true }); }
// スポーン地点を足場の上に書き換える
const lvl = path.join(javaText, 'level.snbt');
let lv = fs.readFileSync(lvl, 'utf8');
if (!/pos: \[I;-?\d+,-?\d+,-?\d+\]/.test(lv)) throw new Error('level.snbt のスポーン地点が見つかりません');
lv = lv.replace(/pos: \[I;-?\d+,-?\d+,-?\d+\]/, `pos: [I;1,${Y},1]`);
fs.writeFileSync(lvl, lv);

const dimDir = path.join(javaText, 'dimensions', 'minecraft', 'overworld', 'chunks');
for (let cz = 0; cz < SIZE / 16; cz++) for (let cx = 0; cx < SIZE / 16; cx++) {
  const sections = [];
  for (let sy = -4; sy < 20; sy++) {
    const names = ['minecraft:air'];
    const idx = new Uint16Array(4096);
    let any = false;
    const nameIndex = new Map([['minecraft:air', 0]]);
    for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
      const wx = cx * 16 + x, wy = sy * 16 + y, wz = cz * 16 + z;
      const st = wy === PLATFORM_Y ? STONE : blocks.get(`${wx},${wy},${wz}`);
      if (!st) continue;
      let n = nameIndex.get(st);
      if (n === undefined) { n = names.length; names.push(st); nameIndex.set(st, n); }
      idx[y * 256 + z * 16 + x] = n;
      any = true;
    }
    sections.push({ y: sy, blocks: any ? encodeStorage(names, idx) : { palette: { 0: 'minecraft:air' } }, biomes: { palette: { 0: 'minecraft:plains' } } });
  }
  const chunk = { chunk: [cx, cz], dataVersion: JSON.parse(fs.readFileSync(path.join(javaText, 'world.json'), 'utf8')).dataVersion, status: 'minecraft:full', inhabitedTime: 0, yPos: -4, sections };
  const be = [];
  for (const [k, nbt] of entities) {
    const [bx, by, bz] = k.split(',').map(Number);
    if (bx >> 4 === cx && bz >> 4 === cz) be.push({ pos: [bx, by, bz], nbt });
  }
  if (be.length) chunk.blockEntities = be;
  const rd = path.join(dimDir, `r.${cx >> 5}.${cz >> 5}`);
  fs.mkdirSync(rd, { recursive: true });
  fs.writeFileSync(path.join(rd, `c.${cx}.${cz}.json`), JSON.stringify(chunk));
}

// ---------------------------------------------------------------- Java 版・統合版のワールドを作る
const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };
fs.mkdirSync(outDir, { recursive: true });
const javaWorld = path.join(outDir, 'java-world');
fs.rmSync(javaWorld, { recursive: true, force: true });
quiet(() => importWorld(javaText, javaWorld, {}));

const baseCopy = path.join(work, 'bedrock-base');
fs.cpSync(bedrockBase, baseCopy, { recursive: true });
const bl = path.join(baseCopy, 'level.snbt');
let bs = fs.readFileSync(bl, 'utf8');
bs = bs.replace(/SpawnX: -?\d+,/, 'SpawnX: 1,').replace(/SpawnY: -?\d+,/, `SpawnY: ${Y},`).replace(/SpawnZ: -?\d+,/, 'SpawnZ: 1,');
fs.writeFileSync(bl, bs);
const bedrockText = path.join(work, 'bedrock-text');
const report = quiet(() => convertText(javaText, bedrockText, { to: 'bedrock', base: baseCopy, onUnmapped: 'air' }));
const bedrockWorld = path.join(outDir, 'bedrock-world');
fs.rmSync(bedrockWorld, { recursive: true, force: true });
quiet(() => importWorld(bedrockText, bedrockWorld, {}));
const unmapped = [...report.unmapped.keys()];

// ---------------------------------------------------------------- ガイド
const lines = [];
lines.push('# 確認用ワールドの見方', '');
lines.push('Java 版と統合版に、**同じ配置**でブロックを並べています。2つを見比べて、向き・付き方・状態が同じか確認してください。');
lines.push('');
lines.push(`- 足場は、石の床（y=${PLATFORM_Y}）。ブロックは y=${Y}（足場の1つ上）から置いています。x, z とも 0〜${SIZE - 1}。スポーン地点は足場の上（1, ${Y}, 1）です。`);
lines.push('- 方角: **北は Z が小さくなる方向、東は X が大きくなる方向**。統合版は、設定で「座標を表示」にすると、見失いません。');
lines.push('- **「北向き」（facing=north）とは**: そのブロックの**正面が、北（Z が小さい側）を向いている**こと。正面を見るには、**ブロックの北側に立って、南（Z が大きい方）を向く**。');
lines.push('  つまり、「北向きのものは、Z+ の方を見ると、正面がある」のが正しい。東向きなら、東側に立って西を向く。南向きなら、南側に立って北を向く。西向きなら、西側に立って東を向く。');
lines.push('- **壁に付くもの**（たいまつ・ボタン・レバー・壁看板・壁の砥石）の facing=north は、支えの石の**北側の面**に付く。北側に立って南を向くと、付いている面が見える。');
lines.push('- 立て看板の rotation は、文字面が向く方角（0=南, 4=西, 8=北, 12=東）。');
lines.push('- 各行は、同じ Z 座標に並んでいます。左から右へ、X が 3, 8, 13, … と、5 ずつ増えます。');
lines.push('- 「想定している見え方」は、Java 版での見え方です。統合版が、これと違えば、規則を直します（どこが、どう違うかを教えてください）。');
lines.push('');
for (const r of rows) {
  lines.push(`## Z=${r.z}　${r.title}`, '', `**想定している見え方**: ${r.expect}`, '', '| X | 内容 |', '|---|---|');
  for (const c of r.cols) lines.push(`| ${c.x} | ${c.label} |`);
  lines.push('');
}
if (unmapped.length) lines.push('## 変換できなかったブロック（統合版では空気になる）', '', ...unmapped.map((u) => `- \`${u}\``), '');
fs.writeFileSync(path.join(outDir, 'GUIDE.md'), lines.join('\n'));
fs.rmSync(work, { recursive: true, force: true });
console.log(`作りました: ${outDir}（Java 版 / 統合版 / GUIDE.md）。変換できなかった状態: ${unmapped.length} 通り`);
