'use strict';
// Bedrock版(統合版)ワールドフォルダ ⇔ テキストフォルダ。
// テキストフォルダの構成は Java版と同じ骨格（world.json / level.snbt / dimensions/…/chunks/…）で、次が加わる:
//   world.json の "edition": "bedrock"
//   files/       levelname.txt などの設定ファイル（そのままコピー）
//   misc/*.json  チャンクに属さないLevelDBのキー（マップ・スコアボード・ポータル等）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const nbt = require('./nbt');
const snbt = require('./snbt');
const { readDb, writeDb } = require('./leveldb');
const bc = require('./bedrock-chunk');
const { pretty } = require('./pretty');
const w = require('./world');
const { chunkInRange, specOf } = require('./range');

const FILES = ['levelname.txt', 'world_behavior_packs.json', 'world_resource_packs.json'];
const log = (...a) => console.log(...a);

const dimId = (n) => (n === 0 ? 'minecraft:overworld' : n === 1 ? 'minecraft:the_nether' : n === 2 ? 'minecraft:the_end' : `bedrock:dimension_${n}`);

function dimNumber(id) {
  if (id === 'minecraft:overworld') return 0;
  if (id === 'minecraft:the_nether') return 1;
  if (id === 'minecraft:the_end') return 2;
  const m = /^bedrock:dimension_(\d+)$/.exec(id);
  if (!m) throw new Error(`Bedrockで扱えないディメンションIDです: ${id}`);
  return Number(m[1]);
}

const isBedrockDir = (dir) => fs.existsSync(path.join(dir, 'db', 'CURRENT'));

// ---------------------------------------------------------------- level.dat

function readLevelDat(worldDir) {
  const file = path.join(worldDir, 'level.dat');
  if (!fs.existsSync(file)) throw new Error('level.dat が見つかりません: ' + file);
  const buf = fs.readFileSync(file);
  if (buf.length < 8) throw new Error('level.dat が短すぎます');
  const storageVersion = buf.readInt32LE(0);
  const length = buf.readInt32LE(4);
  if (length !== buf.length - 8) throw new Error('level.dat のヘッダの長さが実際と合いません');
  const root = nbt.parse(buf.subarray(8), { le: true });
  return { storageVersion, rootName: root.name, tag: root.tag };
}

function levelSnbt(level) {
  return snbt.stringify(level.tag, true) + '\n';
}

function writeLevelDat(worldDir, storageVersion, rootName, tag) {
  const body = nbt.serialize(tag, rootName, { le: true });
  const head = Buffer.alloc(8);
  head.writeInt32LE(storageVersion, 0);
  head.writeInt32LE(body.length, 4);
  fs.writeFileSync(path.join(worldDir, 'level.dat'), Buffer.concat([head, body]));
}

// ---------------------------------------------------------------- その他のキー(misc)

const printable = (b) => b.every((c) => c >= 0x20 && c <= 0x7e);

function miscFileName(key) {
  const safe = Array.from(key).map((c) => (/[A-Za-z0-9._-]/.test(String.fromCharCode(c)) ? String.fromCharCode(c) : `%${c.toString(16).padStart(2, '0')}`)).join('');
  if (safe.length <= 120) return `${safe}.json`;
  return `${safe.slice(0, 100)}~${crypto.createHash('sha1').update(key).digest('hex').slice(0, 8)}.json`;
}

const isPlayerKey = (key) => {
  const s = key.toString('latin1');
  return s === '~local_player' || s.startsWith('player_') || s === 'scoreboard'; // scoreboard はプレイヤー名を含む
};

function miscToObject(e) {
  const obj = { key: printable(e.key) ? { text: e.key.toString('latin1') } : { hex: e.key.toString('hex') } };
  const list = bc.nbtSequence(e.value);
  if (list && list.length > 0) obj.nbt = list.map((r) => (r.name === '' ? snbt.stringify(r.tag) : `${JSON.stringify(r.name)}=${snbt.stringify(r.tag)}`));
  else obj.base64 = e.value.toString('base64');
  return obj;
}

