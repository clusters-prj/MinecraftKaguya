'use strict';
// ワールドフォルダ ⇔ テキストフォルダ の変換。
//
// テキストフォルダの構成:
//   world.json                                   メタ情報（形式バージョン・DataVersion・ディメンション一覧）
//   level.snbt                                   level.dat をSNBTにしたもの
//   data/**/*.snbt                               data/ 以下の .dat（マップ・スコアボードなど）
//   dimensions/<名前空間>/<名前>/chunks/r.<rx>.<rz>/c.<cx>.<cz>.json   1チャンク=1ファイル
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { isDeepStrictEqual } = require('util');
const nbt = require('./nbt');
const snbt = require('./snbt');
const anvil = require('./anvil');
const { pretty } = require('./pretty');
const { chunkToText, chunkFromText, entitiesOnlyToText, entitiesToNbt } = require('./chunk');
const { chunkInRange, regionInRange, rangeFromMeta, specOf, inAll } = require('./range');

const FORMAT = 1;
const DIM_ID_RE = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const log = (...a) => console.log(...a);
// Bedrock対応モジュールは world.js を使うため、循環を避けて使う時に読み込む
const bedrock = () => require('./bedrock-world');

// ---------------------------------------------------------------- ディメンション

function checkDimId(id) {
  if (!DIM_ID_RE.test(id) || id.split(/[:/]/).some((s) => s === '..' || s === '.' || s === '')) {
    throw new Error(`ディメンションIDが不正です: ${id}`);
  }
}

/** ディメンションIDからワールドフォルダ内のパスを求める */
function dimensionPath(worldDir, id, layout) {
  checkDimId(id);
  if (layout === 'legacy') {
    if (id === 'minecraft:overworld') return worldDir;
    if (id === 'minecraft:the_nether') return path.join(worldDir, 'DIM-1');
    if (id === 'minecraft:the_end') return path.join(worldDir, 'DIM1');
  }
  const i = id.indexOf(':');
  return path.join(worldDir, 'dimensions', id.slice(0, i), ...id.slice(i + 1).split('/'));
}

/** 許可するディメンションの一覧（world.json の onlyDimensions と、明示された --dimension）。どちらも守る */
const allowedLists = (meta, opts) =>
  [meta.onlyDimensions, opts && opts.dimensions].filter((l) => Array.isArray(l) && l.length > 0);

/** dimensions/ に置かれているディメンションのID一覧（chunks フォルダを持つフォルダ） */
function dimensionDirsInText(textDir) {
  const out = [];
  const base = path.join(textDir, 'dimensions');
  if (!hasDir(base)) return out;
  const walk = (dir, rel) => {
    if (rel.length >= 2 && hasDir(path.join(dir, 'chunks'))) out.push(`${rel[0]}:${rel.slice(1).join('/')}`);
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === 'chunks') continue;
      const sub = path.join(dir, name);
      if (hasDir(sub)) walk(sub, [...rel, name]);
    }
  };
  walk(base, []);
  return out;
}

/** 許可されていないディメンション、または world.json に載っていないのに置かれているディメンションの問題の一覧 */
function dimensionProblems(textDir, meta, opts) {
  const lists = allowedLists(meta, opts);
  const out = [];
  for (const id of meta.dimensions) {
    if (!lists.every((l) => l.includes(id))) out.push(`許可されていないディメンションです: ${id}`);
  }
  for (const id of dimensionDirsInText(textDir)) {
    if (!meta.dimensions.includes(id)) out.push(`world.json に載っていないディメンションのフォルダがあります: ${id}`);
  }
  return out;
}

/** README.md や .gitkeep だけが入っているフォルダは「空」とみなす（リポジトリの world/ にREADMEがあっても、最初の to-text を通すため） */
const IGNORED_IN_EMPTY = new Set(['README.md', '.gitkeep', '.gitignore']);
const isEffectivelyEmpty = (dir) => !fs.existsSync(dir) || fs.readdirSync(dir).every((n) => IGNORED_IN_EMPTY.has(n));

const hasDir = (p) => fs.existsSync(p) && fs.statSync(p).isDirectory();

