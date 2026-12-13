'use strict';
// ブロックステートの Java版 ⇔ 統合版 の変換。
//
// 方針:
//  * 変換できるのは「規則を持っている系統」だけ。規則の無いプロパティが残るブロックは、推測で変換せず「変換不能」として返す。
//    （向きの数値など、版でずれていると建物が回転・反転してしまうものを、黙って間違えないため）
//  * 統合版側の状態は、カタログ（mappings/bedrock-blocks.json）にある既定の状態を土台に、変換できたプロパティだけを上書きして作る。
//    統合版はすべてのプロパティを持つ状態が正しい形のため。
//  * Java版側の状態は、変換できたプロパティだけを書く。書かなかったプロパティはゲームが既定値で補う。
//  * waterlogged は統合版では「2枚目のブロック層（水）」なので、ここでは水の有無（water）として受け渡す。チャンク側で層にする。
const path = require('path');
const { parseJava, formatJava, parseBedrock, formatBedrock } = require('./state');

const MAPPINGS = path.join(__dirname, '..', '..', 'mappings');
const load = (f) => require(path.join(MAPPINGS, f));

const FD = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 }; // 統合版 facing_direction
const FD_INV = Object.fromEntries(Object.entries(FD).map(([k, v]) => [v, k]));
const STAIR_DIR = { east: 0, west: 1, south: 2, north: 3 }; // 統合版 weirdo_direction
const STAIR_DIR_INV = Object.fromEntries(Object.entries(STAIR_DIR).map(([k, v]) => [v, k]));
const CARDINAL = new Set(['north', 'south', 'east', 'west']);
// 4方向の回転。実機（統合版 1.26.62）のデータで確認した対応:
//   ドア: 統合版の cardinal_direction = Java の facing を時計回りに 90 度回した方角
//   金床: 統合版の cardinal_direction = Java の facing の逆の方角
//   棚  : 統合版の cardinal_direction = Java の facing と同じ方角
//   フェンスゲート: 統合版の cardinal_direction = Java の facing の逆の方角（閉じたゲートで確認。開けると向きが変わるので、開いたものは使わない）
//   トラップドア: 統合版は数値の direction（0=東, 1=西, 2=南, 3=北。階段の weirdo_direction と同じ表）に Java の facing を入れる
//   かまど・燻製器・溶鉱炉・チェスト・書見台・キャンプファイヤー: 統合版の cardinal_direction = Java の facing と同じ方角
//   砥石・彫り込み本棚・ベッド: 統合版の direction（0=南, 1=西, 2=北, 3=東）に Java の facing（ベッドは head 側への向き）
//   ボタン・レバー: 統合版は facing_direction / lever_direction。床 = 上向き(1)、天井 = 下向き(0)、壁 = Java の facing（壁から離れる向き）
//   壁のたいまつ: 統合版の torch_facing_direction = Java の facing の逆（壁のある側の方角）。床のたいまつは "top"（予想）
//   看板: 立て看板の rotation は ground_sign_direction とそのまま同じ数値。壁看板は facing_direction（6方向の系統）
// 予想で書いたもの（実機で確かめていない）: 床・天井の砥石、本棚の本の位置、床のたいまつ、ベッドの色（ブロックエンティティ側）、
//   ボタンの石・黒石など木以外の素材（オークで確認）。
// 確認のしかた: 統合版のフラットワールドで、原点から東西南北に伸ばした4本の腕を、外向きに歩きながら、進む方向を向いて置いた
//   （ドアは二重ドアを閉じた状態と開いた状態で）。Java の置き方は、ドアが「プレイヤーの向き」、金床が「プレイヤーの向きを時計回りに 90 度」、
//   棚が「プレイヤーの向きの逆（正面がプレイヤーを向く）」。
const CW = { north: 'east', east: 'south', south: 'west', west: 'north' };
const CCW = Object.fromEntries(Object.entries(CW).map(([k, v]) => [v, k]));
const OPPOSITE = { north: 'south', south: 'north', east: 'west', west: 'east' };
const TRAPDOOR_DIR = { east: 0, west: 1, south: 2, north: 3 }; // 統合版 trapdoor の direction（Java の facing →）
const TRAPDOOR_DIR_INV = Object.fromEntries(Object.entries(TRAPDOOR_DIR).map(([k, v]) => [v, k]));
// 「direction」(0=南, 1=西, 2=北, 3=東) の持ち方（砥石・彫り込み本棚・ベッド）。Java の facing → 統合版の direction
const DIR4 = { south: 0, west: 1, north: 2, east: 3 };
const DIR4_INV = Object.fromEntries(Object.entries(DIR4).map(([k, v]) => [v, k]));
const FACING_BLOCKS = new Set([ // 統合版の cardinal_direction が、Java の facing と同じ方角のブロック
  'minecraft:furnace', 'minecraft:blast_furnace', 'minecraft:smoker', 'minecraft:chest', 'minecraft:trapped_chest', 'minecraft:ender_chest',
  'minecraft:lectern', 'minecraft:campfire', 'minecraft:soul_campfire',
]);
const WALL_TORCHES = { 'minecraft:wall_torch': 'minecraft:torch', 'minecraft:soul_wall_torch': 'minecraft:soul_torch', 'minecraft:copper_wall_torch': 'minecraft:copper_torch' };
const STANDING_TORCHES = { 'minecraft:torch': 'minecraft:wall_torch', 'minecraft:soul_torch': 'minecraft:soul_wall_torch', 'minecraft:copper_torch': 'minecraft:copper_wall_torch' };
const SLOTS = [0, 1, 2, 3, 4, 5].map((i) => `slot_${i}_occupied`);
const axisName = (f) => (f === 'east' || f === 'west' ? 'east_west' : 'north_south');
// ビット表。ツタ（south=1, west=2, north=4, east=8）は予想（実機の見え方は合っていた）。グロウライケン・スカルクの脈（down=1, up=2, south=4, west=8, north=16, east=32）は、
// 確認用ワールドでの見え方（面ごとに1枚ずつ貼った）から決めた（スカルクの脈は、同じ作りだと予想）
const VINE_BITS = { south: 1, west: 2, north: 4, east: 8 };
const FACE_BITS = { down: 1, up: 2, south: 4, west: 8, north: 16, east: 32 };
const HORIZ = ['north', 'south', 'east', 'west'];
const OPPOSITE6 = { ...OPPOSITE, up: 'down', down: 'up' };
// 統合版のカタログ（全ブロック展示から作った）に無い、実機で確認したブロック。壁の旗は facing_direction（壁から離れる向き。6方向の表）
const EXTRA_BEDROCK_BLOCKS = { 'minecraft:wall_banner': { facing_direction: 0 } };
const ANVILS = new Set(['minecraft:anvil', 'minecraft:chipped_anvil', 'minecraft:damaged_anvil']);
const WALL_TO_B = { none: 'none', low: 'short', tall: 'tall' };
const WALL_TO_J = { none: 'none', short: 'low', tall: 'tall' };
const jbool = (b) => (b ? 'true' : 'false');

