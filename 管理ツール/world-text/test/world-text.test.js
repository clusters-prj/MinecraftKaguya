'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const nbt = require('../src/nbt');
const snbt = require('../src/snbt');
const rle = require('../src/rle');
const anvil = require('../src/anvil');
const { pack, unpack } = require('../src/packed');
const { exportWorld, importWorld, validateText, verify } = require('../src/world');
const { buildWorld, snapshot, referencePack, rng, C, T } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'world-text-'));
const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };

test('packed: 参照実装(BigInt)と一致する', () => {
  const random = rng(7);
  for (const bits of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]) {
    const count = bits <= 3 ? 64 : 4096;
    const values = Array.from({ length: count }, () => Math.floor(random() * 2 ** bits));
    const ref = referencePack(values, bits);
    assert.deepStrictEqual(pack(Uint16Array.from(values), bits), ref, `pack bits=${bits}`);
    assert.deepStrictEqual(Array.from(unpack(ref, bits, count)), values, `unpack bits=${bits}`);
  }
  // 手計算: bits=4 で [1,2,3] → 1 | 2<<4 | 3<<8 = 0x321
  assert.strictEqual(pack(Uint16Array.from([1, 2, 3]), 4)[0], 0x321n);
  // bits=5: 1longに12個。13個目は次のlongの先頭になり、余り4bitは使わない
  const p = pack(Uint16Array.from([...Array(12).fill(31), 1]), 5);
  assert.strictEqual(p.length, 2);
  assert.strictEqual(p[0], (1n << 60n) - 1n);
  assert.strictEqual(p[1], 1n);
});

test('rle: 往復と不正入力の検出', () => {
  const v = Uint16Array.from([3, 3, 3, 1, 2, 2]);
  assert.strictEqual(rle.encode(v), '3*3 1 2*2');
  assert.deepStrictEqual(Array.from(rle.decode('3*3 1 2*2', 6, 4, 'x')), Array.from(v));
  assert.throws(() => rle.decode('3*3', 6, 4, 'x'), /要素数/);
  assert.throws(() => rle.decode('9*6', 6, 4, 'x'), /範囲外/);
  assert.throws(() => rle.decode('a', 1, 4, 'x'), /不正/);
});

test('nbt/snbt: 全タグ型が往復で変わらない', () => {
  const root = C({
    b: T('byte', -5), s: T('short', 300), i: T('int', -70000), l: T('long', -9223372036854775808n),
    f: T('float', 0.1), d: T('double', 1 / 3), d2: T('double', 5), f2: T('float', 1e-7), d3: T('double', 1e21),
    str: T('string', 'a"b\\c\n日本語\u0001'), ba: T('byteArray', Int8Array.from([1, -1])),
    ia: T('intArray', Int32Array.from([1, -2])), la: T('longArray', BigInt64Array.from([1n, -2n])),
    empty: T('list', { type: 'end', items: [] }),
    nested: T('list', { type: 'list', items: [{ type: 'int', items: [1, 2] }, { type: 'int', items: [] }] }),
    comps: T('list', { type: 'compound', items: [new Map([['a', T('int', 1)]]), new Map()] }),
    'weird key': T('byte', 1),
  });
  const bin = nbt.serialize(root, 'x');
  const back = nbt.parse(bin);
  assert.strictEqual(back.name, 'x');
  assert.deepStrictEqual(nbt.serialize(back.tag, 'x'), bin);
  for (const pretty of [false, true]) {
    const text = snbt.stringify(root, pretty);
    const again = snbt.parse(text);
    // SNBTはキー順を整えるので、バイナリではなく「もう一度SNBTにしたもの」と「型ごとの値」で比べる
    assert.strictEqual(snbt.stringify(again, pretty), text);
    assert.strictEqual(snbt.stringify(again, false), snbt.stringify(root, false));
    assert.deepStrictEqual(Array.from(again.value.keys()).sort(), Array.from(root.value.keys()).sort());
    for (const [k, t] of root.value) assert.strictEqual(again.value.get(k).type, t.type, k);
  }
  assert.throws(() => snbt.parse('{a:[1,2b]}'), /混在/);
  assert.throws(() => snbt.parse('{a:1'), /SNBT/);
});