/** ワールドフォルダ内のディメンションを探す。旧配置(region直下/DIM-1/DIM1)と新配置(dimensions/)の両方に対応 */
function findDimensions(worldDir) {
  const dims = [];
  let layout = 'dimensions';
  const legacy = [['minecraft:overworld', worldDir], ['minecraft:the_nether', path.join(worldDir, 'DIM-1')],
    ['minecraft:the_end', path.join(worldDir, 'DIM1')]];
  for (const [id, dir] of legacy) {
    if (hasDir(path.join(dir, 'region'))) { dims.push({ id, dir }); layout = 'legacy'; }
  }
  const base = path.join(worldDir, 'dimensions');
  if (hasDir(base)) {
    for (const ns of fs.readdirSync(base).sort()) {
      const walk = (dir, rel) => {
        if (hasDir(path.join(dir, 'region'))) dims.push({ id: `${ns}:${rel.join('/')}`, dir });
        for (const name of fs.readdirSync(dir).sort()) {
          if (name === 'region' || name === 'entities' || name === 'poi') continue;
          const sub = path.join(dir, name);
          if (hasDir(sub)) walk(sub, [...rel, name]);
        }
      };
      const nsDir = path.join(base, ns);
      if (!hasDir(nsDir)) continue;
      for (const name of fs.readdirSync(nsDir).sort()) {
        const sub = path.join(nsDir, name);
        if (hasDir(sub) && name !== 'region') walk(sub, [name]);
      }
    }
  }
  return { dims, layout };
}

// ---------------------------------------------------------------- ワールド → チャンクのテキストオブジェクト

function readEntityRegion(dir, rx, rz, want) {
  const map = new Map();
  const file = path.join(dir, 'entities', `r.${rx}.${rz}.mca`);
  if (!fs.existsSync(file)) return map;
  for (const c of anvil.readRegion(file, want)) {
    const root = nbt.parse(c.data).tag.value;
    const items = root.has('Entities') ? root.get('Entities').value.items : [];
    map.set(`${c.lx},${c.lz}`, { items, dataVersion: root.has('DataVersion') ? root.get('DataVersion').value : 0 });
  }
  return map;
}

/** ディメンション1つ分のチャンクを順に返す: { cx, cz, text } */
function* iterDimensionChunks(dim, opts) {
  const range = opts.range;
  for (const reg of anvil.listRegionFiles(path.join(dim.dir, 'region'))) {
    if (!regionInRange(range, reg.rx, reg.rz)) continue;
    const inRange = (lx, lz) => chunkInRange(range, reg.rx * 32 + lx, reg.rz * 32 + lz);
    const ents = opts.entities === false ? new Map() : readEntityRegion(dim.dir, reg.rx, reg.rz, inRange);
    const done = new Set();
    for (const c of anvil.readRegion(reg.file, inRange)) {
      const cx = reg.rx * 32 + c.lx;
      const cz = reg.rz * 32 + c.lz;
      const key = `${c.lx},${c.lz}`;
      done.add(key);
      let text;
      try {
        text = chunkToText(nbt.parse(c.data).tag.value, ents.has(key) ? ents.get(key).items : null);
      } catch (e) {
        throw new Error(`${dim.id} チャンク(${cx},${cz}): ${e.message}`);
      }
      text.chunk = [cx, cz]; // リージョン内の位置を正とする
      yield { cx, cz, text };
    }
    for (const [key, e] of ents) {
      if (done.has(key) || e.items.length === 0) continue;
      const [lx, lz] = key.split(',').map(Number);
      const cx = reg.rx * 32 + lx;
      const cz = reg.rz * 32 + lz;
      yield { cx, cz, text: entitiesOnlyToText(cx, cz, e.dataVersion, e.items) };
    }
  }
}

// ---------------------------------------------------------------- パス

const textDimDir = (textDir, id) => {
  checkDimId(id);
  const i = id.indexOf(':');
  return path.join(textDir, 'dimensions', id.slice(0, i), ...id.slice(i + 1).split('/'));
};
const chunkRel = (cx, cz) => path.join('chunks', `r.${cx >> 5}.${cz >> 5}`, `c.${cx}.${cz}.json`);
const writeFile = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

