'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const nbt = require('../src/nbt');
const snbt = require('../src/snbt');
const L = require('../src/leveldb');
const bc = require('../src/bedrock-chunk');
const { exportWorld, importWorld, validateText, verify } = require('../src/world');
const { snapshot } = require('./helpers');

const T = nbt.tag;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'world-text-be-'));
const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };
const le = (map) => nbt.serialize(nbt.compound(map), '', { le: true });
const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };

// ---------------------------------------------------------------- LevelDB

test('leveldb: CRC32C・Snappyの既知ベクタ', () => {
  assert.strictEqual(L.crc32c(Buffer.from('123456789')), 0xe3069283);
  assert.strictEqual(L.snappyDecompress(Buffer.from([0x0a, 0x00, 0x61, 0x22, 0x01, 0x00])).toString(), 'aaaaaaaaaa');
});

test('leveldb: 書いて読むと同じ（圧縮あり/なし、複数ブロック）', () => {
  const entries = [];
  for (let i = 0; i < 3000; i++) {
    entries.push({ key: Buffer.from(`key_${String(i * 7919 % 3000).padStart(5, '0')}`), value: Buffer.alloc(i % 50 + 1, i % 251) });
  }
  entries.push({ key: Buffer.from([0, 0, 0, 0, 0xff, 0xff]), value: Buffer.alloc(0) });
  for (const compress of [true, false]) {
    const dir = tmp();
    L.writeDb(path.join(dir, 'db'), entries, { compress });
    const back = L.readDb(path.join(dir, 'db'));
    const sorted = [...entries].sort((a, b) => Buffer.compare(a.key, b.key));
    assert.strictEqual(back.length, sorted.length);
    back.forEach((e, i) => { assert.ok(e.key.equals(sorted[i].key)); assert.ok(e.value.equals(sorted[i].value)); });
    const size = fs.statSync(path.join(dir, 'db', '000003.ldb')).size;
    if (compress) assert.ok(size < 60000, `圧縮されていない? ${size}`);
  }
  assert.throws(() => L.writeDb(path.join(tmp(), 'db'), [entries[0], entries[0]]), /重複/);
});

test('leveldb: ログ(.log)の書き込みバッチと、分割レコード・削除を読める', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'db'));
  const put = (k, v) => Buffer.concat([Buffer.from([1]), L._internals.varint(k.length), k, L._internals.varint(v.length), v]);
  const del = (k) => Buffer.concat([Buffer.from([0]), L._internals.varint(k.length), k]);
  const batch = (seq, ops) => { const h = Buffer.alloc(12); h.writeUInt32LE(seq, 0); h.writeUInt32LE(ops.length, 8); return Buffer.concat([h, ...ops]); };
  const frag = (type, data) => { const h = Buffer.alloc(7); h.writeUInt16LE(data.length, 4); h[6] = type; return Buffer.concat([h, data]); };
  const b1 = batch(1, [put(Buffer.from('a'), Buffer.from('1')), put(Buffer.from('b'), Buffer.from('2')), put(Buffer.from('c'), Buffer.from('3'))]);
  const b2 = batch(10, [put(Buffer.from('a'), Buffer.from('new')), del(Buffer.from('b'))]);
  const half = Math.floor(b2.length / 2);
  fs.writeFileSync(path.join(dir, 'db', '000004.log'), Buffer.concat([frag(1, b1), frag(2, b2.subarray(0, half)), frag(4, b2.subarray(half))]));
  // 空のテーブルを持つMANIFEST(ログ番号4)
  const edit = Buffer.concat([L._internals.varint(2), L._internals.varint(4)]);
  fs.writeFileSync(path.join(dir, 'db', 'MANIFEST-000002'), L._internals.logRecord(edit));
  fs.writeFileSync(path.join(dir, 'db', 'CURRENT'), 'MANIFEST-000002\n');
  const got = L.readDb(path.join(dir, 'db')).map((e) => `${e.key}=${e.value}`);
  assert.deepStrictEqual(got, ['a=new', 'c=3']);
});

// ---------------------------------------------------------------- ブロックステート文字列

test('bedrock: ブロックステート文字列の往復（型・クォート・フォールバック）', () => {
  const cases = [
    'minecraft:air@18168865',
    'minecraft:stone',
    'minecraft:deepslate[pillar_axis="y"]@18153473',
    'minecraft:stairs[upside_down_bit=true,weirdo_direction=3,x="a,b]\\"c"]@1',
    'minecraft:water[liquid_depth=-1]',
  ];
  for (const s of cases) assert.strictEqual(bc.stateToString(bc.stringToState(s)), s);
  // 想定外の型(long)は完全なSNBTにフォールバックして、情報が落ちない
  const odd = new Map([['name', T('string', 'a:b')], ['states', nbt.compound(new Map([['k', T('long', 5n)]]))], ['extra', T('int', 1)]]);
  const s = bc.stateToString(odd);
  assert.ok(s.startsWith('{'));
  assert.strictEqual(snbt.stringify(nbt.compound(bc.stringToState(s))), snbt.stringify(nbt.compound(odd)));
  assert.throws(() => bc.stringToState('minecraft:stone[a=b]'), /値が不正/);
});

// ---------------------------------------------------------------- 実機のデータ断片（回帰）

