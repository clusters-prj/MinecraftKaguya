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
    'minecraft:scaffolding[bottom=false,distance=0,waterlogged=false]',
    'minecraft:player_head[rotation=0]',
    'minecraft:repeater[delay=1,facing=north,locked=false,powered=false]',
  ]) {
    const r = conv.toBedrock(s);
    assert.strictEqual(r.ok, false, s);
    assert.ok(r.reason.length > 0);
  }
  // 4方向の向き（cardinal_direction）は、実機で確認できるまで既定では変換しない
  assert.strictEqual(conv.toBedrock('minecraft:jack_o_lantern[facing=north]').ok, false);
  const opt = createConverter({ assumeCardinal: true });
  const f = opt.toBedrock('minecraft:jack_o_lantern[facing=north]');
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

test('ブロック: 実機（統合版 1.26.62）で確認した向き・状態で、かまど・チェスト・ボタン・レバー・たいまつ・看板などを変換する', () => {
  const props = (s) => parseBedrock(conv.toBedrock(s).state).props;
  const CD = 'minecraft:cardinal_direction';
  // 原点から外向きに歩きながら置いた。腕 = 進む方向。Java の facing は、置き方ごとの規則（かまど・チェストなどは進む方向の逆）
  const arms = ['west', 'north', 'east', 'south'];
  const opp = { west: 'east', east: 'west', north: 'south', south: 'north' };
  for (const w of arms) {
    // かまど系・チェスト・書見台: Java の facing（= 進む方向の逆）と同じ値
    for (const n of ['furnace', 'blast_furnace', 'smoker']) assert.strictEqual(props(`minecraft:${n}[facing=${opp[w]},lit=false]`)[CD], opp[w], `${n} ${w}`);
    assert.strictEqual(props(`minecraft:chest[facing=${opp[w]},type=single,waterlogged=false]`)[CD], opp[w]);
    assert.strictEqual(props(`minecraft:lectern[facing=${opp[w]},has_book=false,powered=false]`)[CD], opp[w]);
    // キャンプファイヤー: Java の facing = 進む方向 = 統合版の値
    assert.strictEqual(props(`minecraft:campfire[facing=${w},lit=true,signal_fire=false,waterlogged=false]`)[CD], w);
    assert.strictEqual(props(`minecraft:soul_campfire[facing=${w},lit=false,signal_fire=false,waterlogged=false]`).extinguished, true);
  }
  // 砥石・彫り込み本棚: Java の facing（進む方向の逆）→ direction。西の腕=3, 北=0, 東=1, 南=2
  const dir = { west: 3, north: 0, east: 1, south: 2 };
  for (const w of arms) {
    assert.strictEqual(props(`minecraft:grindstone[face=floor,facing=${opp[w]}]`).direction, dir[w], `砥石 ${w}`);
    assert.strictEqual(props(`minecraft:grindstone[face=floor,facing=${opp[w]}]`).attachment, 'standing');
    const shelf = props(`minecraft:chiseled_bookshelf[facing=${opp[w]},slot_0_occupied=false,slot_1_occupied=false,slot_2_occupied=false,slot_3_occupied=false,slot_4_occupied=false,slot_5_occupied=false]`);
    assert.strictEqual(shelf.direction, dir[w], `本棚 ${w}`);
    assert.strictEqual(shelf.books_stored, 0);
  }
  // ボタン: 床=1・天井=0・壁=Java の facing（北=2, 南=3, 西=4, 東=5）
  assert.strictEqual(props('minecraft:oak_button[face=floor,facing=north,powered=false]').facing_direction, 1);
  assert.strictEqual(props('minecraft:oak_button[face=ceiling,facing=north,powered=false]').facing_direction, 0);
  for (const [f, n] of Object.entries({ north: 2, south: 3, west: 4, east: 5 })) assert.strictEqual(props(`minecraft:oak_button[face=wall,facing=${f},powered=true]`).facing_direction, n);
  assert.strictEqual(props('minecraft:oak_button[face=wall,facing=east,powered=true]').button_pressed_bit, true);
  assert.ok(conv.toBedrock('minecraft:stone_button[face=floor,facing=north,powered=false]').ok);
  // レバー: 床・天井は向きの軸だけ。壁は Java の facing
  assert.strictEqual(props('minecraft:lever[face=floor,facing=east,powered=false]').lever_direction, 'up_east_west');
  assert.strictEqual(props('minecraft:lever[face=floor,facing=west,powered=true]').lever_direction, 'up_east_west');
  assert.strictEqual(props('minecraft:lever[face=floor,facing=south,powered=false]').lever_direction, 'up_north_south');
  assert.strictEqual(props('minecraft:lever[face=ceiling,facing=north,powered=false]').lever_direction, 'down_north_south');
  assert.strictEqual(props('minecraft:lever[face=ceiling,facing=west,powered=false]').lever_direction, 'down_east_west');
  for (const f of ['north', 'south', 'east', 'west']) assert.strictEqual(props(`minecraft:lever[face=wall,facing=${f},powered=false]`).lever_direction, f);
  assert.strictEqual(props('minecraft:lever[face=floor,facing=west,powered=true]').open_bit, true);
  // 壁のたいまつ: 壁のある側の方角 = Java の facing の逆（進む方向）
  for (const w of arms) {
    assert.strictEqual(props(`minecraft:wall_torch[facing=${opp[w]}]`).torch_facing_direction, w, `たいまつ ${w}`);
    assert.strictEqual(props(`minecraft:soul_wall_torch[facing=${opp[w]}]`).torch_facing_direction, w);
  }
  assert.strictEqual(parseBedrock(conv.toBedrock('minecraft:wall_torch[facing=east]').state).name, 'minecraft:torch');
  assert.strictEqual(parseBedrock(conv.toBedrock('minecraft:copper_wall_torch[facing=east]').state).name, 'minecraft:copper_torch');
  assert.strictEqual(props('minecraft:torch').torch_facing_direction, 'top');
  assert.strictEqual(props('minecraft:soul_torch').torch_facing_direction, 'top');
  assert.strictEqual(conv.toJava('minecraft:torch[torch_facing_direction="west"]@1', false).state, 'minecraft:wall_torch[facing=east]');
  assert.strictEqual(conv.toJava('minecraft:soul_torch[torch_facing_direction="top"]@1', false).state, 'minecraft:soul_torch');
  // 看板: 立て看板は rotation が同じ数値。壁看板は facing_direction（西の腕の壁看板 = east = 5）
  assert.strictEqual(props('minecraft:oak_sign[rotation=12,waterlogged=false]').ground_sign_direction, 12);
  assert.strictEqual(parseBedrock(conv.toBedrock('minecraft:oak_sign[rotation=12,waterlogged=false]').state).name, 'minecraft:standing_sign');
  assert.strictEqual(parseBedrock(conv.toBedrock('minecraft:spruce_sign[rotation=0,waterlogged=false]').state).name, 'minecraft:spruce_standing_sign');
  assert.strictEqual(props('minecraft:oak_wall_sign[facing=east,waterlogged=false]').facing_direction, 5);
  assert.strictEqual(parseBedrock(conv.toBedrock('minecraft:oak_wall_sign[facing=east,waterlogged=false]').state).name, 'minecraft:wall_sign');
  // ベッド: 西の腕で、head が西側（facing=west）= direction 1。色は持ち越さない
  const bed = conv.toBedrock('minecraft:blue_bed[facing=west,occupied=false,part=head]');
  assert.strictEqual(parseBedrock(bed.state).name, 'minecraft:bed');
  assert.deepStrictEqual({ d: parseBedrock(bed.state).props.direction, h: parseBedrock(bed.state).props.head_piece_bit }, { d: 1, h: true });
  // ピストン: 水平は、統合版の facing_direction が Java の facing の逆（確認用ワールドで 180° 逆と確認）。上下は同じ値（実機の見え方で確認）
  for (const [f, n] of Object.entries({ north: 3, south: 2, east: 4, west: 5, up: 1, down: 0 })) assert.strictEqual(props(`minecraft:piston[extended=false,facing=${f}]`).facing_direction, n, `ピストン ${f}`);
  assert.strictEqual(conv.toJava('minecraft:sticky_piston[facing_direction=2]@1', false).state, 'minecraft:sticky_piston[facing=south]');
  assert.ok(conv.toBedrock('minecraft:piston[extended=false,facing=up]').ok);
  assert.strictEqual(conv.toBedrock('minecraft:piston[extended=true,facing=up]').ok, false);
});