test('ワールド → テキスト: ブロックが元データと一致し、不要データは捨てられる', () => {
  const dir = tmp();
  const expected = buildWorld(path.join(dir, 'world'));
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text')));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'text', 'world.json'), 'utf8'));
  assert.deepStrictEqual(meta.dimensions, ['minecraft:overworld', 'minecraft:the_nether']);
  assert.strictEqual(meta.layout, 'legacy');
  assert.strictEqual(meta.dataVersion, 4189);

  const file = path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json');
  const text = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(text.chunk, [0, 0]);
  assert.strictEqual(text.status, 'minecraft:full');
  assert.strictEqual(text.sections.length, 5);
  assert.deepStrictEqual(text.sections[0].blocks.palette, { 0: 'minecraft:air' });
  assert.strictEqual(text.sections[0].blocks.layers, undefined);

  for (const sec of text.sections) {
    const exp = expected.get(`0,0,${sec.y}`);
    const pal = Object.keys(sec.blocks.palette).sort((a, b) => a - b).map((k) => sec.blocks.palette[k]);
    if (!sec.blocks.layers) { assert.ok(exp.every((n) => n === pal[0])); continue; }
    const got = [];
    for (const line of sec.blocks.layers) got.push(...Array.from(rle.decode(line, 256, pal.length, 't'), (i) => pal[i]));
    assert.deepStrictEqual(got, exp, `section ${sec.y}`);
  }
  // 人が読める形: ブロックエンティティ・エンティティ・extra
  assert.deepStrictEqual(text.blockEntities[0].pos, [3, 5, 4]);
  assert.match(text.blockEntities[0].nbt, /^\{Items:\[\{Slot:0b,components:\{"minecraft:custom_name":".*"\},count:3,id:"minecraft:diamond"\}\],id:"minecraft:chest"\}$/);
  assert.strictEqual(text.entities.length, 1);
  assert.ok(text.extra.structures.startsWith('{'));
  assert.ok(!('Heightmaps' in (text.extra || {})));
  assert.ok(!JSON.stringify(text).includes('SkyLight'));
  // エンティティだけのチャンク
  const only = JSON.parse(fs.readFileSync(path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.2.2.json'), 'utf8'));
  assert.strictEqual(only.entitiesOnly, true);
  // 個人情報(Player)は出ない
  assert.ok(!fs.readFileSync(path.join(dir, 'text/level.snbt'), 'utf8').includes('Player'));
  assert.ok(!fs.existsSync(path.join(dir, 'text/data/scoreboard.snbt')), 'スコアボードは既定で除く');
});

test('往復: ワールド → テキスト → ワールド → テキスト が完全一致する', () => {
  const dir = tmp();
  buildWorld(path.join(dir, 'world'));
  quiet(() => {
    exportWorld(path.join(dir, 'world'), path.join(dir, 'text1'));
    importWorld(path.join(dir, 'text1'), path.join(dir, 'restored'));
    exportWorld(path.join(dir, 'restored'), path.join(dir, 'text2'));
  });
  assert.deepStrictEqual(snapshot(path.join(dir, 'text1')), snapshot(path.join(dir, 'text2')));
  assert.deepStrictEqual(verify(path.join(dir, 'world'), path.join(dir, 'text1')), []);
  assert.deepStrictEqual(verify(path.join(dir, 'restored'), path.join(dir, 'text1')), []);
  assert.deepStrictEqual(validateText(path.join(dir, 'text1')).problems, []);
  // 復元物は旧配置のまま
  assert.ok(fs.existsSync(path.join(dir, 'restored/DIM-1/region/r.0.0.mca')));
  assert.ok(fs.existsSync(path.join(dir, 'restored/entities/r.0.0.mca')));
});

test('PRでの編集: テキストのブロックを書き換えるとワールドに反映される', () => {
  const dir = tmp();
  buildWorld(path.join(dir, 'world'));
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text')));
  const file = path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.1.0.json');
  const text = JSON.parse(fs.readFileSync(file, 'utf8'));
  const sec = text.sections.find((s) => s.y === -3);
  const n = Object.keys(sec.blocks.palette).length;
  sec.blocks.palette[String(n)] = 'minecraft:gold_block';
  sec.blocks.layers[2] = `${n}*256`; // Y=2の層を丸ごと金ブロックに
  fs.writeFileSync(file, JSON.stringify(text, null, 1));
  assert.deepStrictEqual(validateText(path.join(dir, 'text')).problems, []);
  quiet(() => importWorld(path.join(dir, 'text'), path.join(dir, 'restored'), { layout: 'dimensions' }));
  // 新配置で書かれている
  const regionFile = path.join(dir, 'restored/dimensions/minecraft/overworld/region/r.0.0.mca');
  assert.ok(fs.existsSync(regionFile));
  const chunks = Array.from(anvil.readRegion(regionFile));
  const c = chunks.find((x) => x.lx === 1 && x.lz === 0);
  const root = nbt.parse(c.data).tag.value;
  const s = root.get('sections').value.items.find((m) => m.get('Y').value === -3);
  const bs = s.get('block_states').value;
  const names = bs.get('palette').value.items.map((m) => m.get('Name').value);
  const idx = unpack(bs.get('data').value, Math.max(4, Math.ceil(Math.log2(names.length))), 4096);
  for (let i = 2 * 256; i < 3 * 256; i++) assert.strictEqual(names[idx[i]], 'minecraft:gold_block');
});

test('validate: 壊れたテキストを検出する', () => {
  const dir = tmp();
  buildWorld(path.join(dir, 'world'));
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text')));
  const file = path.join(dir, 'text/dimensions/minecraft/overworld/chunks/r.0.0/c.0.0.json');
  const text = JSON.parse(fs.readFileSync(file, 'utf8'));
  text.sections[1].blocks.layers[0] = '99*256';
  text.blockEntities[0].nbt = '{Items:[';
  fs.writeFileSync(file, JSON.stringify(text));
  const { problems } = validateText(path.join(dir, 'text'));
  assert.strictEqual(problems.length, 1); // 1チャンクにつき最初のエラーのみ
  assert.match(problems[0], /c\.0\.0\.json/);
  // 座標とファイル名の不一致
  text.chunk = [5, 5];
  fs.writeFileSync(file, JSON.stringify(text));
  assert.match(validateText(path.join(dir, 'text')).problems[0], /一致しません/);
});

test('出力先の保護', () => {
  const dir = tmp();
  buildWorld(path.join(dir, 'world'));
  fs.mkdirSync(path.join(dir, 'other'));
  fs.writeFileSync(path.join(dir, 'other', 'precious.txt'), 'x');
  assert.throws(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'other')), /中止/);
  assert.ok(fs.existsSync(path.join(dir, 'other', 'precious.txt')));
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'text')));
  assert.throws(() => importWorld(path.join(dir, 'text'), path.join(dir, 'other')), /空ではありません/);
  // README.md だけが入っているフォルダ（リポジトリの world/ など）は空とみなして、そのまま書き込める
  fs.mkdirSync(path.join(dir, 'readme-only'));
  fs.writeFileSync(path.join(dir, 'readme-only', 'README.md'), '# world');
  quiet(() => exportWorld(path.join(dir, 'world'), path.join(dir, 'readme-only')));
  assert.ok(fs.existsSync(path.join(dir, 'readme-only', 'world.json')));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'readme-only', 'README.md'), 'utf8'), '# world'); // READMEは残る
});