function miscFromObject(obj) {
  if (!obj || !obj.key) throw new Error('keyがありません');
  let key;
  if (typeof obj.key.text === 'string') key = Buffer.from(obj.key.text, 'latin1');
  else if (typeof obj.key.hex === 'string' && /^([0-9a-f]{2})+$/.test(obj.key.hex)) key = Buffer.from(obj.key.hex, 'hex');
  else throw new Error('keyはtextかhexで指定してください');
  let value;
  if (Array.isArray(obj.nbt)) {
    value = Buffer.concat(obj.nbt.map((s, i) => {
      let name = '';
      let body = s;
      if (s.startsWith('"')) {
        const m = /^("(?:[^"\\]|\\.)*")=/.exec(s);
        if (!m) throw new Error(`nbt[${i}]の書式が不正です`);
        name = JSON.parse(m[1]);
        body = s.slice(m[0].length);
      }
      const t = snbt.parse(body);
      if (t.type !== 'compound') throw new Error(`nbt[${i}]はcompoundにしてください`);
      return nbt.serialize(t, name, { le: true });
    }));
  } else if (typeof obj.base64 === 'string') {
    value = Buffer.from(obj.base64, 'base64');
  } else {
    throw new Error('nbtかbase64が必要です');
  }
  return { key, value };
}

// ---------------------------------------------------------------- エクスポート

/** ワールドの全内容をテキスト用に変換して返す: { chunks: [{dim, cx, cz, text}], misc: [{name, obj}] } */
function collect(worldDir, opts) {
  const entries = readDb(path.join(worldDir, 'db'));
  const g = bc.groupEntries(entries);
  const chunks = [];
  for (const c of g.chunks.values()) {
    if (!chunkInRange(opts.range, c.x, c.z)) continue;
    let text;
    try { text = bc.chunkToText(c, g.actors); } catch (e) { throw new Error(`${dimId(c.dim)} チャンク(${c.x},${c.z}): ${e.message}`); }
    chunks.push({ dim: c.dim, cx: c.x, cz: c.z, text });
  }
  chunks.sort((a, b) => a.dim - b.dim || a.cz - b.cz || a.cx - b.cx);
  const misc = [];
  for (const e of g.misc) {
    if (!opts.keepPlayer && isPlayerKey(e.key)) continue;
    if (opts.data === false && e.key.toString('latin1').startsWith('map_')) continue;
    misc.push({ name: miscFileName(e.key), obj: miscToObject(e) });
  }
  const seen = new Set();
  for (const m of misc) {
    if (seen.has(m.name)) throw new Error('misc のファイル名が衝突しました: ' + m.name);
    seen.add(m.name);
  }
  misc.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { chunks, misc };
}

function exportBedrock(worldDir, textDir, opts = {}) {
  const marker = path.join(textDir, 'world.json');
  if (!w.isEffectivelyEmpty(textDir) && !fs.existsSync(marker) && !opts.force) {
    throw new Error(`出力先が空ではなく、world.json もありません。誤って消さないよう中止しました: ${textDir} (上書きするなら --force)`);
  }
  const level = readLevelDat(worldDir);
  const { chunks, misc } = collect(worldDir, opts);
  const wanted = opts.dimensions && opts.dimensions.length ? new Set(opts.dimensions) : null;
  const picked = chunks.filter((c) => !wanted || wanted.has(dimId(c.dim)));
  if (wanted) {
    const have = new Set(chunks.map((c) => dimId(c.dim)));
    const missing = [...wanted].filter((id) => !have.has(id));
    if (missing.length) throw new Error('指定したディメンションが見つかりません: ' + missing.join(', '));
  }

  for (const n of ['world.json', 'level.snbt', 'data', 'dimensions', 'misc', 'files']) {
    fs.rmSync(path.join(textDir, n), { recursive: true, force: true });
  }
  fs.mkdirSync(textDir, { recursive: true });
  w.writeFile(path.join(textDir, 'level.snbt'), levelSnbt(level));
  for (const f of FILES) {
    const src = path.join(worldDir, f);
    if (fs.existsSync(src)) w.writeFile(path.join(textDir, 'files', f), fs.readFileSync(src));
  }
  const stats = {};
  for (const c of picked) {
    const id = dimId(c.dim);
    w.writeFile(path.join(w.textDimDir(textDir, id), w.chunkRel(c.cx, c.cz)), pretty(c.text) + '\n');
    stats[id] = (stats[id] || 0) + 1;
  }
  for (const [id, n] of Object.entries(stats)) log(`  ${id}: ${n} チャンク`);
  if (!wanted) {
    for (const m of misc) w.writeFile(path.join(textDir, 'misc', m.name), pretty(m.obj) + '\n');
    log(`  その他のキー: ${misc.length} 件`);
  }
  const meta = {
    format: w.FORMAT, edition: 'bedrock', dataVersion: null, layout: 'bedrock',
    levelDat: { storageVersion: level.storageVersion, rootName: level.rootName },
    dimensions: Object.keys(stats),
  };
  if (opts.range) meta.range = specOf(opts.range);
  if (opts.data === false) meta.noData = true; // マップを含めない設定も記録する（次回以降の既定になる）
  if (opts.dimensions && opts.dimensions.length) meta.onlyDimensions = [...opts.dimensions]; // 対象のディメンションも記録する
  w.writeFile(marker, pretty(meta) + '\n');
  return stats;
}