test('ブロック: 予想で書いた規則（レッドストーンの粉・感圧板・コンポスター・ツタ・グロウライケン・ハチの巣・アメジスト・音符ブロック）', () => {
  const props = (s) => parseBedrock(conv.toBedrock(s).state).props;
  assert.deepStrictEqual(props('minecraft:redstone_wire[east=side,north=none,power=7,south=up,west=none]'),
    { redstone_east: 'side', redstone_north: 'none', redstone_signal: 7, redstone_south: 'up', redstone_west: 'none' });
  assert.strictEqual(props('minecraft:stone_pressure_plate[powered=true]').redstone_signal, 15);
  assert.strictEqual(props('minecraft:oak_pressure_plate[powered=false]').redstone_signal, 0);
  assert.strictEqual(props('minecraft:light_weighted_pressure_plate[power=9]').redstone_signal, 9);
  assert.strictEqual(props('minecraft:composter[level=6]').composter_fill_level, 6);
  // ツタ: south=1, west=2, north=4, east=8（予想）。上向きだけのツタは変換しない
  assert.strictEqual(props('minecraft:vine[east=true,north=false,south=true,up=false,west=false]').vine_direction_bits, 9);
  assert.strictEqual(conv.toBedrock('minecraft:vine[east=false,north=false,south=false,up=true,west=false]').ok, false);
  // グロウライケン: down=1, up=2, south=4, west=8, north=16, east=32（確認用ワールドでの見え方から決めた）
  assert.strictEqual(props('minecraft:glow_lichen[down=true,east=false,north=false,south=false,up=false,waterlogged=false,west=false]').multi_face_direction_bits, 1);
  for (const [f, bit] of Object.entries({ south: 4, west: 8, north: 16, east: 32 })) {
    const p = { down: 'false', east: 'false', north: 'false', south: 'false', up: 'false', waterlogged: 'false', west: 'false', [f]: 'true' };
    assert.strictEqual(props(`minecraft:glow_lichen[${Object.keys(p).sort().map((k) => `${k}=${p[k]}`).join(',')}]`).multi_face_direction_bits, bit, `ライケン ${f}`);
  }
  assert.strictEqual(props('minecraft:glow_lichen[down=false,east=true,north=false,south=false,up=true,waterlogged=false,west=true]').multi_face_direction_bits, 42);
  assert.strictEqual(props('minecraft:beehive[facing=north,honey_level=3]').direction, 2);
  assert.strictEqual(props('minecraft:large_amethyst_bud[facing=down,waterlogged=false]')['minecraft:block_face'], 'down');
  assert.deepStrictEqual(props('minecraft:note_block[instrument=bass,note=12,powered=true]'), {});
  assert.strictEqual(props('minecraft:loom[facing=north]').direction, 2);
  const stand = props('minecraft:brewing_stand[has_bottle_0=true,has_bottle_1=false,has_bottle_2=true]');
  assert.deepStrictEqual([stand.brewing_stand_slot_a_bit, stand.brewing_stand_slot_b_bit, stand.brewing_stand_slot_c_bit], [true, false, true]);
});