// ---------------------------------------------------------------- level.dat / data

function levelToSnbt(worldDir, keepPlayer) {
  const file = path.join(worldDir, 'level.dat');
  if (!fs.existsSync(file)) throw new Error('level.dat が見つかりません: ' + file);
  const root = nbt.parse(fs.readFileSync(file)).tag;
  const data = root.value.get('Data');
  if (!keepPlayer && data && data.value.has('Player')) data.value.delete('Player'); // 個人情報なので既定では含めない
  return { root, snbt: snbt.stringify(root, true) + '\n' };
}

/** マップのファイルか（旧: map_<番号>.dat、新しい配置を考えて maps/ フォルダ内も含める） */
const isMapFile = (rel) => /(^|\/)map_\d+\.dat$/.test(rel) || /(^|\/)maps\//.test(rel);

function listDatFiles(dir) {
  const out = [];
  if (!hasDir(dir)) return out;
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      if (fs.statSync(full).isDirectory()) walk(full, [...rel, name]);
      else if (name.endsWith('.dat')) out.push({ full, rel: [...rel, name].join('/') });
    }
  };
  walk(dir, []);
  return out;
}

// ---------------------------------------------------------------- エクスポート

function exportWorld(worldDir, textDir, opts = {}) {
  if (bedrock().isBedrockDir(worldDir)) return bedrock().exportBedrock(worldDir, textDir, opts);
  const found = findDimensions(worldDir);
  let dims = found.dims;
  if (opts.dimensions && opts.dimensions.length) {
    dims = dims.filter((d) => opts.dimensions.includes(d.id));
    const missing = opts.dimensions.filter((id) => !dims.some((d) => d.id === id));
    if (missing.length) throw new Error('指定したディメンションが見つかりません: ' + missing.join(', '));
  }
  if (dims.length === 0) throw new Error('ワールドが見つかりません（region フォルダがありません）: ' + worldDir);

  const marker = path.join(textDir, 'world.json');
  if (!isEffectivelyEmpty(textDir) && !fs.existsSync(marker) && !opts.force) {
    throw new Error(`出力先が空ではなく、world.json もありません。誤って消さないよう中止しました: ${textDir} (上書きするなら --force)`);
  }
  for (const n of ['world.json', 'level.snbt', 'data', 'dimensions']) {
    fs.rmSync(path.join(textDir, n), { recursive: true, force: true });
  }
  fs.mkdirSync(textDir, { recursive: true });

  const level = levelToSnbt(worldDir, opts.keepPlayer);
  writeFile(path.join(textDir, 'level.snbt'), level.snbt);
  const ld = level.root.value.get('Data');
  const dataVersion = ld && ld.value.has('DataVersion') ? ld.value.get('DataVersion').value : null;

  // data/ は、ワールドを開くのに必要なファイルを含む（26.x では world_gen_settings.dat。無いとクライアントが
  // 「Overworld settings missing」で開けない）。--no-data で除くのは、容量の大きいマップだけ。
  const dataFiles = listDatFiles(path.join(worldDir, 'data'));
  // Paper(26.x)は、オーバーワールドのデータを dimensions/minecraft/overworld/data/ に置く。普通のクライアントは
  // ワールド直下の data/ を読むので、直下に無いファイルだけを、直下の data/ として取り込む（paper/ 以下は Paper 専用なので除く）。
  const have = new Set(dataFiles.map((f) => f.rel));
  for (const f of listDatFiles(path.join(worldDir, 'dimensions', 'minecraft', 'overworld', 'data'))) {
    if (!have.has(f.rel) && !f.rel.startsWith('paper/')) dataFiles.push(f);
  }
  for (const f of dataFiles) {
    if (opts.data === false && isMapFile(f.rel)) continue;
    if (!opts.keepPlayer && /(^|\/)scoreboard\.dat$/.test(f.rel)) continue; // プレイヤー名を含むので既定では除く
    const t = nbt.parse(fs.readFileSync(f.full)).tag;
    writeFile(path.join(textDir, 'data', f.rel.replace(/\.dat$/, '.snbt')), snbt.stringify(t, true) + '\n');
  }

  const stats = {};
  for (const dim of dims) {
    let n = 0;
    for (const { cx, cz, text } of iterDimensionChunks(dim, opts)) {
      writeFile(path.join(textDimDir(textDir, dim.id), chunkRel(cx, cz)), pretty(text) + '\n');
      n++;
    }
    stats[dim.id] = n;
    log(`  ${dim.id}: ${n} チャンク`);
  }
  const meta = { format: FORMAT, dataVersion, layout: found.layout, dimensions: dims.map((d) => d.id) };
  if (opts.range) meta.range = specOf(opts.range);
  if (opts.data === false) meta.noData = true; // マップを含めない設定も記録する（次回以降の既定になる）
  if (opts.dimensions && opts.dimensions.length) meta.onlyDimensions = [...opts.dimensions]; // 対象のディメンションも記録する
  writeFile(marker, pretty(meta) + '\n');
  return stats;
}