// ---------------------------------------------------------------- インポート

function readMisc(textDir) {
  const dir = path.join(textDir, 'misc');
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) throw new Error(`想定外のファイルです: ${path.join(dir, name)}`);
    const file = path.join(dir, name);
    try {
      out.push({ file, ...miscFromObject(JSON.parse(fs.readFileSync(file, 'utf8'))) });
    } catch (e) { throw new Error(`${file}: ${e.message}`); }
  }
  return out;
}

/**
 * 同じキーのエントリをまとめる。複数のチャンクが同じエンティティ(actorprefix)を参照することがあり、
 * 値が同じなら1つにする。値が違うときは onConflict(key) を呼ぶ。
 */
function dedupe(entries, onConflict) {
  const seen = new Map();
  const out = [];
  for (const e of entries) {
    const k = e.key.toString('hex');
    const prev = seen.get(k);
    if (prev === undefined) { seen.set(k, e.value); out.push(e); } else if (!prev.equals(e.value)) onConflict(e.key);
  }
  return out;
}

/** テキストフォルダ → LevelDBに入れるエントリ。チャンクの変換エラーはファイル名つきで投げる */
function buildEntries(textDir, meta, ranges = []) {
  const entries = [];
  let chunks = 0;
  for (const id of meta.dimensions) {
    const dim = dimNumber(id);
    for (const reg of w.iterTextRegions(w.textDimDir(textDir, id), ranges)) {
      for (const c of reg.chunks) {
        try { entries.push(...bc.chunkFromText(c.text, dim)); } catch (e) { throw new Error(`${c.file}: ${e.message}`); }
        chunks++;
      }
    }
  }
  for (const m of readMisc(textDir)) entries.push({ key: m.key, value: m.value });
  return { entries: dedupe(entries, (key) => { throw new Error('同じLevelDBキーが、違う内容で重複しています: ' + key.toString('latin1').replace(/[^ -~]/g, '?')); }), chunks };
}

function importBedrock(textDir, worldDir, opts = {}, ranges = []) {
  const meta = w.readMeta(textDir);
  if (fs.existsSync(worldDir) && fs.readdirSync(worldDir).length > 0 && !opts.force) {
    throw new Error(`出力先が空ではありません。上書きするなら --force を付けてください: ${worldDir}`);
  }
  const lv = meta.levelDat || {};
  if (!Number.isInteger(lv.storageVersion)) throw new Error('world.json に levelDat.storageVersion がありません');
  const { entries, chunks } = buildEntries(textDir, meta, ranges);
  fs.mkdirSync(worldDir, { recursive: true });

  const level = snbt.parse(fs.readFileSync(path.join(textDir, 'level.snbt'), 'utf8'));
  if (level.type !== 'compound') throw new Error('level.snbt はcompoundにしてください');
  writeLevelDat(worldDir, lv.storageVersion, lv.rootName || '', level);
  const filesDir = path.join(textDir, 'files');
  if (fs.existsSync(filesDir)) {
    for (const f of FILES) {
      const src = path.join(filesDir, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(worldDir, f));
    }
  }
  fs.rmSync(path.join(worldDir, 'db'), { recursive: true, force: true });
  writeDb(path.join(worldDir, 'db'), entries, { compress: opts.compress });
  const stats = {};
  for (const id of meta.dimensions) stats[id] = 0;
  log(`  チャンク ${chunks} 件、LevelDBキー ${entries.length} 件`);
  stats[meta.dimensions[0] || 'minecraft:overworld'] = chunks;
  return stats;
}