test('看板の文字: Java ⇔ 統合版（書いた人の ID は持ち越さない）', () => {
  const { javaSignToBedrock, bedrockSignToJava } = require('../src/convert/chunks');
  const java = '{back_text:{color:"black",has_glowing_text:0b,messages:["","","",""]},components:{},front_text:{color:"light_gray",has_glowing_text:1b,messages:[{color:"dark_blue",text:"[Kit]"},{"":"freemoney"},{"":""},{"":""}]},id:"minecraft:sign",is_waxed:1b,keepPacked:0b}';
  const b = javaSignToBedrock(java);
  assert.match(b, /id:"Sign"/);
  assert.match(b, /Text:"§1\[Kit\]§r\\nfreemoney\\n\\n"/, '色は § の書式コードに、4行は \\n でつなぐ');
  assert.match(b, /IgnoreLighting:1b/, '光る文字');
  assert.match(b, /IsWaxed:1b/);
  assert.match(b, /SignTextColor:-6447721/, 'light_gray');
  assert.match(b, /BackText:\{[^}]*SignTextColor:-16777216/, '黒は実機と同じ値');
  // 実機（統合版 1.26.62）の看板。TextOwner は、書いた人の Xbox ユーザー ID なので、出力に残さない
  const real = '{BackText:{FilteredText:"",HideGlowOutline:0b,IgnoreLighting:0b,PersistFormatting:1b,SignTextColor:-16777216,Text:"裏\\nかかかかかか\\nかかかさかか",TextOwner:"2535417312610142"},BlockEntityVersion:0,FrontText:{FilteredText:"",HideGlowOutline:0b,IgnoreLighting:0b,PersistFormatting:1b,SignTextColor:-16777216,Text:"表\\nああ\\nああああ\\n",TextOwner:"2535417312610142"},IsWaxed:0b,id:"Sign"}';
  const j = bedrockSignToJava(real);
  assert.ok(!j.includes('2535417312610142') && !j.includes('TextOwner'));
  assert.match(j, /front_text:\{color:"black",has_glowing_text:0b,messages:\["表","ああ","ああああ",""\]\}/);
  assert.match(j, /back_text:\{color:"black",has_glowing_text:0b,messages:\["裏","かかかかかか","かかかさかか",""\]\}/);
  assert.match(j, /id:"minecraft:sign"/);
  assert.strictEqual(javaSignToBedrock('{id:"minecraft:sign"'), null, '壊れた SNBT は null');
});