const samples = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'bedrock-samples.json'), 'utf8'));
const H = (k) => Buffer.from(samples[k].hex, 'hex');

test('bedrock: 実機のサブチャンクを読み、書き戻しても内容が変わらない', () => {
  for (const k of ['subchunk_4bit', 'subchunk_two_storages', 'subchunk_bits0']) {
    const t1 = bc.subChunkToText(H(k), samples[k].sub);
    const bytes = bc.subChunkFromText(JSON.parse(JSON.stringify(t1)));
    const t2 = bc.subChunkToText(bytes, samples[k].sub);
    assert.deepStrictEqual(t2, t1, k);
  }
  const four = bc.subChunkToText(H('subchunk_4bit'), samples.subchunk_4bit.sub);
  assert.strictEqual(four.format, 9);
  assert.strictEqual(four.storages.length, 1);
  const palSize = Object.keys(four.storages[0].palette).length;
  assert.ok(palSize >= 5 && palSize <= 16, `4bitのパレットは5〜16個のはず: ${palSize}`);
  assert.strictEqual(four.storages[0].layers.length, 16);
  const zero = bc.subChunkToText(H('subchunk_bits0'), samples.subchunk_bits0.sub);
  assert.strictEqual(zero.storages[0].layers, undefined); // 全部同じブロックは palette だけ
  assert.strictEqual(bc.subChunkToText(H('subchunk_two_storages'), samples.subchunk_two_storages.sub).storages.length, 2);
});

test('bedrock: 実機のData3D（高さマップとバイオーム）の往復', () => {
  const t1 = bc.data3dToText(H('data3d'));
  assert.strictEqual(t1.storages.length, 24);
  const t2 = bc.data3dToText(bc.data3dFromText(JSON.parse(JSON.stringify(t1))));
  assert.deepStrictEqual(t2, t1);
  // 実機はバイオームが全部同じ層を「flags=1 + ID」、直前と同じ層を 0xFF で持つ。書き戻しも同じ形になる
  assert.deepStrictEqual(bc.data3dFromText(t1), H('data3d'));
});

test('bedrock: 実機のブロックエンティティはNBTとして往復できる', () => {
  const list = bc.nbtSequence(H('block_entity'));
  assert.ok(list && list.length >= 1);
});

// ---------------------------------------------------------------- 合成ワールド

const state = (name, states, version = 18168865) => new Map([
  ['name', T('string', name)],
  ['states', nbt.compound(new Map(Object.entries(states || {}).map(([k, v]) => [k, typeof v === 'boolean' ? T('byte', v ? 1 : 0) : typeof v === 'number' ? T('int', v) : T('string', v)])))],
  ['version', T('int', version)],
]);

/** テスト側の実装でサブチャンクを書く（本体のパックとは別に、1個ずつ組み立てる） */
function encodeStorage(palette, indices) {
  if (palette.length === 1) return Buffer.concat([Buffer.from([0]), le(palette[0])]);
  const bits = [1, 2, 3, 4, 5, 6, 8, 16].find((b) => (1 << b) >= palette.length);
  const per = Math.floor(32 / bits);
  const words = Buffer.alloc(Math.ceil(4096 / per) * 4);
  for (let i = 0; i < 4096; i++) {
    const at = Math.floor(i / per) * 4;
    words.writeUInt32LE((words.readUInt32LE(at) + indices[i] * 2 ** ((i % per) * bits)) >>> 0, at);
  }
  return Buffer.concat([Buffer.from([bits << 1]), words, i32(palette.length), ...palette.map(le)]);
}

function subchunk(version, y, storages) {
  const head = version === 1 ? [1] : version === 8 ? [8, storages.length] : [9, storages.length, y & 0xff];
  return Buffer.concat([Buffer.from(head), ...storages.map(([p, i]) => encodeStorage(p, i))]);
}

function noisy(n, seed) {
  let s = seed;
  return Uint16Array.from({ length: 4096 }, () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor((s / 2 ** 32) ** 2 * n); });
}

const ckey = (x, z, tag, sub, dim) => Buffer.concat([i32(x), i32(z), dim ? i32(dim) : Buffer.alloc(0), Buffer.from([tag]), sub === undefined ? Buffer.alloc(0) : Buffer.from([sub & 0xff])]);
const digp = (x, z) => Buffer.concat([Buffer.from('digp'), i32(x), i32(z)]);

function data3d(storages) {
  const hm = Buffer.alloc(512);
  for (let i = 0; i < 256; i++) hm.writeUInt16LE(60 + (i % 7 === 0 ? 3 : 0), i * 2);
  return Buffer.concat([hm, ...storages]);
}
const bioSingle = (id) => Buffer.concat([Buffer.from([1]), i32(id)]);