/** 同じ意味の真偽値プロパティ（名前だけが違う） */
const boolGroup = (j, b) => ({
  j: [j], b: [b],
  toB: (p) => ({ [b]: p[j] === 'true' }),
  toJ: (q) => ({ [j]: jbool(q[b]) }),
});

/** プロパティの系統。順に試し、使ったプロパティは後の系統から使えない */
const GROUPS = [
  { // 丸太・柱など
    j: ['axis'], b: ['pillar_axis'],
    toB: (p) => ({ pillar_axis: p.axis }),
    toJ: (q) => ({ axis: q.pillar_axis }),
  },
  { // 階段。Javaの shape（角の形）は統合版では隣のブロックから決まるので捨てる（統合版 → Java は straight）
    j: ['facing', 'half', 'shape'], b: ['weirdo_direction', 'upside_down_bit', 'minecraft:corner'],
    toB: (p) => ({ weirdo_direction: STAIR_DIR[p.facing], upside_down_bit: p.half === 'top', 'minecraft:corner': 'none' }),
    toJ: (q) => ({ facing: STAIR_DIR_INV[q.weirdo_direction], half: q.upside_down_bit ? 'top' : 'bottom', shape: 'straight' }),
    ok: (p) => p.facing in STAIR_DIR,
  },
  { // ドア。ちょうつがい（door_hinge_bit）は上半分だけが持つ（下半分は常に false）。Java の powered は統合版に無い（IGNORABLE）
    only: (n) => n.endsWith('_door'),
    j: ['facing', 'half', 'hinge'], b: ['minecraft:cardinal_direction', 'upper_block_bit', 'door_hinge_bit'],
    toB: (p) => ({ 'minecraft:cardinal_direction': CW[p.facing], upper_block_bit: p.half === 'upper', door_hinge_bit: p.half === 'upper' && p.hinge === 'right' }),
    toJ: (q) => ({ facing: CCW[q['minecraft:cardinal_direction']], half: q.upper_block_bit ? 'upper' : 'lower', hinge: q.door_hinge_bit ? 'right' : 'left' }),
    ok: (p) => p.facing in CW && (p.half === 'upper' || p.half === 'lower') && (p.hinge === 'left' || p.hinge === 'right'),
  },
  { // かまど系・チェスト・書見台・キャンプファイヤー: 統合版の向きは Java の facing と同じ方角（実機で確認）
    only: (n) => FACING_BLOCKS.has(n),
    j: ['facing'], b: ['minecraft:cardinal_direction'],
    toB: (p) => ({ 'minecraft:cardinal_direction': p.facing }),
    toJ: (q) => ({ facing: q['minecraft:cardinal_direction'] }),
    ok: (p) => p.facing in OPPOSITE,
  },
  { // キャンプファイヤー: 統合版は「消えている」（extinguished）。Java の signal_fire（干し草の煙）は統合版に無い（IGNORABLE）
    only: (n) => n === 'minecraft:campfire' || n === 'minecraft:soul_campfire',
    j: ['lit'], b: ['extinguished'],
    toB: (p) => ({ extinguished: p.lit !== 'true' }),
    toJ: (q) => ({ lit: q.extinguished ? 'false' : 'true' }),
  },
  { // 砥石。attachment: 床=standing、天井=hanging、壁=side（床だけ実機で確認。direction の表は本棚・ベッドと同じ）
    only: (n) => n === 'minecraft:grindstone',
    j: ['face', 'facing'], b: ['attachment', 'direction'],
    toB: (p) => ({ attachment: { floor: 'standing', ceiling: 'hanging', wall: 'side' }[p.face], direction: DIR4[p.facing] }),
    toJ: (q) => (['standing', 'hanging', 'side'].includes(q.attachment)
      ? { face: { standing: 'floor', hanging: 'ceiling', side: 'wall' }[q.attachment], facing: DIR4_INV[q.direction] } : { face: undefined }),
    ok: (p) => p.face in { floor: 1, ceiling: 1, wall: 1 } && p.facing in DIR4,
  },
  { // 彫り込み本棚。books_stored は、6つの棚(slot_0〜5)の入っている本をビットにした数（棚の対応は予想）
    only: (n) => n === 'minecraft:chiseled_bookshelf',
    j: ['facing', ...SLOTS], b: ['direction', 'books_stored'],
    toB: (p) => ({ direction: DIR4[p.facing], books_stored: SLOTS.reduce((s, k, i) => s + (p[k] === 'true' ? 1 << i : 0), 0) }),
    toJ: (q) => ({ facing: DIR4_INV[q.direction], ...Object.fromEntries(SLOTS.map((k, i) => [k, jbool((q.books_stored >> i) & 1)])) }),
    ok: (p) => p.facing in DIR4,
  },
  { // ベッド（色は、統合版ではブロックエンティティ側。ここでは持ち越さない）。facing は foot → head の向き
    only: (n) => n.endsWith('_bed'),
    j: ['facing', 'part'], b: ['direction', 'head_piece_bit'],
    toB: (p) => ({ direction: DIR4[p.facing], head_piece_bit: p.part === 'head' }),
    toJ: (q) => ({ facing: DIR4_INV[q.direction], part: q.head_piece_bit ? 'head' : 'foot' }),
    ok: (p) => p.facing in DIR4 && (p.part === 'head' || p.part === 'foot'),
  },
  { // ボタン。床=上向き(1)、天井=下向き(0)、壁=Java の facing（facing_direction の数値は6方向の表）。実機で（オークの）床・壁・天井を確認
    only: (n) => n.endsWith('_button'),
    j: ['face', 'facing', 'powered'], b: ['facing_direction', 'button_pressed_bit'],
    toB: (p) => ({ facing_direction: p.face === 'floor' ? 1 : p.face === 'ceiling' ? 0 : FD[p.facing], button_pressed_bit: p.powered === 'true' }),
    toJ: (q) => ({
      face: q.facing_direction === 1 ? 'floor' : q.facing_direction === 0 ? 'ceiling' : 'wall',
      facing: q.facing_direction >= 2 ? FD_INV[q.facing_direction] : 'north', powered: jbool(q.button_pressed_bit),
    }),
    ok: (p) => p.face in { floor: 1, ceiling: 1, wall: 1 } && p.facing in FD,
  },
  { // レバー。床・天井は、向きの軸だけ（up_/down_ + east_west / north_south）。壁は Java の facing（実機で床・壁・天井を確認）
    only: (n) => n === 'minecraft:lever',
    j: ['face', 'facing', 'powered'], b: ['lever_direction', 'open_bit'],
    toB: (p) => ({
      lever_direction: p.face === 'wall' ? p.facing : `${p.face === 'floor' ? 'up' : 'down'}_${axisName(p.facing)}`,
      open_bit: p.powered === 'true',
    }),
    toJ: (q) => {
      const m = /^(up|down)_(east_west|north_south)$/.exec(q.lever_direction);
      const wall = ['north', 'south', 'east', 'west'].includes(q.lever_direction);
      if (!m && !wall) return { face: undefined };
      return {
        face: wall ? 'wall' : m[1] === 'up' ? 'floor' : 'ceiling',
        facing: wall ? q.lever_direction : m[2] === 'east_west' ? 'east' : 'north', // 床・天井は、向きの正負を持たない
        powered: jbool(q.open_bit),
      };
    },
    ok: (p) => p.face in { floor: 1, ceiling: 1, wall: 1 } && p.facing in OPPOSITE,
  },
  { // 壁のたいまつ（wall_torch）。統合版の torch_facing_direction は、壁のある側の方角 = Java の facing の逆（実機で確認）
    only: (n) => n === 'minecraft:wall_torch' || n.endsWith('_wall_torch'),
    j: ['facing'], b: ['torch_facing_direction'],
    toB: (p) => ({ torch_facing_direction: OPPOSITE[p.facing] }),
    toJ: (q) => ({ facing: OPPOSITE[q.torch_facing_direction] }),
    ok: (p) => p.facing in OPPOSITE,
  },
  { // 天井から吊るす看板（実機: hanging=true。ground_sign_direction は rotation と同じ 0〜15 と予想。facing_direction は、向きから決める）
    only: (n) => n.endsWith('_hanging_sign') && !n.endsWith('_wall_hanging_sign'),
    j: ['attached', 'rotation'], b: ['attached_bit', 'ground_sign_direction', 'hanging', 'facing_direction'],
    toB: (p) => ({ attached_bit: p.attached === 'true', ground_sign_direction: Number(p.rotation), hanging: true, facing_direction: FD[['south', 'west', 'north', 'east'][((Number(p.rotation) + 2) >> 2) & 3]] }),
    toJ: (q) => (q.hanging === true
      ? { attached: jbool(q.attached_bit), rotation: String(q.ground_sign_direction) } : { attached: undefined }),
  },
  { // 壁に付ける吊り看板（実機: hanging=false。facing_direction は壁から離れる向きではなく、看板の面が向く向き = Java の facing と予想）
    only: (n) => n.endsWith('_wall_hanging_sign'),
    j: ['facing'], b: ['attached_bit', 'ground_sign_direction', 'hanging', 'facing_direction'],
    toB: (p) => ({ attached_bit: false, ground_sign_direction: 0, hanging: false, facing_direction: FD[p.facing] }),
    toJ: (q) => (q.hanging === false ? { facing: FD_INV[q.facing_direction] } : { facing: undefined }),
    ok: (p) => p.facing in FD,
  },
  { // 立てた旗（rotation は、看板と同じ 0〜15。実機で、立てた旗が ground_sign_direction を持つことを確認。向きの数値の対応は、看板と同じだと予想）
    only: (n) => n.endsWith('_banner') && !n.endsWith('_wall_banner'),
    j: ['rotation'], b: ['ground_sign_direction'],
    toB: (p) => ({ ground_sign_direction: Number(p.rotation) }),
    toJ: (q) => ({ rotation: String(q.ground_sign_direction) }),
  },
  { // 立て看板（rotation は、統合版の ground_sign_direction と同じ 0〜15。実機で確認）
    only: (n) => n.endsWith('_sign') && !n.endsWith('_wall_sign') && !n.endsWith('hanging_sign'),
    j: ['rotation'], b: ['ground_sign_direction'],
    toB: (p) => ({ ground_sign_direction: Number(p.rotation) }),
    toJ: (q) => ({ rotation: String(q.ground_sign_direction) }),
  },
  { // レッドストーンの粉。名前・つながり（none/side/up）・強さ（redstone_signal）が対応する
    only: (n) => n === 'minecraft:redstone_wire',
    j: ['east', 'north', 'south', 'west', 'power'], b: ['redstone_east', 'redstone_north', 'redstone_south', 'redstone_west', 'redstone_signal'],
    toB: (p) => ({ redstone_east: p.east, redstone_north: p.north, redstone_south: p.south, redstone_west: p.west, redstone_signal: Number(p.power) }),
    toJ: (q) => ({ east: q.redstone_east, north: q.redstone_north, south: q.redstone_south, west: q.redstone_west, power: String(q.redstone_signal) }),
  },
  { // 感圧板（押されたら 15）。重さで強さの変わる感圧板（power）は、強さをそのまま
    only: (n) => n.endsWith('_pressure_plate') && !n.endsWith('_weighted_pressure_plate'),
    j: ['powered'], b: ['redstone_signal'],
    toB: (p) => ({ redstone_signal: p.powered === 'true' ? 15 : 0 }),
    toJ: (q) => ({ powered: jbool(q.redstone_signal > 0) }),
  },
  {
    only: (n) => n.endsWith('_weighted_pressure_plate'),
    j: ['power'], b: ['redstone_signal'],
    toB: (p) => ({ redstone_signal: Number(p.power) }),
    toJ: (q) => ({ power: String(q.redstone_signal) }),
  },
  { // コンポスター（溜まった量 0〜8）
    only: (n) => n === 'minecraft:composter',
    j: ['level'], b: ['composter_fill_level'],
    toB: (p) => ({ composter_fill_level: Number(p.level) }),
    toJ: (q) => ({ level: String(q.composter_fill_level) }),
  },
  { // ハチの巣・ハチの巣箱（向きは砥石などと同じ表。予想）
    only: (n) => n === 'minecraft:beehive' || n === 'minecraft:bee_nest',
    j: ['facing', 'honey_level'], b: ['direction', 'honey_level'],
    toB: (p) => ({ direction: DIR4[p.facing], honey_level: Number(p.honey_level) }),
    toJ: (q) => ({ facing: DIR4_INV[q.direction], honey_level: String(q.honey_level) }),
    ok: (p) => p.facing in DIR4,
  },
  { // アメジストの芽・クラスター（向き 6方向をそのまま。予想）
    only: (n) => n.endsWith('_amethyst_bud') || n === 'minecraft:amethyst_cluster',
    j: ['facing'], b: ['minecraft:block_face'],
    toB: (p) => ({ 'minecraft:block_face': p.facing }),
    toJ: (q) => ({ facing: q['minecraft:block_face'] }),
  },
  { // ツタ。4方向をビットにする（上向きのツタは、統合版に無いので、側面が1つも無いものは変換しない。予想）
    only: (n) => n === 'minecraft:vine',
    j: ['north', 'east', 'south', 'west', 'up'], b: ['vine_direction_bits'],
    toB: (p) => ({ vine_direction_bits: HORIZ.reduce((s, k) => s + (p[k] === 'true' ? VINE_BITS[k] : 0), 0) }),
    toJ: (q) => ({ ...Object.fromEntries(HORIZ.map((k) => [k, jbool(q.vine_direction_bits & VINE_BITS[k])])), up: 'false' }),
    ok: (p) => HORIZ.some((k) => p[k] === 'true'),
  },
  { // グロウライケン・スカルクの脈。6面をビットにする（予想）
    only: (n) => n === 'minecraft:glow_lichen' || n === 'minecraft:sculk_vein',
    j: ['down', 'up', 'north', 'south', 'west', 'east'], b: ['multi_face_direction_bits'],
    toB: (p) => ({ multi_face_direction_bits: Object.keys(FACE_BITS).reduce((s, k) => s + (p[k] === 'true' ? FACE_BITS[k] : 0), 0) }),
    toJ: (q) => Object.fromEntries(Object.keys(FACE_BITS).map((k) => [k, jbool(q.multi_face_direction_bits & FACE_BITS[k])])),
  },
  { // 飾り壺（向きは砥石などと同じ表。予想。cracked は統合版に無い）
    only: (n) => n === 'minecraft:decorated_pot',
    j: ['facing'], b: ['direction'],
    toB: (p) => ({ direction: DIR4[p.facing] }),
    toJ: (q) => ({ facing: DIR4_INV[q.direction] }),
    ok: (p) => p.facing in DIR4,
  },
  { // 機織り機（向きは砥石などと同じ表。予想）
    only: (n) => n === 'minecraft:loom',
    j: ['facing'], b: ['direction'],
    toB: (p) => ({ direction: DIR4[p.facing] }),
    toJ: (q) => ({ facing: DIR4_INV[q.direction] }),
    ok: (p) => p.facing in DIR4,
  },
  { // 醸造台（瓶の有無。slot_0/1/2 が a/b/c）
    only: (n) => n === 'minecraft:brewing_stand',
    j: ['has_bottle_0', 'has_bottle_1', 'has_bottle_2'], b: ['brewing_stand_slot_a_bit', 'brewing_stand_slot_b_bit', 'brewing_stand_slot_c_bit'],
    toB: (p) => ({ brewing_stand_slot_a_bit: p.has_bottle_0 === 'true', brewing_stand_slot_b_bit: p.has_bottle_1 === 'true', brewing_stand_slot_c_bit: p.has_bottle_2 === 'true' }),
    toJ: (q) => ({ has_bottle_0: jbool(q.brewing_stand_slot_a_bit), has_bottle_1: jbool(q.brewing_stand_slot_b_bit), has_bottle_2: jbool(q.brewing_stand_slot_c_bit) }),
  },
  { // 金床（欠けた・壊れた金床も、統合版では別のブロック名で、プロパティは向きだけ）
    only: (n) => ANVILS.has(n),
    j: ['facing'], b: ['minecraft:cardinal_direction'],
    toB: (p) => ({ 'minecraft:cardinal_direction': OPPOSITE[p.facing] }),
    toJ: (q) => ({ facing: OPPOSITE[q['minecraft:cardinal_direction']] }),
    ok: (p) => p.facing in OPPOSITE,
  },
  { // 棚（shelf）。つながっていない棚（side_chain=unconnected）だけ。つながる棚の powered_shelf_type の値の意味は、未確認
    only: (n) => n.endsWith('_shelf'),
    j: ['facing', 'powered', 'side_chain'], b: ['minecraft:cardinal_direction', 'powered_bit', 'powered_shelf_type'],
    toB: (p) => ({ 'minecraft:cardinal_direction': p.facing, powered_bit: false, powered_shelf_type: 0 }),
    toJ: (q) => (q.powered_bit === false && q.powered_shelf_type === 0
      ? { facing: q['minecraft:cardinal_direction'], powered: 'false', side_chain: 'unconnected' }
      : { facing: undefined }), // 規則の範囲外（Java へは変換不能）
    ok: (p) => p.facing in OPPOSITE && p.powered === 'false' && p.side_chain === 'unconnected',
  },
  { // フェンスゲート（in_wall・open は、下の真偽値の系統で変換する。Java の powered は統合版に無い）
    only: (n) => n.endsWith('_fence_gate'),
    j: ['facing'], b: ['minecraft:cardinal_direction'],
    toB: (p) => ({ 'minecraft:cardinal_direction': OPPOSITE[p.facing] }),
    toJ: (q) => ({ facing: OPPOSITE[q['minecraft:cardinal_direction']] }),
    ok: (p) => p.facing in OPPOSITE,
  },
  { // トラップドア（銅・鉄のものも同じプロパティ）。Java の half（bottom/top）は upside_down_bit
    only: (n) => n.endsWith('_trapdoor'),
    j: ['facing', 'half'], b: ['direction', 'upside_down_bit'],
    toB: (p) => ({ direction: TRAPDOOR_DIR[p.facing], upside_down_bit: p.half === 'top' }),
    toJ: (q) => ({ facing: TRAPDOOR_DIR_INV[q.direction], half: q.upside_down_bit ? 'top' : 'bottom' }),
    ok: (p) => p.facing in TRAPDOOR_DIR && (p.half === 'bottom' || p.half === 'top'),
  },
  { // ピストン。水平は、統合版の facing_direction が Java の facing の逆（確認用ワールドで 180° 逆に見えた）。上下は、同じ値（実機の見え方で確認）
    only: (n) => n === 'minecraft:piston' || n === 'minecraft:sticky_piston',
    j: ['facing'], b: ['facing_direction'],
    toB: (p) => ({ facing_direction: FD[p.facing === 'up' || p.facing === 'down' ? p.facing : OPPOSITE[p.facing]] }),
    toJ: (q) => { const d = FD_INV[q.facing_direction]; return { facing: d === 'up' || d === 'down' ? d : OPPOSITE[d] }; },
    ok: (p) => p.facing in OPPOSITE6,
  },
  { // 6方向（ホッパー・樽など）
    j: ['facing'], b: ['facing_direction'],
    toB: (p) => ({ facing_direction: FD[p.facing] }),
    toJ: (q) => ({ facing: FD_INV[q.facing_direction] }),
    ok: (p) => p.facing in FD,
  },
  { // 4方向（かまど・金床・チェストなど）。cardinal_direction が「ブロックの正面」か「置いた人の向き（逆）」かを確認できていないため、
    // 既定では使わない（assumeCardinal を指定したときだけ「正面と同じ向き」とみなして変換する）
    optIn: 'cardinal',
    j: ['facing'], b: ['minecraft:cardinal_direction'],
    toB: (p) => ({ 'minecraft:cardinal_direction': p.facing }),
    toJ: (q) => ({ facing: q['minecraft:cardinal_direction'] }),
    ok: (p) => CARDINAL.has(p.facing),
  },
  { // 柵・板ガラス・鉄格子のつながり
    j: ['east', 'north', 'south', 'west'],
    b: ['minecraft:connection_east', 'minecraft:connection_north', 'minecraft:connection_south', 'minecraft:connection_west'],
    toB: (p) => ({
      'minecraft:connection_east': p.east === 'true', 'minecraft:connection_north': p.north === 'true',
      'minecraft:connection_south': p.south === 'true', 'minecraft:connection_west': p.west === 'true',
    }),
    toJ: (q) => ({
      east: jbool(q['minecraft:connection_east']), north: jbool(q['minecraft:connection_north']),
      south: jbool(q['minecraft:connection_south']), west: jbool(q['minecraft:connection_west']),
    }),
  },
  { // 壁
    j: ['east', 'north', 'south', 'west', 'up'],
    b: ['wall_connection_type_east', 'wall_connection_type_north', 'wall_connection_type_south', 'wall_connection_type_west', 'wall_post_bit'],
    toB: (p) => ({
      wall_connection_type_east: WALL_TO_B[p.east], wall_connection_type_north: WALL_TO_B[p.north],
      wall_connection_type_south: WALL_TO_B[p.south], wall_connection_type_west: WALL_TO_B[p.west],
      wall_post_bit: p.up === 'true',
    }),
    toJ: (q) => ({
      east: WALL_TO_J[q.wall_connection_type_east], north: WALL_TO_J[q.wall_connection_type_north],
      south: WALL_TO_J[q.wall_connection_type_south], west: WALL_TO_J[q.wall_connection_type_west],
      up: jbool(q.wall_post_bit),
    }),
    ok: (p) => ['east', 'north', 'south', 'west'].every((k) => p[k] in WALL_TO_B),
  },
  { // 液体の深さ
    j: ['level'], b: ['liquid_depth'],
    toB: (p) => ({ liquid_depth: Number(p.level) }),
    toJ: (q) => ({ level: String(q.liquid_depth) }),
  },
  { // 背の高い植物の上下
    j: ['half'], b: ['upper_block_bit'],
    toB: (p) => ({ upper_block_bit: p.half === 'upper' }),
    toJ: (q) => ({ half: q.upper_block_bit ? 'upper' : 'lower' }),
    ok: (p) => p.half === 'upper' || p.half === 'lower',
  },
  { // ホッパーの有効・無効（統合版 toggle_bit は「無効」のとき true）
    j: ['enabled'], b: ['toggle_bit'],
    toB: (p) => ({ toggle_bit: p.enabled !== 'true' }),
    toJ: (q) => ({ enabled: jbool(!q.toggle_bit) }),
  },
  { // ろうそくの数（Javaは1〜4、統合版は0〜3）
    j: ['candles'], b: ['candles'],
    toB: (p) => ({ candles: Number(p.candles) - 1 }),
    toJ: (q) => ({ candles: String(q.candles + 1) }),
  },
  { // 葉。Java の distance は統合版に無い。復元するときは、すぐ枯れないよう 1 を入れる（隣の更新でゲームが直す）
    j: ['persistent'], b: ['persistent_bit'],
    toB: (p) => ({ persistent_bit: p.persistent === 'true' }),
    toJ: (q) => (q.persistent_bit ? { persistent: 'true' } : { persistent: 'false', distance: '1' }),
  },
  boolGroup('occupied', 'occupied_bit'),
  boolGroup('open', 'open_bit'),
  boolGroup('powered', 'powered_bit'),
  boolGroup('triggered', 'triggered_bit'),
  boolGroup('conditional', 'conditional_bit'),
  boolGroup('in_wall', 'in_wall_bit'),
  boolGroup('attached', 'attached_bit'),
  boolGroup('lit', 'lit'),
  boolGroup('hanging', 'hanging'),
  { j: ['age'], b: ['age'], toB: (p) => ({ age: Number(p.age) }), toJ: (q) => ({ age: String(q.age) }) },
  { j: ['bites'], b: ['bite_counter'], toB: (p) => ({ bite_counter: Number(p.bites) }), toJ: (q) => ({ bites: String(q.bite_counter) }) },
];