test('ブロックエンティティ: 入れ物の中身が、実機（統合版 1.26.62）のデータと同じ形になる', () => {
  const { javaBlockEntityToBedrock } = require('../src/convert/blockentity');
  const dropped = [];
  const conv1 = (nbt) => javaBlockEntityToBedrock({ pos: [0, 0, 0], nbt }, (k) => dropped.push(k));
  // チェスト: 普通のアイテム・道具・名前つき・エンチャントつき
  assert.strictEqual(conv1('{Items:[{Slot:0b,count:12,id:"minecraft:apple"},{Slot:2b,components:{damage:0},count:1,id:"minecraft:diamond_sword"},{Slot:4b,components:{custom_name:"名前が変わった石",repair_cost:0},count:1,id:"minecraft:stone"},{Slot:6b,components:{"minecraft:enchantments":{"minecraft:sharpness":3},repair_cost:1,damage:0},count:1,id:"minecraft:netherite_sword"}],components:{},id:"minecraft:chest",keepPacked:0b}'),
    '{BlockEntityVersion:0,Findable:0b,Items:[{Count:12b,Damage:0s,Name:"minecraft:apple",Slot:0b,WasPickedUp:0b},{Count:1b,Damage:0s,Name:"minecraft:diamond_sword",Slot:2b,WasPickedUp:0b,tag:{Damage:0}},{Block:{name:"minecraft:stone",states:{},version:18168865},Count:1b,Damage:0s,Name:"minecraft:stone",Slot:4b,WasPickedUp:0b,tag:{RepairCost:0,display:{Name:"名前が変わった石"}}},{Count:1b,Damage:0s,Name:"minecraft:netherite_sword",Slot:6b,WasPickedUp:0b,tag:{Damage:0,RepairCost:1,ench:[{id:9s,lvl:3s}]}}],id:"Chest"}');
  // かまど: 材料・燃料・完成品と、燃えている時間
  assert.strictEqual(conv1('{Items:[{Slot:0b,count:17,id:"minecraft:raw_iron"},{Slot:1b,count:58,id:"minecraft:charcoal"},{Slot:2b,count:47,id:"minecraft:iron_ingot"}],cooking_time_spent:104s,cooking_total_time:200s,lit_time_remaining:97s,lit_total_time:1600s,id:"minecraft:furnace"}'),
    '{BlockEntityVersion:0,BurnDuration:1600s,BurnTime:97s,CookTime:104s,Items:[{Count:17b,Damage:0s,Name:"minecraft:raw_iron",Slot:0b,WasPickedUp:0b},{Count:58b,Damage:0s,Name:"minecraft:charcoal",Slot:1b,WasPickedUp:0b},{Count:47b,Damage:0s,Name:"minecraft:iron_ingot",Slot:2b,WasPickedUp:0b}],StoredXPInt:0,id:"Furnace"}');
  // 醸造台: 瓶は、統合版のスロット 1〜3（Java は 0〜2）。ポーションの種類は Damage（水=0, 凡庸=1, 濃厚=3）
  assert.strictEqual(conv1('{Items:[{Slot:0b,components:{potion_contents:{potion:"minecraft:water"}},count:1,id:"minecraft:potion"},{Slot:1b,components:{potion_contents:{potion:"minecraft:mundane"}},count:1,id:"minecraft:potion"},{Slot:2b,components:{potion_contents:{potion:"minecraft:thick"}},count:1,id:"minecraft:potion"}],id:"minecraft:brewing_stand"}'),
    '{BlockEntityVersion:0,CookTime:0s,FuelAmount:0s,FuelTotal:0s,Items:[{Count:1b,Damage:0s,Name:"minecraft:potion",Slot:1b,WasPickedUp:0b},{Count:1b,Damage:1s,Name:"minecraft:potion",Slot:2b,WasPickedUp:0b},{Count:1b,Damage:3s,Name:"minecraft:potion",Slot:3b,WasPickedUp:0b}],id:"BrewingStand"}');
  // 彫り込み本棚: 6枠固定。空の枠は空のアイテム。Slot は書かない
  assert.strictEqual(conv1('{Items:[{Slot:0b,count:1,id:"minecraft:book"},{Slot:4b,count:1,id:"minecraft:book"},{Slot:5b,count:1,id:"minecraft:book"}],last_interacted_slot:5,id:"minecraft:chiseled_bookshelf"}'),
    '{BlockEntityVersion:0,Items:[{Count:1b,Damage:0s,Name:"minecraft:book",WasPickedUp:0b},{Count:0b,Damage:0s,Name:"",WasPickedUp:0b},{Count:0b,Damage:0s,Name:"",WasPickedUp:0b},{Count:0b,Damage:0s,Name:"",WasPickedUp:0b},{Count:1b,Damage:0s,Name:"minecraft:book",WasPickedUp:0b},{Count:1b,Damage:0s,Name:"minecraft:book",WasPickedUp:0b}],LastInteractedSlot:5,id:"ChiseledBookshelf"}');
  // 棚: 3枠固定
  assert.strictEqual(conv1('{Items:[{Slot:0b,count:62,id:"minecraft:zombie_spawn_egg"}],id:"minecraft:shelf"}'),
    '{BlockEntityVersion:0,Items:[{Count:62b,Damage:0s,Name:"minecraft:zombie_spawn_egg",WasPickedUp:0b},{Count:0b,Damage:0s,Name:"",WasPickedUp:0b},{Count:0b,Damage:0s,Name:"",WasPickedUp:0b}],id:"Shelf"}');
  // 樽・ホッパー（ブロックのアイテムには Block が付く）・シュルカーボックス
  const chestItem = '{Block:{name:"minecraft:chest",states:{"minecraft:cardinal_direction":"north"},version:18168865},Count:1b,Damage:0s,Name:"minecraft:chest",Slot:0b,WasPickedUp:0b}';
  assert.strictEqual(conv1('{Items:[{Slot:0b,count:1,id:"minecraft:chest"}],id:"minecraft:barrel"}'), `{BlockEntityVersion:0,Findable:0b,Items:[${chestItem}],id:"Barrel"}`);
  assert.strictEqual(conv1('{Items:[{Slot:0b,count:1,id:"minecraft:chest"}],TransferCooldown:0,id:"minecraft:hopper"}'), `{BlockEntityVersion:0,Items:[${chestItem}],TransferCooldown:0,id:"Hopper"}`);
  assert.strictEqual(conv1('{Items:[{Slot:0b,count:1,id:"minecraft:zombie_spawn_egg"}],id:"minecraft:red_shulker_box"}'),
    '{BlockEntityVersion:0,Findable:0b,Items:[{Count:1b,Damage:0s,Name:"minecraft:zombie_spawn_egg",Slot:0b,WasPickedUp:0b}],facing:1b,id:"ShulkerBox"}');
  // モブスポナー: 種類のあるものだけ。空のスポナーは、書くものが無い（''）
  assert.strictEqual(conv1('{Delay:0s,MaxNearbyEntities:6s,MaxSpawnDelay:800s,MinSpawnDelay:200s,RequiredPlayerRange:16s,SpawnCount:4s,SpawnData:{entity:{id:"minecraft:zombie"}},SpawnRange:4s,id:"minecraft:mob_spawner"}'),
    '{BlockEntityVersion:0,Delay:0s,DisplayEntityHeight:1.8f,DisplayEntityScale:1.0f,DisplayEntityWidth:0.8f,EntityIdentifier:"minecraft:zombie",MaxNearbyEntities:6s,MaxSpawnDelay:800s,MinSpawnDelay:200s,RequiredPlayerRange:16s,SpawnCount:4s,SpawnRange:4s,id:"MobSpawner"}');
  assert.strictEqual(conv1('{SpawnData:{entity:{}},id:"minecraft:mob_spawner"}'), '');
  // 捨てた components は、数えて報告する（アイテムの名前・説明文・エンチャント・耐久・ポーションは、捨てない）
  assert.deepStrictEqual(dropped, []);
  conv1('{Items:[{Slot:0b,components:{profile:{name:"x"}},count:1,id:"minecraft:player_head"}],id:"minecraft:chest"}');
  assert.deepStrictEqual(dropped, ['アイテムの components profile']);
});