function buildBedrockWorld(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const names20 = Array.from({ length: 20 }, (_, i) => (i === 0 ? state('minecraft:air') : state(`test:b${i}`, { facing: ['n', 's'][i % 2], lit: i % 3 === 0, level: i })));
  const names300 = Array.from({ length: 300 }, (_, i) => state(`test:many_${i}`));
  const water = [state('minecraft:air'), state('minecraft:water', { liquid_depth: 0 })];
  const stone = state('minecraft:stone', { stone_type: 'stone' });
  const bioIds = [1, 24, 7];
  const bio3 = Buffer.concat([Buffer.from([(2 << 1) | 1]), (() => {
    const w = Buffer.alloc(Math.ceil(4096 / 16) * 4);
    for (let i = 0; i < 4096; i++) { const at = Math.floor(i / 16) * 4; w.writeUInt32LE((w.readUInt32LE(at) + (i % 3) * 2 ** ((i % 16) * 2)) >>> 0, at); }
    return w;
  })(), i32(3), ...bioIds.map(i32)]);

  const chest = new Map([['id', T('string', 'Chest')], ['x', T('int', 3)], ['y', T('int', 5)], ['z', T('int', 4)],
    ['Items', T('list', { type: 'compound', items: [new Map([['Name', T('string', 'minecraft:diamond')], ['Count', T('byte', 3)]])] })]]);
  const idA = Buffer.from('0000000b00000004', 'hex');
  const idB = Buffer.from('0000000b00000007', 'hex');
  const idC = Buffer.from('0000000b00000009', 'hex');
  const actor = (id) => new Map([['identifier', T('string', 'minecraft:cow')], ['UniqueID', T('long', id)], ['Pos', T('list', { type: 'float', items: [1.5, 64, -2.25] })]]);

  const entries = [
    // オーバーワールド (0,0)
    { key: ckey(0, 0, 44), value: Buffer.from([40]) },
    { key: ckey(0, 0, 54), value: i32(2) },
    { key: ckey(0, 0, 47, 0), value: subchunk(9, 0, [[names20, noisy(20, 1)]]) },
    { key: ckey(0, 0, 47, 1), value: subchunk(9, 1, [[[stone], new Uint16Array(4096)]]) },
    { key: ckey(0, 0, 47, -1), value: subchunk(9, -1, [[[state('minecraft:air'), stone], noisy(2, 5)], [water, noisy(2, 6)]]) },
    { key: ckey(0, 0, 47, 2), value: subchunk(8, 2, [[names300, noisy(300, 9)]]) },
    { key: ckey(0, 0, 47, 3), value: subchunk(1, 3, [[[state('minecraft:air'), stone], noisy(2, 11)]]) },
    { key: ckey(0, 0, 43), value: data3d([bioSingle(1), Buffer.from([0xff]), bio3]) },
    { key: ckey(0, 0, 49), value: le(chest) },
    { key: ckey(0, 0, 63), value: Buffer.from('0d04b7489a446af0', 'hex') },
    { key: digp(0, 0), value: idA },
    // (1,0): 同じエンティティAを参照 + 実体のないB
    { key: ckey(1, 0, 54), value: i32(2) },
    { key: ckey(1, 0, 47, 0), value: subchunk(9, 0, [[[stone], new Uint16Array(4096)]]) },
    { key: digp(1, 0), value: Buffer.concat([idA, idB]) },
    // エンティティだけのチャンク(5,5)と、どこからも参照されないエンティティC
    { key: digp(5, 5), value: idA },
    { key: Buffer.concat([Buffer.from('actorprefix'), idA]), value: le(actor(-47244640252n)) },
    { key: Buffer.concat([Buffer.from('actorprefix'), idC]), value: le(actor(-47244640247n)) },
    // ネザー(dim 1)
    { key: ckey(3, 3, 54, undefined, 1), value: i32(2) },
    { key: ckey(3, 3, 47, 0, 1), value: subchunk(9, 0, [[[state('minecraft:netherrack'), state('minecraft:lava', { liquid_depth: 0 })], noisy(2, 3)]]) },
    // チャンク以外のキー
    { key: Buffer.from('map_-123'), value: le(new Map([['mapId', T('long', -123n)], ['colors', T('byteArray', Int8Array.from({ length: 64 }, (_, i) => i - 20))]])) },
    { key: Buffer.from('BiomeData'), value: le(new Map([['list', T('list', { type: 'compound', items: [new Map([['id', T('short', 1)]])] })]])) },
    { key: Buffer.from('opaque_thing'), value: Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]) },
    { key: Buffer.from('~local_player'), value: le(new Map([['Pos', T('list', { type: 'float', items: [1, 2, 3] })]])) },
    { key: Buffer.from('player_server_abcd'), value: le(new Map([['Health', T('float', 20)]])) },
  ];
  L.writeDb(path.join(dir, 'db'), entries);

  const level = nbt.serialize(nbt.compound(new Map([['LevelName', T('string', 'テスト')], ['StorageVersion', T('int', 10)], ['LastPlayed', T('long', 1700000000n)]])), '', { le: true });
  const head = Buffer.alloc(8);
  head.writeInt32LE(10, 0);
  head.writeInt32LE(level.length, 4);
  fs.writeFileSync(path.join(dir, 'level.dat'), Buffer.concat([head, level]));
  fs.writeFileSync(path.join(dir, 'levelname.txt'), 'テスト');
  fs.writeFileSync(path.join(dir, 'world_behavior_packs.json'), '[]');
  return { names20, noisy20: noisy(20, 1) };
}