/** 変換で捨ててよい Java 側のプロパティ（統合版には無く、ゲームが計算し直すもの）: ブロック名の判定 → プロパティ名 */
const IGNORABLE = [
  [(n) => n.endsWith('_leaves'), ['distance']],
  [(n) => ['minecraft:grass_block', 'minecraft:podzol', 'minecraft:mycelium'].includes(n), ['snowy']],
  [(n) => n.endsWith('_door') || n.endsWith('_trapdoor') || n.endsWith('_fence_gate'), ['powered']], // 統合版のドア・トラップドア・ゲートには powered が無い（開閉は open_bit）
  [(n) => n === 'minecraft:campfire' || n === 'minecraft:soul_campfire', ['signal_fire']], // 統合版に無い（干し草の上の煙）
  [(n) => n === 'minecraft:lectern', ['has_book']], // 本は、統合版ではブロックエンティティ側
  [(n) => n.endsWith('shulker_box'), ['facing']], // 統合版のシュルカーボックスは、向きをブロックエンティティ側に持つ
  [(n) => n === 'minecraft:decorated_pot', ['cracked']], // 統合版に無い
  [(n) => n === 'minecraft:note_block', ['instrument', 'note', 'powered']], // 統合版の音符ブロックはプロパティを持たない（音は、ブロックエンティティ側）
];