test('吊り看板・コマンドブロック: 実機（統合版 1.26.62）の形', () => {
  const { javaBlockEntityToBedrock } = require('../src/convert/blockentity');
  const props = (s) => parseBedrock(conv.toBedrock(s).state).props;
  // 吊り看板のブロック: 天井用は hanging=true、壁用は hanging=false。名前は、どちらも ..._hanging_sign
  const ceil = conv.toBedrock('minecraft:oak_hanging_sign[attached=false,rotation=0,waterlogged=false]');
  assert.strictEqual(parseBedrock(ceil.state).name, 'minecraft:oak_hanging_sign');
  assert.deepStrictEqual(parseBedrock(ceil.state).props, { attached_bit: false, facing_direction: 3, ground_sign_direction: 0, hanging: true });
  const wall = conv.toBedrock('minecraft:oak_wall_hanging_sign[facing=south,waterlogged=false]');
  assert.strictEqual(parseBedrock(wall.state).name, 'minecraft:oak_hanging_sign');
  assert.deepStrictEqual(parseBedrock(wall.state).props, { attached_bit: false, facing_direction: 3, ground_sign_direction: 0, hanging: false });
  assert.strictEqual(conv.toJava(wall.state, false).state, 'minecraft:oak_wall_hanging_sign[facing=south,waterlogged=false]'.replace(',waterlogged=false', ',waterlogged=false'));
  assert.strictEqual(conv.toJava(ceil.state, false).state, 'minecraft:oak_hanging_sign[attached=false,rotation=0,waterlogged=false]');
  assert.strictEqual(props('minecraft:birch_wall_hanging_sign[facing=east,waterlogged=false]').facing_direction, 5);
  // 吊り看板の文字: id だけ HangingSign（形は看板と同じ）
  const hs = javaBlockEntityToBedrock({ pos: [0, 0, 0], nbt: '{back_text:{color:"black",has_glowing_text:0b,messages:["","","",""]},front_text:{color:"black",has_glowing_text:0b,messages:["hehehe","","",""]},id:"minecraft:hanging_sign",is_waxed:0b}' }, () => {});
  assert.strictEqual(hs, '{BackText:{FilteredText:"",HideGlowOutline:0b,IgnoreLighting:0b,PersistFormatting:1b,SignTextColor:-16777216,Text:"\\n\\n\\n"},BlockEntityVersion:0,FrontText:{FilteredText:"",HideGlowOutline:0b,IgnoreLighting:0b,PersistFormatting:1b,SignTextColor:-16777216,Text:"hehehe\\n\\n\\n"},IsWaxed:0b,id:"HangingSign"}');
  // コマンドブロック: 実機のデータと同じ
  const cb = '{Command:"say test",CustomName:"コマブロ名前だよ",LastExecution:0L,LastOutput:{text:""},SuccessCount:0,TrackOutput:1b,UpdateLastExecution:1b,auto:0b,components:{},conditionMet:0b,id:"minecraft:command_block",keepPacked:0b,powered:0b}';
  assert.strictEqual(javaBlockEntityToBedrock({ pos: [0, 0, 0], nbt: cb }, () => {}, 'minecraft:command_block[conditional=false,facing=south]'),
    '{BlockEntityVersion:0,Command:"say test",CustomName:"コマブロ名前だよ",ExecuteOnFirstTick:0b,LPCommandMode:0,LPCondionalMode:0b,LPRedstoneMode:0b,LastExecution:0L,LastOutput:"",LastOutputIsRawMessage:0b,LastOutputParams:[],SuccessCount:0,TickDelay:0,TrackOutput:1b,Version:57,auto:0b,conditionMet:0b,id:"CommandBlock",powered:0b}');
  // 種類（繰り返し=1・チェーン=2）、条件つき、常にアクティブ
  const rep = javaBlockEntityToBedrock({ pos: [0, 0, 0], nbt: cb.replace('auto:0b', 'auto:1b') }, () => {}, 'minecraft:repeating_command_block[conditional=true,facing=up]');
  assert.match(rep, /LPCommandMode:1,LPCondionalMode:1b,LPRedstoneMode:1b/);
  assert.match(javaBlockEntityToBedrock({ pos: [0, 0, 0], nbt: cb }, () => {}, 'minecraft:chain_command_block[conditional=false,facing=south]'), /LPCommandMode:2/);
});