test('bedrock: ワールド → テキスト の内容', () => {
  const dir = tmp();
  const { names20, noisy20 } = buildBedrockWorld(path.join(dir, 'world'));
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text')));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'text/world.json'), 'utf8'));
  assert.strictEqual(meta.edition, 'bedrock');
  assert.deepStrictEqual(meta.dimensions, ['minecraft:overworld', 'minecraft:the_nether']);
  assert.strictEqual(meta.levelDat.storageVersion, 10);

  const c = JSON.parse(fs.readFileSync(path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json'), 'utf8'));
  assert.deepStrictEqual(c.chunk, [0, 0]);
  assert.strictEqual(c.chunkVersion, 40);
  assert.strictEqual(c.finalized, 2);
  assert.deepStrictEqual(c.sections.map((s) => [s.y, s.format, s.storages.length]), [[-1, 9, 2], [0, 9, 1], [1, 9, 1], [2, 8, 1], [3, 1, 1]]);
  assert.deepStrictEqual(c.extra, { 63: '0d04b7489a446af0' });
  assert.deepStrictEqual(c.blockEntities[0].pos, [3, 5, 4]);
  assert.match(c.blockEntities[0].nbt, /^\{Items:\[\{Count:3b,Name:"minecraft:diamond"\}\],id:"Chest"\}$/);
  assert.strictEqual(c.biomes.storages[1], 'same');
  assert.strictEqual(Object.keys(c.biomes.storages[2].palette).length, 3);
  assert.deepStrictEqual(c.entities.map((e) => e.id), ['0000000b00000004']);

  // ブロックが元データと一致（独立に作った配列と比べる）。idx = x*256 + z*16 + y
  const sec0 = c.sections.find((s) => s.y === 0).storages[0];
  const pal = Object.keys(sec0.palette).sort((a, b) => a - b).map((k) => sec0.palette[k]);
  const rle = require('../src/rle');
  const rows = sec0.layers.map((l) => rle.decode(l, 256, pal.length, 't'));
  const expectNames = Array.from(noisy20, (i) => bc.stateToString(names20[i]));
  for (let x = 0; x < 16; x += 3) for (let z = 0; z < 16; z += 5) for (let y = 0; y < 16; y += 4) {
    assert.strictEqual(pal[rows[y][z * 16 + x]], expectNames[x * 256 + z * 16 + y], `${x},${y},${z}`);
  }
  // 共有エンティティ・実体のないエンティティ・エンティティだけのチャンク
  const c10 = JSON.parse(fs.readFileSync(path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.1.0.json'), 'utf8'));
  assert.deepStrictEqual(c10.entities.map((e) => [e.id, e.nbt !== undefined]), [['0000000b00000004', true], ['0000000b00000007', false]]);
  const only = JSON.parse(fs.readFileSync(path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.5.5.json'), 'utf8'));
  assert.strictEqual(only.sections, undefined);
  assert.strictEqual(only.entities.length, 1);
  // misc: プレイヤーは出ない。参照されないアクターとNBTでない値は残る
  const misc = fs.readdirSync(path.join(dir, 'text/misc'));
  assert.ok(misc.includes('map_-123.json') && misc.includes('BiomeData.json') && misc.includes('opaque_thing.json'));
  assert.ok(!misc.some((n) => n.includes('local_player') || n.includes('player_server')));
  assert.ok(misc.some((n) => n.startsWith('actorprefix')));
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'text/misc/opaque_thing.json'), 'utf8')).base64);
  assert.ok(fs.existsSync(path.join(dir, 'text/files/levelname.txt')));
  assert.ok(!fs.readFileSync(path.join(dir, 'text/level.snbt'), 'utf8').includes('Player'));
});

test('bedrock: 往復（ワールド→テキスト→ワールド→テキスト）が一致し、verify/validateも通る', () => {
  const dir = tmp();
  buildBedrockWorld(path.join(dir, 'world'));
  quiet(() => {
    exportWorld(path.join(dir, 'world'), path.join(dir, 'text1'));
    importWorld(path.join(dir, 'text1'), path.join(dir, 'restored'));
    importWorld(path.join(dir, 'text1'), path.join(dir, 'restored-plain'), { compress: false });
    exportWorld(path.join(dir, 'restored'), path.join(dir, 'text2'));
  });
  assert.deepStrictEqual(snapshot(path.join(dir, 'text1')), snapshot(path.join(dir, 'text2')));
  assert.deepStrictEqual(verify(path.join(dir, 'world'), path.join(dir, 'text1')), []);
  assert.deepStrictEqual(verify(path.join(dir, 'restored-plain'), path.join(dir, 'text1')), []);
  assert.deepStrictEqual(validateText(path.join(dir, 'text1')), { problems: [], chunks: 4 });
  // 復元物の付随ファイルとlevel.dat（ヘッダの長さが実体と合う）
  const lv = fs.readFileSync(path.join(dir, 'restored/level.dat'));
  assert.strictEqual(lv.readInt32LE(4), lv.length - 8);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'restored/levelname.txt'), 'utf8'), 'テスト');
  assert.ok(fs.existsSync(path.join(dir, 'restored/db/CURRENT')));
  // JavaとBedrockを取り違えたら止める
  assert.throws(() => verify(path.join(dir, 'world'), path.join(dir, 'text1', 'nothing')), /world\.json/);
});