// ---------------------------------------------------------------- テキストの走査

function readMeta(textDir) {
  const file = path.join(textDir, 'world.json');
  if (!fs.existsSync(file)) throw new Error('world.json が見つかりません: ' + textDir);
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (meta.format !== FORMAT) throw new Error(`未対応のformatです: ${meta.format} (このツールは ${FORMAT})`);
  if (!Array.isArray(meta.dimensions)) throw new Error('world.json: dimensions がありません');
  meta.dimensions.forEach(checkDimId);
  return meta;
}

const CHUNK_FILE_RE = /^c\.(-?\d+)\.(-?\d+)\.json$/;
const REGION_DIR_RE = /^r\.(-?\d+)\.(-?\d+)$/;

/**
 * 1リージョン分のチャンクファイルを { cx, cz, file, text } の配列で返す（ファイル名と中身の整合性も検査）。
 * ranges（範囲の配列）を渡すと、そのどれかから外れたチャンクファイルがあればエラーにする。
 */
function* iterTextRegions(dimTextDir, ranges = []) {
  const base = path.join(dimTextDir, 'chunks');
  if (!hasDir(base)) return;
  for (const rname of fs.readdirSync(base).sort()) {
    const rm = REGION_DIR_RE.exec(rname);
    if (!rm || !hasDir(path.join(base, rname))) throw new Error(`想定外のフォルダ/ファイルです: ${path.join(base, rname)}`);
    const rx = Number(rm[1]);
    const rz = Number(rm[2]);
    const chunks = [];
    for (const fname of fs.readdirSync(path.join(base, rname)).sort()) {
      const file = path.join(base, rname, fname);
      const cm = CHUNK_FILE_RE.exec(fname);
      if (!cm) throw new Error(`想定外のファイル名です: ${file}`);
      const cx = Number(cm[1]);
      const cz = Number(cm[2]);
      if ((cx >> 5) !== rx || (cz >> 5) !== rz) throw new Error(`${file}: 置き場所のリージョンと座標が一致しません`);
      if (!inAll(ranges, cx, cz)) throw new Error(`${file}: 許可された範囲の外のチャンクです`);
      let text;
      try {
        text = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e) {
        throw new Error(`${file}: JSONとして読めません (${e.message})`);
      }
      if (!Array.isArray(text.chunk) || text.chunk[0] !== cx || text.chunk[1] !== cz) {
        throw new Error(`${file}: ファイル名と中身のchunk座標が一致しません`);
      }
      chunks.push({ cx, cz, file, text });
    }
    yield { rx, rz, chunks };
  }
}

// ---------------------------------------------------------------- インポート