test('飾り壺: ブロックの向き（予想）と、ブロックエンティティ（実機の形）', () => {
  const { javaBlockEntityToBedrock } = require('../src/convert/blockentity');
  const pot = conv.toBedrock('minecraft:decorated_pot[cracked=false,facing=north,waterlogged=false]');
  assert.strictEqual(parseBedrock(pot.state).name, 'minecraft:decorated_pot');
  assert.deepStrictEqual(parseBedrock(pot.state).props, { direction: 2 });
  assert.strictEqual(conv.toJava(pot.state, false).state, 'minecraft:decorated_pot[facing=north,waterlogged=false]');
  // 実機（陶片4つと、りんご）と同じ形
  assert.strictEqual(javaBlockEntityToBedrock({ pos: [0, 0, 0], nbt: '{components:{},id:"minecraft:decorated_pot",item:{count:1,id:"minecraft:apple"},keepPacked:0b,sherds:["minecraft:burn_pottery_sherd","minecraft:friend_pottery_sherd","minecraft:danger_pottery_sherd","minecraft:prize_pottery_sherd"]}' }, () => {}),
    '{BlockEntityVersion:0,animation:0b,id:"DecoratedPot",item:{Count:1b,Damage:0s,Name:"minecraft:apple",WasPickedUp:0b},sherds:["minecraft:burn_pottery_sherd","minecraft:friend_pottery_sherd","minecraft:danger_pottery_sherd","minecraft:prize_pottery_sherd"]}');
  // 陶片が無い壺は、4面ともレンガ。アイテムが無ければ item は書かない
  assert.strictEqual(javaBlockEntityToBedrock({ pos: [0, 0, 0], nbt: '{components:{},id:"minecraft:decorated_pot",keepPacked:0b}' }, () => {}),
    '{BlockEntityVersion:0,animation:0b,id:"DecoratedPot",sherds:["minecraft:brick","minecraft:brick","minecraft:brick","minecraft:brick"]}');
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
  if (p.name.endsWith('shulker_box')) delete p.props.facing; // 向きは、統合版ではブロックエンティティ側
  if (p.name === 'minecraft:decorated_pot') delete p.props.cracked;
  if (p.name === 'minecraft:note_block') p.props = {}; // 音の高さ・楽器は、統合版ではブロックエンティティ側（捨てる）
  if (p.name === 'minecraft:vine') delete p.props.up; // 統合版のツタに、上向きは無い
  if (p.name.endsWith('_banner')) p.name = p.name.replace(/^minecraft:[a-z_]+?_(wall_)?banner$/, (m, w) => `minecraft:white_${w || ''}banner`); // 旗の色は、ブロックエンティティ側（チャンクの変換で戻す）
  if (p.name.endsWith('_bed')) p.name = 'minecraft:red_bed'; // 色は、統合版ではブロックエンティティ側にあるので、戻せない
  if (p.name === 'minecraft:chest' || p.name === 'minecraft:trapped_chest') delete p.props.type; // 大きいチェストの左右は、ブロックエンティティ側
  if (p.name === 'minecraft:lectern') delete p.props.has_book;
  if (p.name === 'minecraft:campfire' || p.name === 'minecraft:soul_campfire') delete p.props.signal_fire;
  if (p.name === 'minecraft:piston' || p.name === 'minecraft:sticky_piston') delete p.props.extended;
  if (p.name.endsWith('_button') && p.props.face !== 'wall') delete p.props.facing; // 床・天井のボタンは、向きを持たない
  if (p.name === 'minecraft:lever' && p.props.face !== 'wall') p.props.facing = (p.props.facing === 'east' || p.props.facing === 'west') ? 'x' : 'z'; // 向きの軸だけ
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

test('フォルダ変換: ベッドの色は、統合版ではブロックエンティティで持ち越し、Java へも色つきで戻る', () => {
  const root = tmp();
  const jdir = path.join(root, 'java');
  const bbase = path.join(root, 'bbase');
  const bout = path.join(root, 'bout');
  const jback = path.join(root, 'jback');
  const orig = makeJavaText(jdir);
  const sec = orig.sections.find((s) => s.y === 0);
  // セル i=1 → (x=1, y=0, z=0)、i=2 → (x=2, y=0, z=0)。ベッドの足と頭（青）
  sec.blocks.palette[3] = 'minecraft:blue_bed[facing=east,occupied=false,part=foot]';
  sec.blocks.palette[4] = 'minecraft:blue_bed[facing=east,occupied=false,part=head]';
  orig.blockEntities.push({ pos: [1, 0, 0], nbt: '{id:"minecraft:bed"}' });
  fs.writeFileSync(path.join(jdir, 'dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json'), JSON.stringify(orig));
  makeBedrockBase(bbase);

  const report = quiet(() => convertText(jdir, bout, { to: 'bedrock', base: bbase }));
  assert.strictEqual(report.dropped.get('ブロックエンティティ minecraft:bed'), undefined, 'ベッドは、持ち越すので、捨てた数に入れない');
  const bchunk = JSON.parse(fs.readFileSync(path.join(bout, 'dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json'), 'utf8'));
  const beds = bchunk.blockEntities.filter((b) => /id:"Bed"/.test(b.nbt));
  assert.deepStrictEqual(beds.map((b) => b.pos).sort(), [[1, 0, 0], [2, 0, 0]]);
  assert.ok(beds.every((b) => b.nbt === '{BlockEntityVersion:0,color:11b,id:"Bed"}'), '青 = 11');
  assert.doesNotThrow(() => bedrockChunkFromText(bchunk, 0));

  quiet(() => convertText(bout, jback, { to: 'java', base: jdir }));
  const back = JSON.parse(fs.readFileSync(path.join(jback, 'dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json'), 'utf8'));
  const pal = Object.values(back.sections.find((s) => s.y === 0).blocks.palette);
  assert.ok(pal.includes('minecraft:blue_bed[facing=east,occupied=false,part=foot]'), pal.join('\n'));
  assert.ok(pal.includes('minecraft:blue_bed[facing=east,occupied=false,part=head]'));
  assert.ok(!pal.some((n) => n.includes('red_bed')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('フォルダ変換: 変換できないブロックは、既定では何も書かずにエラー', () => {
  const root = tmp();
  const jdir = path.join(root, 'java');
  const bbase = path.join(root, 'bbase');
  const bout = path.join(root, 'bout');
  const orig = makeJavaText(jdir);
  orig.sections.find((s) => s.y === 0).blocks.palette[1] = 'minecraft:scaffolding[bottom=false,distance=0,waterlogged=false]';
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