test('bedrock: PRでの編集（1層を書き換える・エンティティを消す）がワールドに反映される', () => {
  const dir = tmp();
  buildBedrockWorld(path.join(dir, 'world'));
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text')));
  const file = path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  const st = c.sections.find((s) => s.y === 0).storages[0];
  const n = Object.keys(st.palette).length;
  st.palette[String(n)] = 'minecraft:gold_block@18168865';
  st.layers[7] = `${n}*256`;
  c.entities = [];
  fs.writeFileSync(file, JSON.stringify(c));
  assert.deepStrictEqual(validateText(path.join(dir, 'text')).problems, []);
  quiet(() => importWorld(path.join(dir, 'text'), path.join(dir, 'restored')));
  const db = new Map(L.readDb(path.join(dir, 'restored/db')).map((e) => [e.key.toString('hex'), e.value]));
  const t = bc.subChunkToText(db.get(ckey(0, 0, 47, 0).toString('hex')), 0);
  const pal = Object.keys(t.storages[0].palette).sort((a, b) => a - b).map((k) => t.storages[0].palette[k]);
  const rle = require('../src/rle');
  const row = rle.decode(t.storages[0].layers[7], 256, pal.length, 't');
  assert.ok(Array.from(row).every((i) => pal[i] === 'minecraft:gold_block@18168865'));
  assert.ok(!db.has(digp(0, 0).toString('hex')), '編集で消したエンティティのdigpが残っている');
});

test('bedrock: validate が壊れた入力を検出する', () => {
  const dir = tmp();
  buildBedrockWorld(path.join(dir, 'world'));
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text')));
  const base = path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0');
  const edit = (name, fn) => { const f = path.join(base, name); const o = JSON.parse(fs.readFileSync(f, 'utf8')); fn(o); fs.writeFileSync(f, JSON.stringify(o)); };
  edit('c.0.0.json', (o) => { o.sections[1].storages[0].layers[0] = '99*256'; });
  edit('c.1.0.json', (o) => { o.entities[0].nbt = '{x:'; });
  edit('c.5.5.json', (o) => { o.entities[0].id = 'zz'; });
  const { problems } = validateText(path.join(dir, 'text'));
  assert.strictEqual(problems.length, 3, problems.join('\n'));
  assert.match(problems.join('\n'), /範囲外/);
  // 同じアクターを、違う内容でチャンクごとに持つと衝突として検出する
  const dir2 = tmp();
  buildBedrockWorld(path.join(dir2, 'world'));
  quiet(() => exportWorld(path.join(dir2, 'world'), path.join(dir2, 'text')));
  const f2 = path.join(dir2, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.1.0.json');
  const o2 = JSON.parse(fs.readFileSync(f2, 'utf8'));
  o2.entities[0].nbt = o2.entities[0].nbt.replace('1.5f', '9.5f');
  fs.writeFileSync(f2, JSON.stringify(o2));
  assert.match(validateText(path.join(dir2, 'text')).problems.join('\n'), /違う内容で重複/);
});

// ---------------------------------------------------------------- 範囲指定

const { buildRange, chunkInRange, regionInRange, parseSpan } = require('../src/range');

test('range: 範囲の解釈・チャンクとリージョンの判定', () => {
  assert.deepStrictEqual(parseSpan('-1000..1000', 'X'), [-1000, 1000]);
  assert.deepStrictEqual(parseSpan('..1000', 'X'), [null, 1000]);
  assert.deepStrictEqual(parseSpan('-5,5', 'X'), [-5, 5]);
  assert.throws(() => parseSpan('5..1', 'X'), /最小 <= 最大/);
  assert.throws(() => parseSpan('abc', 'X'), /形で指定/);
  assert.strictEqual(buildRange({}), undefined);
  assert.strictEqual(buildRange({ x: '..' }), undefined);
  const r = buildRange({ x: '-1000..1000', z: '-1000..1000' });
  // チャンクcxは [16cx, 16cx+15]。範囲にかかれば含む（両端を含む）
  assert.ok(chunkInRange(r, 62, 0));    // 992..1007 は 1000 にかかる
  assert.ok(!chunkInRange(r, 63, 0));   // 1008.. は外
  assert.ok(chunkInRange(r, -63, 0));   // -1008..-993 は -1000 にかかる
  assert.ok(!chunkInRange(r, -64, 0));  // -1024..-1009 は外
  assert.ok(chunkInRange(buildRange({ x: '0..0' }), 0, 99) && !chunkInRange(buildRange({ x: '0..0' }), 1, 0));
  assert.ok(regionInRange(r, 1, 1) && !regionInRange(r, 2, 0)); // r.1 = 512..1023、r.2 = 1024..
  assert.ok(chunkInRange(undefined, 123456, -7));
});

test('range(Java): 範囲外のチャンクとそのエンティティは出力されない。verifyも同じ範囲で一致する', () => {
  const { buildWorld } = require('./helpers');
  const dir = tmp();
  buildWorld(path.join(dir, 'world'));
  const range = buildRange({ x: '0..20', z: '0..20' }); // チャンクx=0,1 / z=0 にかかる
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text'), { range }));
  const list = (d) => fs.readdirSync(path.join(dir, 'text/dimensions/minecraft', d, 'chunks/r.0.0')).sort();
  assert.deepStrictEqual(list('overworld'), ['c.0.0.json', 'c.1.0.json']); // (-1,0)(31,31)(2,2のエンティティのみ)は外
  assert.ok(!fs.existsSync(path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.-1.0')));
  assert.deepStrictEqual(list('the_nether'), ['c.0.0.json']);
  const c00 = JSON.parse(fs.readFileSync(path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json'), 'utf8'));
  assert.strictEqual(c00.entities.length, 1);
  assert.deepStrictEqual(verify(path.join(dir, 'world'), path.join(dir, 'text'), { range }), []);
  assert.ok(verify(path.join(dir, 'world'), path.join(dir, 'text')).length > 0, '範囲なしで照合すると差分が出るはず');
  assert.deepStrictEqual(validateText(path.join(dir, 'text')).problems, []);
  // 範囲を片側だけ指定: z が 32 以上のチャンクだけ
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text2'), { range: buildRange({ z: '480..' }) }));
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'text2/dimensions/minecraft/overworld/chunks')).sort(), ['r.0.0']);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'text2/dimensions/minecraft/overworld/chunks/r.0.0')), ['c.31.31.json']);
});