function importWorld(textDir, worldDir, opts = {}) {
  const meta = readMeta(textDir);
  const dimProblems = dimensionProblems(textDir, meta, opts);
  if (dimProblems.length) throw new Error(dimProblems[0]);
  if (meta.edition === 'bedrock') return bedrock().importBedrock(textDir, worldDir, opts, [rangeFromMeta(meta), opts.range]);
  const ranges = [rangeFromMeta(meta), opts.range]; // world.json に記録された範囲と、指定された範囲の両方を守る
  const layout = opts.layout || meta.layout || 'dimensions';
  if (layout !== 'legacy' && layout !== 'dimensions') throw new Error('layoutは legacy か dimensions を指定してください');
  if (fs.existsSync(worldDir) && fs.readdirSync(worldDir).length > 0 && !opts.force) {
    throw new Error(`出力先が空ではありません。上書きするなら --force を付けてください: ${worldDir}`);
  }
  fs.mkdirSync(worldDir, { recursive: true });

  const levelFile = path.join(textDir, 'level.snbt');
  if (!fs.existsSync(levelFile)) throw new Error('level.snbt が見つかりません');
  const level = snbt.parse(fs.readFileSync(levelFile, 'utf8'));
  fs.writeFileSync(path.join(worldDir, 'level.dat'), zlib.gzipSync(nbt.serialize(level)));

  for (const f of listSnbtFiles(path.join(textDir, 'data'))) {
    const t = snbt.parse(fs.readFileSync(f.full, 'utf8'));
    writeFile(path.join(worldDir, 'data', f.rel.replace(/\.snbt$/, '.dat')), zlib.gzipSync(nbt.serialize(t)));
  }

  const stats = {};
  for (const id of meta.dimensions) {
    const out = dimensionPath(worldDir, id, layout);
    let n = 0;
    for (const reg of iterTextRegions(textDimDir(textDir, id), ranges)) {
      const terrain = [];
      const entities = [];
      for (const c of reg.chunks) {
        let conv;
        try {
          conv = chunkFromText(c.text);
        } catch (e) {
          throw new Error(`${c.file}: ${e.message}`);
        }
        const lx = c.cx - reg.rx * 32;
        const lz = c.cz - reg.rz * 32;
        if (conv.terrain) terrain.push({ lx, lz, data: nbt.serialize(nbt.compound(conv.terrain)) });
        if (conv.entities) entities.push({ lx, lz, data: nbt.serialize(nbt.compound(entitiesToNbt(conv.entities))) });
        n++;
      }
      if (terrain.length) {
        fs.mkdirSync(path.join(out, 'region'), { recursive: true });
        anvil.writeRegion(path.join(out, 'region', `r.${reg.rx}.${reg.rz}.mca`), terrain);
      }
      if (entities.length) {
        fs.mkdirSync(path.join(out, 'entities'), { recursive: true });
        anvil.writeRegion(path.join(out, 'entities', `r.${reg.rx}.${reg.rz}.mca`), entities);
      }
    }
    stats[id] = n;
    log(`  ${id}: ${n} チャンク`);
  }
  return stats;
}

function listSnbtFiles(dir) {
  const out = [];
  if (!hasDir(dir)) return out;
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      if (fs.statSync(full).isDirectory()) walk(full, [...rel, name]);
      else if (name.endsWith('.snbt')) out.push({ full, rel: [...rel, name].join('/') });
    }
  };
  walk(dir, []);
  return out;
}

// ---------------------------------------------------------------- 検証

/** テキストフォルダだけを検査する（PRのチェック用）。問題の一覧を返す */
function validateText(textDir, opts = {}) {
  const problems = [];
  let chunks = 0;
  let meta;
  try { meta = readMeta(textDir); } catch (e) { return { problems: [e.message], chunks }; }
  let ranges;
  try { ranges = [rangeFromMeta(meta), opts.range]; } catch (e) { return { problems: [e.message], chunks }; }
  const dimProblems = dimensionProblems(textDir, meta, opts);
  if (meta.edition === 'bedrock') {
    const r = bedrock().validateBedrock(textDir, ranges);
    return { problems: [...dimProblems, ...r.problems], chunks: r.chunks };
  }
  problems.push(...dimProblems);
  try {
    snbt.parse(fs.readFileSync(path.join(textDir, 'level.snbt'), 'utf8'));
  } catch (e) { problems.push(`level.snbt: ${e.message}`); }
  for (const f of listSnbtFiles(path.join(textDir, 'data'))) {
    try { snbt.parse(fs.readFileSync(f.full, 'utf8')); } catch (e) { problems.push(`${f.full}: ${e.message}`); }
  }
  const lists = allowedLists(meta, opts);
  for (const id of meta.dimensions) {
    if (!lists.every((l) => l.includes(id))) continue; // 許可されていないディメンションは、上で指摘済みなので中身は見ない
    const dimDir = textDimDir(textDir, id);
    try {
      for (const reg of iterTextRegions(dimDir, ranges)) {
        for (const c of reg.chunks) {
          chunks++;
          try { chunkFromText(c.text); } catch (e) { problems.push(`${c.file}: ${e.message}`); }
        }
      }
    } catch (e) { problems.push(e.message); }
  }
  return { problems, chunks };
}