// ---------------------------------------------------------------- 検査

function validateBedrock(textDir, ranges = []) {
  const problems = [];
  let chunks = 0;
  let meta;
  try { meta = w.readMeta(textDir); } catch (e) { return { problems: [e.message], chunks }; }
  if (!meta.levelDat || !Number.isInteger(meta.levelDat.storageVersion)) problems.push('world.json: levelDat.storageVersion がありません');
  try { snbt.parse(fs.readFileSync(path.join(textDir, 'level.snbt'), 'utf8')); } catch (e) { problems.push(`level.snbt: ${e.message}`); }
  const seen = new Map();
  const note = (e, where) => {
    const k = e.key.toString('hex');
    const prev = seen.get(k);
    if (prev === undefined) seen.set(k, e.value);
    else if (!prev.equals(e.value)) problems.push(`${where}: 同じLevelDBキーが、違う内容で重複しています`);
  };
  for (const id of meta.dimensions) {
    let dim;
    try { dim = dimNumber(id); } catch (e) { problems.push(e.message); continue; }
    try {
      for (const reg of w.iterTextRegions(w.textDimDir(textDir, id), ranges)) {
        for (const c of reg.chunks) {
          chunks++;
          try { for (const e of bc.chunkFromText(c.text, dim)) note(e, c.file); } catch (e) { problems.push(`${c.file}: ${e.message}`); }
        }
      }
    } catch (e) { problems.push(e.message); }
  }
  try { for (const m of readMisc(textDir)) note(m, m.file); } catch (e) { problems.push(e.message); }
  return { problems, chunks };
}

function verifyBedrock(worldDir, textDir, opts = {}) {
  const meta = w.readMeta(textDir);
  const diffs = [];
  const { chunks, misc } = collect(worldDir, opts);
  const wanted = opts.dimensions && opts.dimensions.length ? new Set(opts.dimensions) : null;
  const expected = new Set();
  for (const c of chunks) {
    const id = dimId(c.dim);
    if (wanted && !wanted.has(id)) continue;
    const rel = w.chunkRel(c.cx, c.cz);
    const file = path.join(w.textDimDir(textDir, id), rel);
    expected.add(`${id}|${rel}`);
    if (!fs.existsSync(file)) { diffs.push(`${id} ${rel}: テキスト側にありません`); continue; }
    if (!isDeepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(JSON.stringify(c.text)))) diffs.push(`${id} ${rel}: 内容が違います`);
  }
  for (const id of meta.dimensions) {
    if (wanted && !wanted.has(id)) continue;
    for (const reg of w.iterTextRegions(w.textDimDir(textDir, id))) {
      for (const c of reg.chunks) if (!expected.has(`${id}|${w.chunkRel(c.cx, c.cz)}`)) diffs.push(`${id} ${w.chunkRel(c.cx, c.cz)}: ワールド側にありません`);
    }
  }
  if (!wanted) {
    const names = new Set();
    for (const m of misc) {
      names.add(m.name);
      const file = path.join(textDir, 'misc', m.name);
      if (!fs.existsSync(file)) diffs.push(`misc/${m.name}: テキスト側にありません`);
      else if (!isDeepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(JSON.stringify(m.obj)))) diffs.push(`misc/${m.name}: 内容が違います`);
    }
    const dir = path.join(textDir, 'misc');
    if (fs.existsSync(dir)) for (const n of fs.readdirSync(dir)) if (!names.has(n)) diffs.push(`misc/${n}: ワールド側にありません`);
  }
  const levelFile = path.join(textDir, 'level.snbt');
  if (!fs.existsSync(levelFile) || fs.readFileSync(levelFile, 'utf8') !== levelSnbt(readLevelDat(worldDir))) diffs.push('level.snbt: 内容が違います');
  return diffs;
}

module.exports = { exportBedrock, importBedrock, validateBedrock, verifyBedrock, isBedrockDir, dimId, dimNumber };