test('range(Bedrock): 範囲外のチャンクは出力されず、misc は残る。verifyも同じ範囲で一致する', () => {
  const dir = tmp();
  buildBedrockWorld(path.join(dir, 'world'));
  const range = buildRange({ x: '0..20', z: '0..20' });
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text'), { range }));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'text/world.json'), 'utf8'));
  assert.deepStrictEqual(meta.dimensions, ['minecraft:overworld']); // ネザーの(3,3)は範囲外
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0')).sort(), ['c.0.0.json', 'c.1.0.json']);
  assert.ok(fs.existsSync(path.join(dir, 'text/misc/map_-123.json')));
  assert.deepStrictEqual(verify(path.join(dir, 'world'), path.join(dir, 'text'), { range }), []);
  assert.ok(verify(path.join(dir, 'world'), path.join(dir, 'text')).length > 0);
  assert.deepStrictEqual(validateText(path.join(dir, 'text')).problems, []);
  // 復元できる（範囲内のチャンクだけを持つワールドになる）
  quiet(() => importWorld(path.join(dir, 'text'), path.join(dir, 'restored')));
  const keys = L.readDb(path.join(dir, 'restored/db')).map((e) => e.key.toString('hex'));
  assert.ok(keys.includes(ckey(0, 0, 54).toString('hex')) && keys.includes(ckey(1, 0, 54).toString('hex')));
  assert.ok(!keys.includes(ckey(3, 3, 54, undefined, 1).toString('hex')));
});

// ---------------------------------------------------------------- 範囲の記録と強制

test('range: world.json に範囲が記録され、validate/to-world が範囲外のチャンクを拒否する', () => {
  const { buildWorld } = require('./helpers');
  for (const edition of ['java', 'bedrock']) {
    const dir = tmp();
    if (edition === 'java') buildWorld(path.join(dir, 'world')); else buildBedrockWorld(path.join(dir, 'world'));
    // 片側だけの指定でも、world.json が正しいJSONになり、無制限の側は空で記録される
    quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'half'), { range: buildRange({ x: '..20' }) }));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'half/world.json'), 'utf8')).range, { x: '..20', z: '..' });

    quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'all'))); // 範囲なし = 全チャンク
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'all/world.json'), 'utf8')).range, undefined);
    // 明示した範囲でvalidateすると、範囲外のチャンクを指摘する
    const strict = validateText(path.join(dir, 'all'), { range: buildRange({ x: '0..20', z: '0..20' }) });
    assert.ok(strict.problems.length >= 1, edition); // ディメンションごとに1件（最初の範囲外ファイル）
    assert.ok(strict.problems.every((p) => /許可された範囲の外/.test(p)), strict.problems.join('\n'));
    assert.deepStrictEqual(validateText(path.join(dir, 'all')).problems, []);
    assert.throws(() => importWorld(path.join(dir, 'all'), path.join(dir, 'r1'), { range: buildRange({ x: '0..20', z: '0..20' }) }), /許可された範囲の外/);

    // world.json の range を、記録どおりに守る（書き換えなければ通る）
    quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'rec'), { range: buildRange({ x: '0..20', z: '0..20' }) }));
    assert.deepStrictEqual(validateText(path.join(dir, 'rec')).problems, []);
    // 記録された範囲より外のチャンクを足すと（範囲外のファイルを持ち込む）validateが失敗する
    const from = path.join(dir, 'all/dimensions/minecraft/overworld/chunks');
    const outFile = path.join(from, edition === 'java' ? 'r.0.0/c.31.31.json' : 'r.0.0/c.5.5.json');
    const dest = path.join(dir, 'rec/dimensions/minecraft/overworld/chunks/r.0.0', path.basename(outFile));
    fs.copyFileSync(outFile, dest);
    assert.match(validateText(path.join(dir, 'rec')).problems.join('\n'), /許可された範囲の外/);
    assert.throws(() => importWorld(path.join(dir, 'rec'), path.join(dir, 'r2')), /許可された範囲の外/);
    // world.json の range を書き換えて逃げても、CI が明示する範囲では弾かれる
    const mf = path.join(dir, 'rec/world.json');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    m.range = { x: '..', z: '..' };
    fs.writeFileSync(mf, JSON.stringify(m));
    assert.deepStrictEqual(validateText(path.join(dir, 'rec')).problems, []);
    assert.ok(validateText(path.join(dir, 'rec'), { range: buildRange({ x: '0..20', z: '0..20' }) }).problems.length >= 1);
  }
});