/**
 * テキストのチャンクファイルの整形を、ツールが出力する形（pretty）にそろえる。手で編集された・別の整形のJSONを、
 * 差分が出ない形にするため。中身は変えない。戻り値: { total, rewritten }
 */
function normalizeText(textDir) {
  const meta = readMeta(textDir);
  let total = 0;
  let rewritten = 0;
  for (const id of meta.dimensions) {
    for (const reg of iterTextRegions(textDimDir(textDir, id))) {
      for (const c of reg.chunks) {
        total++;
        const want = pretty(c.text) + '\n';
        if (fs.readFileSync(c.file, 'utf8') !== want) {
          fs.writeFileSync(c.file, want);
          rewritten++;
        }
      }
    }
  }
  return { total, rewritten };
}

/** ワールドとテキストの内容が一致するか確認する（ワールド側から再生成して比較） */
function verify(worldDir, textDir, opts = {}) {
  const meta = readMeta(textDir);
  if (meta.edition === 'bedrock' || bedrock().isBedrockDir(worldDir)) {
    if (meta.edition !== 'bedrock' || !bedrock().isBedrockDir(worldDir)) throw new Error('ワールドとテキストの版(Java/Bedrock)が違います');
    return bedrock().verifyBedrock(worldDir, textDir, opts);
  }
  const { dims } = findDimensions(worldDir);
  const diffs = [];
  const seenIds = new Set();
  for (const dim of dims) {
    if (opts.dimensions && opts.dimensions.length && !opts.dimensions.includes(dim.id)) continue;
    seenIds.add(dim.id);
    if (!meta.dimensions.includes(dim.id)) { diffs.push(`${dim.id}: テキスト側に存在しません`); continue; }
    const dimDir = textDimDir(textDir, dim.id);
    const expected = new Set();
    for (const { cx, cz, text } of iterDimensionChunks(dim, opts)) {
      const rel = chunkRel(cx, cz);
      expected.add(rel);
      const file = path.join(dimDir, rel);
      if (!fs.existsSync(file)) { diffs.push(`${dim.id} ${rel}: テキスト側にありません`); continue; }
      const actual = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isDeepStrictEqual(actual, JSON.parse(JSON.stringify(text)))) diffs.push(`${dim.id} ${rel}: 内容が違います`);
    }
    for (const reg of iterTextRegions(dimDir)) {
      for (const c of reg.chunks) {
        if (!expected.has(chunkRel(c.cx, c.cz))) diffs.push(`${dim.id} ${chunkRel(c.cx, c.cz)}: ワールド側にありません`);
      }
    }
  }
  for (const id of meta.dimensions) {
    if (!seenIds.has(id) && !(opts.dimensions && opts.dimensions.length)) diffs.push(`${id}: ワールド側に存在しません`);
  }
  const level = levelToSnbt(worldDir, opts.keepPlayer).snbt;
  const levelFile = path.join(textDir, 'level.snbt');
  if (!fs.existsSync(levelFile) || fs.readFileSync(levelFile, 'utf8') !== level) diffs.push('level.snbt: 内容が違います');
  return diffs;
}

module.exports = { isEffectivelyEmpty, exportWorld, importWorld, validateText, normalizeText, verify, findDimensions, dimensionPath, FORMAT, readMeta, iterTextRegions, textDimDir, chunkRel, writeFile };