/** 統合版で、別のブロックになる「点灯」版（Java は lit プロパティ） */
const LIT_BLOCKS = ['furnace', 'blast_furnace', 'smoker', 'redstone_ore', 'deepslate_redstone_ore', 'redstone_lamp'];

const BEDROCK_ALIASES = { 'minecraft:flowing_water': 'minecraft:water', 'minecraft:flowing_lava': 'minecraft:lava' };

function createConverter(opts = {}) {
  const bedrock = opts.bedrock || load('bedrock-blocks.json');
  const javaCatalog = (opts.java || load('java-blocks.json')).blocks;
  const renames = opts.names || load('block-names.json');
  const defaults = { ...bedrock.blocks, ...EXTRA_BEDROCK_BLOCKS };
  const version = bedrock.stateVersion;
  const toB = new Map(Object.entries(renames).filter(([k]) => !k.startsWith('_')));
  const toJ = new Map([...toB].map(([j, b]) => [b, j]));

  const javaIgnorable = (name) => new Set(IGNORABLE.filter(([f]) => f(name)).flatMap(([, ks]) => ks));

  /** Java版の名前（と state）→ 統合版のブロック名。変換先が無ければ null */
  function bedrockName(name, props) {
    let n = toB.get(name) || name;
    if (name.endsWith('_bed')) n = 'minecraft:bed'; // 色は、統合版ではブロックエンティティ側
    if (/^minecraft:[a-z_]+_wall_hanging_sign$/.test(name)) n = name.replace('_wall_hanging_sign', '_hanging_sign'); // 天井用と壁用は、統合版では同じブロック名で、hanging で分ける
    if (/^minecraft:[a-z_]+_wall_banner$/.test(name)) n = 'minecraft:wall_banner'; // 旗の色と柄は、統合版ではブロックエンティティ側
    else if (/^minecraft:[a-z_]+_banner$/.test(name)) n = 'minecraft:standing_banner';
    if (WALL_TORCHES[name]) n = WALL_TORCHES[name];
    if (name.endsWith('_slab') && props.type === 'double') n = n.replace(/_slab$/, '_double_slab');
    const base = name.replace(/^minecraft:/, '');
    if (LIT_BLOCKS.includes(base) && props.lit === 'true' && defaults[`minecraft:lit_${base}`]) n = `minecraft:lit_${base}`;
    return defaults[n] ? n : null;
  }

  function javaToBedrock(javaState) {
    const { name, props } = parseJava(javaState);
    const left = { ...props };
    const take = (k) => { const v = left[k]; delete left[k]; return v; };
    let water = false;
    if (left.waterlogged !== undefined) water = take('waterlogged') === 'true';

    // 名前が特別なもの
    let bname;
    let state;
    if (name === 'minecraft:snow') { // 雪（積雪の層数）
      bname = 'minecraft:snow_layer';
      state = { ...defaults[bname], height: Number(take('layers')) - 1 };
    } else if (name === 'minecraft:light') { // 光源ブロック
      bname = `minecraft:light_block_${take('level')}`;
      state = { ...(defaults[bname] || {}) };
      if (!defaults[bname]) return { ok: false, reason: `統合版に ${bname} がありません` };
    } else {
      bname = bedrockName(name, props);
      if (!bname) return { ok: false, reason: `統合版に対応するブロックがありません: ${name}` };
      state = { ...defaults[bname] };
      if (name.endsWith('_slab')) {
        const type = take('type');
        if (type !== 'double') state['minecraft:vertical_half'] = type; // bottom / top
      }
      if (LIT_BLOCKS.includes(name.replace(/^minecraft:/, '')) && !('lit' in state)) take('lit'); // 点灯は別のブロック名（lit_…）で表す
      if ((name === 'minecraft:piston' || name === 'minecraft:sticky_piston') && left.extended === 'false') take('extended'); // 伸びた状態は、別のブロック（腕）が要るので変換しない
      if (STANDING_TORCHES[name] && 'torch_facing_direction' in state) state.torch_facing_direction = 'top'; // 立っているたいまつ（予想）
      if (name === 'minecraft:chest' || name === 'minecraft:trapped_chest') take('type'); // 大きいチェストの左右は、ブロックエンティティ側の情報
      for (const k of javaIgnorable(name)) delete left[k];

      for (const g of GROUPS) {
        if (g.optIn === 'cardinal' && !opts.assumeCardinal) continue;
        if (g.only && !g.only(name)) continue;
        if (!g.j.every((k) => k in left) || !g.b.every((k) => k in state)) continue;
        if (g.ok && !g.ok(left)) continue;
        Object.assign(state, g.toB(left));
        for (const k of g.j) delete left[k];
      }
    }
    const rest = Object.keys(left);
    if (rest.length) return { ok: false, reason: `${name} の変換規則がありません（プロパティ: ${rest.join(', ')}）` };
    return { ok: true, state: formatBedrock(bname, state, version), water };
  }

  /** 統合版の state（と、同じセルの2枚目の層が水か）→ Java版の state */
  function bedrockToJava(bedrockState, ctx = {}) {
    const parsed = parseBedrock(bedrockState);
    if (!parsed) return { ok: false, reason: `読めないブロックステートです: ${bedrockState}` };
    let { name } = parsed;
    const q = { ...parsed.props };
    let jname;
    const extra = {};
    name = BEDROCK_ALIASES[name] || name;

    const light = /^minecraft:light_block_(\d+)$/.exec(name);
    if (name === 'minecraft:snow_layer') {
      jname = 'minecraft:snow';
      extra.layers = String(q.height + 1);
      delete q.height; delete q.covered_bit;
    } else if (light) {
      jname = 'minecraft:light';
      extra.level = light[1];
    } else {
      let b = name;
      const dbl = /^(.*)_double_slab$/.exec(b);
      if (dbl) { b = `${dbl[1]}_slab`; extra.type = 'double'; delete q['minecraft:vertical_half']; }
      jname = toJ.get(b) || b;
      if (jname === 'minecraft:bed') jname = 'minecraft:red_bed'; // 色は、ブロックエンティティ側にあるので、ここでは分からない
      if (/_hanging_sign$/.test(jname) && q.hanging === false) jname = jname.replace(/_hanging_sign$/, '_wall_hanging_sign'); // 壁に付ける吊り看板
      if (jname === 'minecraft:standing_banner') jname = 'minecraft:white_banner'; // 旗の色も、ブロックエンティティ側（チャンクの変換で、色に直す）
      if (jname === 'minecraft:wall_banner') jname = 'minecraft:white_wall_banner';
      if (STANDING_TORCHES[jname]) {
        if (q.torch_facing_direction === 'top' || q.torch_facing_direction === 'unknown') delete q.torch_facing_direction;
        else jname = STANDING_TORCHES[jname];
      }
      const lit = /^minecraft:lit_(.*)$/.exec(jname);
      if (lit && LIT_BLOCKS.includes(lit[1])) { jname = `minecraft:${lit[1]}`; extra.lit = 'true'; }
      else if (LIT_BLOCKS.includes(jname.replace(/^minecraft:/, ''))) extra.lit = 'false';
      if (!javaCatalog[jname]) return { ok: false, reason: `Java版に対応するブロックがありません: ${name}` };
      if (jname.endsWith('_slab') && !dbl && 'minecraft:vertical_half' in q) {
        extra.type = q['minecraft:vertical_half'];
        delete q['minecraft:vertical_half'];
      }
      // 統合版側で、このブロックが持つプロパティ（既定の状態）に対して系統を当てる
      for (const g of GROUPS) {
        if (g.optIn === 'cardinal' && !opts.assumeCardinal) continue;
        if (g.only && !g.only(jname)) continue;
        if (!g.b.every((k) => k in q)) continue;
        const out = g.toJ(q);
        if (Object.values(out).some((v) => v === undefined || v === 'undefined')) continue; // 値の対応が無い（規則の範囲外）
        Object.assign(extra, out);
        for (const k of g.b) delete q[k];
      }
    }
    // 変換されなかった統合版のプロパティは、既定値のままなら捨てる。違う値なら変換不能
    const own = defaults[name] || {};
    const rest = Object.keys(q).filter((k) => q[k] !== own[k]);
    if (rest.length) return { ok: false, reason: `${name} の変換規則がありません（プロパティ: ${rest.join(', ')}）` };

    const known = javaProps(jname);
    for (const k of Object.keys(extra)) if (!(k in known)) delete extra[k]; // このJavaブロックに無いプロパティは書かない
    if ('waterlogged' in known) extra.waterlogged = ctx.water ? 'true' : 'false';
    return { ok: true, state: formatJava(jname, extra) };
  }

  function javaProps(jname) { return javaCatalog[jname] || {}; }

  const cacheB = new Map();
  const cacheJ = new Map();
  return {
    stateVersion: version,
    /** 統合版の、プロパティを既定値にしたブロックの状態文字列（空気・水など） */
    bedrockPlain(name, props = {}) {
      return formatBedrock(name, { ...(defaults[name] || {}), ...props }, version);
    },
    toBedrock(s) {
      if (!cacheB.has(s)) cacheB.set(s, javaToBedrock(s));
      return cacheB.get(s);
    },
    toJava(s, water) {
      const key = water ? `~${s}` : s;
      if (!cacheJ.has(key)) cacheJ.set(key, bedrockToJava(s, { water }));
      return cacheJ.get(key);
    },
  };
}

module.exports = { createConverter };