test('記録された設定: --no-data と範囲は world.json に記録され、to-text の既定になる', () => {
  const { execFileSync } = require('child_process');
  const cli = path.join(__dirname, '..', 'cli.js');
  const dir = tmp();
  buildBedrockWorld(path.join(dir, 'world'));
  const run = (...a) => execFileSync(process.execPath, [cli, ...a], { encoding: 'utf8' });
  run('to-text', path.join(dir, 'world'), path.join(dir, 'text'), '--no-data', '--x', '0..20', '--z', '0..20');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'text/world.json'), 'utf8'));
  assert.strictEqual(meta.noData, true);
  assert.deepStrictEqual(meta.range, { x: '0..20', z: '0..20' });
  assert.ok(!fs.existsSync(path.join(dir, 'text/misc/map_-123.json')));
  // 何も指定せず同じ出力先に出すと、記録された設定が使われる（マップは出ず、範囲外も出ない）
  const out = run('to-text', path.join(dir, 'world'), path.join(dir, 'text'));
  assert.match(out, /記録された範囲/);
  assert.match(out, /--no-data/);
  assert.ok(!fs.existsSync(path.join(dir, 'text/misc/map_-123.json')));
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0')).sort(), ['c.0.0.json', 'c.1.0.json']);
  // --no-data を付けない新規の出力先にはマップが出て、noData は記録されない
  run('to-text', path.join(dir, 'world'), path.join(dir, 'text2'));
  assert.ok(fs.existsSync(path.join(dir, 'text2/misc/map_-123.json')));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'text2/world.json'), 'utf8')).noData, undefined);
});

test('normalize: 手編集で崩れた整形をそろえる（中身は変えない）', () => {
  const { execFileSync } = require('child_process');
  const cli = path.join(__dirname, '..', 'cli.js');
  const dir = tmp();
  buildBedrockWorld(path.join(dir, 'world'));
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text')));
  const f = path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json');
  const original = fs.readFileSync(f, 'utf8');
  const obj = JSON.parse(original);
  fs.writeFileSync(f, JSON.stringify(obj)); // 1行に潰す（別の整形）
  assert.notStrictEqual(fs.readFileSync(f, 'utf8'), original);
  const out = execFileSync(process.execPath, [cli, 'normalize', path.join(dir, 'text')], { encoding: 'utf8' });
  assert.match(out, /整形をそろえました/);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), original); // 元のツール出力と完全に同じに戻る
  assert.match(execFileSync(process.execPath, [cli, 'normalize', path.join(dir, 'text')], { encoding: 'utf8' }), /0 件/); // 2回目は何もしない
  assert.deepStrictEqual(validateText(path.join(dir, 'text')).problems, []);
});

test('ディメンションの制限: 記録・既定・拒否（Java版・統合版）', () => {
  const { buildWorld } = require('./helpers');
  const { execFileSync } = require('child_process');
  const cli = path.join(__dirname, '..', 'cli.js');
  const run = (...a) => execFileSync(process.execPath, [cli, ...a], { encoding: 'utf8' });
  for (const edition of ['java', 'bedrock']) {
    const dir = tmp();
    if (edition === 'java') buildWorld(path.join(dir, 'world')); else buildBedrockWorld(path.join(dir, 'world'));
    const w = path.join(dir, 'world');
    // 全ディメンションで出力 → ネザーも入っている
    run('to-text', w, path.join(dir, 'all'));
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'all/world.json'), 'utf8')).dimensions.includes('minecraft:the_nether'));
    // オーバーワールドだけで出力 → world.json に記録される
    run('to-text', w, path.join(dir, 'only'), '--dimension', 'minecraft:overworld');
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'only/world.json'), 'utf8'));
    assert.deepStrictEqual(meta.onlyDimensions, ['minecraft:overworld']);
    assert.deepStrictEqual(meta.dimensions, ['minecraft:overworld']);
    assert.ok(!fs.existsSync(path.join(dir, 'only/dimensions/minecraft/the_nether')));
    // 指定なしで同じ出力先に出すと、記録されたディメンションが使われる
    const out = run('to-text', w, path.join(dir, 'only'));
    assert.match(out, /記録されたディメンション/);
    assert.ok(!fs.existsSync(path.join(dir, 'only/dimensions/minecraft/the_nether')));
    assert.deepStrictEqual(validateText(path.join(dir, 'only')).problems, []);

    // 明示した --dimension で validate すると、許可外のディメンションを指摘する
    const strict = validateText(path.join(dir, 'all'), { dimensions: ['minecraft:overworld'] });
    assert.ok(strict.problems.some((p) => /許可されていないディメンション.*the_nether/.test(p)), edition);
    assert.throws(() => importWorld(path.join(dir, 'all'), path.join(dir, 'r1'), { dimensions: ['minecraft:overworld'] }), /許可されていないディメンション/);

    // world.json に載せずに、dimensions/ へ余分なディメンションを置いても検出する
    fs.cpSync(path.join(dir, 'all/dimensions/minecraft/the_nether'), path.join(dir, 'only/dimensions/minecraft/the_end'), { recursive: true });
    const stray = validateText(path.join(dir, 'only'));
    assert.ok(stray.problems.some((p) => /world\.json に載っていないディメンション.*the_end/.test(p)), edition);
    // world.json の onlyDimensions を書き換えて逃げても、CI が明示する --dimension で弾かれる
    const mf = path.join(dir, 'only/world.json');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    delete m.onlyDimensions;
    m.dimensions = ['minecraft:overworld', 'minecraft:the_end'];
    fs.writeFileSync(mf, JSON.stringify(m));
    assert.ok(validateText(path.join(dir, 'only'), { dimensions: ['minecraft:overworld'] }).problems.some((p) => /the_end/.test(p)), edition);
  }
});

test('--no-data は、マップだけを除く（world_gen_settings などは含める）。復元でも戻る', () => {
  const { buildWorld } = require('./helpers');
  const zlib = require('zlib');
  const dir = tmp();
  const w = path.join(dir, 'world');
  buildWorld(w);
  const putDat = (rel, tag) => {
    const f = path.join(w, 'data', rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, zlib.gzipSync(nbt.serialize(nbt.compound(new Map([['data', nbt.tag('int', tag)]])), '')));
  };
  putDat('minecraft/world_gen_settings.dat', 1); // これが無いと、26.x のクライアントはワールドを開けない
  putDat('map_5.dat', 2);                        // 旧形式のマップ
  putDat('minecraft/maps/7.dat', 3);             // 新しい配置のマップ（想定）
  quiet(() => exportWorld(w, path.join(dir, 'nodata'), { data: false }));
  const has = (rel) => fs.existsSync(path.join(dir, 'nodata/data', rel));
  assert.ok(has('minecraft/world_gen_settings.snbt'), 'world_gen_settings は含める');
  assert.ok(!has('scoreboard.snbt'), 'スコアボードはプレイヤー名を含むので既定で除く');
  assert.ok(has('minecraft/world_gen_settings.snbt'), 'マップ以外は含める');
  assert.ok(!has('map_5.snbt') && !has('minecraft/maps/7.snbt'), 'マップは除く');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'nodata/world.json'), 'utf8')).noData, true);
  // --no-data なしなら、マップも含める
  quiet(() => exportWorld(w, path.join(dir, 'all')));
  assert.ok(fs.existsSync(path.join(dir, 'all/data/map_5.snbt')) && fs.existsSync(path.join(dir, 'all/data/minecraft/maps/7.snbt')));
  // 復元すると、world_gen_settings が戻る
  quiet(() => importWorld(path.join(dir, 'nodata'), path.join(dir, 'restored')));
  assert.ok(fs.existsSync(path.join(dir, 'restored/data/minecraft/world_gen_settings.dat')));
  assert.ok(!fs.existsSync(path.join(dir, 'restored/data/map_5.dat')));
});

test('Paper(26.x)の配置: オーバーワールドの dimensions/.../data から、直下の data/ に足りないものを取り込む', () => {
  const { buildWorld } = require('./helpers');
  const zlib = require('zlib');
  const dir = tmp();
  const w = path.join(dir, 'world');
  buildWorld(w); // 直下の data/scoreboard.dat は、ある
  const put = (rel, v) => {
    const f = path.join(w, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, zlib.gzipSync(nbt.serialize(nbt.compound(new Map([['v', nbt.tag('int', v)]])), '')));
  };
  const ow = 'dimensions/minecraft/overworld/data';
  put('data/minecraft/scoreboard.dat', 9);          // 実際の 26.x と同じ置き場所（直下の data/minecraft/）
  put(ow + '/minecraft/world_gen_settings.dat', 1); // 直下に無い → 取り込む
  put(ow + '/minecraft/scoreboard.dat', 2);         // 直下にもある → 直下を優先（上書きしない）
  put(ow + '/paper/internal.dat', 3);               // Paper 専用 → 除く
  put(ow + '/minecraft/maps/9.dat', 4);             // マップ → --no-data で除く
  quiet(() => exportWorld(w, path.join(dir, 'text'), { data: false }));
  const t = (rel) => path.join(dir, 'text/data', rel);
  assert.ok(fs.existsSync(t('minecraft/world_gen_settings.snbt')), 'world_gen_settings を取り込む');
  assert.ok(!fs.existsSync(t('scoreboard.snbt')), 'スコアボードは除く');
  // 直下に同じ名前（minecraft/scoreboard）があるので、オーバーワールド側（値2）ではなく、直下（値9）が残る
  quiet(() => exportWorld(w, path.join(dir, 'kp'), { data: false, keepPlayer: true }));
  assert.match(fs.readFileSync(path.join(dir, 'kp/data/minecraft/scoreboard.snbt'), 'utf8'), /v: 9\b/, '--keep-player なら含め、直下を優先する');
  assert.ok(!fs.existsSync(t('paper/internal.snbt')), 'Paper 専用は除く');
  assert.ok(!fs.existsSync(t('minecraft/maps/9.snbt')), 'マップは除く');
  // 復元すると、普通のクライアントが読む位置（直下の data/minecraft/）に戻る
  quiet(() => importWorld(path.join(dir, 'text'), path.join(dir, 'restored')));
  assert.ok(fs.existsSync(path.join(dir, 'restored/data/minecraft/world_gen_settings.dat')));
});
