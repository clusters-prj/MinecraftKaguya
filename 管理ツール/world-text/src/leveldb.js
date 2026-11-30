'use strict';
// LevelDB（Bedrock版ワールドの db/ フォルダ）の最小限の読み書き。外部依存なし。
//
// 読み取り: CURRENT → MANIFEST で有効な .ldb を判定し、.ldb と .log を全部読んで、
//           同じキーは最新のシーケンス番号を採用し、削除マーカーのキーは除く。
//           ブロックの圧縮は 0=なし / 1=Snappy / 2=zlib / 4=raw deflate（Bedrockの独自拡張）に対応。
// 書き込み: 単一テーブル(.ldb) + MANIFEST + CURRENT + 空のログを作る。ブロックは既定でraw deflate(種別4。
//           実機のBedrockが書く形式)で圧縮する。compress:false なら無圧縮（標準のLevelDBでも読める）。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]);
const COMPARATOR = 'leveldb.BytewiseComparator';

// ---------------------------------------------------------------- 共通

function readVarint(buf, pos) {
  let result = 0;
  let mul = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) throw new Error('LevelDB: varintが途中で終わっています');
    const b = buf[pos++];
    result += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) return [result, pos];
    mul *= 128;
  }
  throw new Error('LevelDB: varintが長すぎます');
}

function varint(n) {
  const out = [];
  while (n >= 128) { out.push((n % 128) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32c(...bufs) {
  let c = 0xffffffff;
  for (const b of bufs) for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const maskCrc = (crc) => ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0;

// ---------------------------------------------------------------- Snappy（展開のみ）

function snappyDecompress(src) {
  let [len, pos] = readVarint(src, 0);
  const out = Buffer.alloc(len);
  let o = 0;
  while (pos < src.length) {
    const tag = src[pos++];
    const kind = tag & 3;
    if (kind === 0) {
      let n = tag >> 2;
      if (n >= 60) {
        const extra = n - 59;
        n = 0;
        for (let i = 0; i < extra; i++) n += src[pos++] * 2 ** (8 * i);
      }
      n += 1;
      if (pos + n > src.length || o + n > len) throw new Error('Snappy: リテラルが範囲外です');
      src.copy(out, o, pos, pos + n);
      pos += n; o += n;
    } else {
      let n; let off;
      if (kind === 1) { n = ((tag >> 2) & 7) + 4; off = ((tag >> 5) << 8) | src[pos++]; }
      else if (kind === 2) { n = (tag >> 2) + 1; off = src.readUInt16LE(pos); pos += 2; }
      else { n = (tag >> 2) + 1; off = src.readUInt32LE(pos); pos += 4; }
      if (off === 0 || off > o || o + n > len) throw new Error('Snappy: コピーが範囲外です');
      for (let i = 0; i < n; i++) { out[o] = out[o - off]; o++; }
    }
  }
  if (o !== len) throw new Error('Snappy: 展開後の長さが合いません');
  return out;
}

// ---------------------------------------------------------------- テーブル(.ldb)の読み取り

function readBlock(buf, offset, size) {
  if (offset + size + 5 > buf.length) throw new Error('LevelDB: ブロックがファイルの範囲外です');
  const data = buf.subarray(offset, offset + size);
  const type = buf[offset + size];
  switch (type) {
    case 0: return data;
    case 1: return snappyDecompress(data);
    case 2: return zlib.inflateSync(data);
    case 4: return zlib.inflateRawSync(data);
    default: throw new Error('LevelDB: 未知のブロック圧縮方式: ' + type);
  }
}

function* blockEntries(block) {
  if (block.length < 4) throw new Error('LevelDB: ブロックが短すぎます');
  const nRestarts = block.readUInt32LE(block.length - 4);
  const end = block.length - 4 - nRestarts * 4;
  if (end < 0) throw new Error('LevelDB: ブロックのrestart配列が不正です');
  let pos = 0;
  let key = Buffer.alloc(0);
  while (pos < end) {
    let shared; let unshared; let vlen;
    [shared, pos] = readVarint(block, pos);
    [unshared, pos] = readVarint(block, pos);
    [vlen, pos] = readVarint(block, pos);
    if (shared > key.length || pos + unshared + vlen > end) throw new Error('LevelDB: ブロックのエントリが不正です');
    key = Buffer.concat([key.subarray(0, shared), block.subarray(pos, pos + unshared)]);
    pos += unshared;
    yield { key, value: block.subarray(pos, pos + vlen) };
    pos += vlen;
  }
}

function* readTable(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 48 || !buf.subarray(buf.length - 8).equals(MAGIC)) {
    throw new Error(`${path.basename(file)}: LevelDBのテーブルではありません`);
  }
  let p = buf.length - 48;
  let moff; let msize; let ioff; let isize;
  [moff, p] = readVarint(buf, p);
  [msize, p] = readVarint(buf, p);
  [ioff, p] = readVarint(buf, p);
  [isize, p] = readVarint(buf, p);
  const index = readBlock(buf, ioff, isize);
  for (const h of blockEntries(index)) {
    let off; let size; let q = 0;
    [off, q] = readVarint(h.value, q);
    [size, q] = readVarint(h.value, q);
    for (const e of blockEntries(readBlock(buf, off, size))) {
      const k = e.key;
      if (k.length < 8) throw new Error('LevelDB: 内部キーが短すぎます');
      const lo = k.readUInt32LE(k.length - 8);
      const hi = k.readUInt32LE(k.length - 4);
      yield { key: k.subarray(0, k.length - 8), seq: (lo >>> 8) + hi * 0x1000000, type: lo & 0xff, value: e.value };
    }
  }
}

// ---------------------------------------------------------------- ログ(.log / MANIFEST)の読み取り

const LOG_BLOCK = 32768;

/** ログ形式のファイルを、論理レコードごとに返す */
function* readLogRecords(buf) {
  let pos = 0;
  let pending = null;
  while (pos < buf.length) {
    const left = LOG_BLOCK - (pos % LOG_BLOCK);
    if (left < 7) { pos += left; continue; }
    if (pos + 7 > buf.length) break;
    const len = buf.readUInt16LE(pos + 4);
    const type = buf[pos + 6];
    if (type === 0 && len === 0) { pos += left; continue; } // ブロック末尾の空きや事前確保領域
    if (pos + 7 + len > buf.length) break; // 書きかけの末尾は捨てる
    const data = buf.subarray(pos + 7, pos + 7 + len);
    pos += 7 + len;
    if (type === 1) { yield data; pending = null; }
    else if (type === 2) pending = [data];
    else if (type === 3 && pending) pending.push(data);
    else if (type === 4 && pending) { pending.push(data); yield Buffer.concat(pending); pending = null; }
    else throw new Error('LevelDB: ログのレコード種別が不正です');
  }
}

function* readWriteBatch(rec) {
  if (rec.length < 12) return;
  let seq = rec.readUInt32LE(0) + rec.readUInt32LE(4) * 2 ** 32;
  const count = rec.readUInt32LE(8);
  let pos = 12;
  for (let i = 0; i < count; i++) {
    const type = rec[pos++];
    let klen; let vlen;
    [klen, pos] = readVarint(rec, pos);
    const key = rec.subarray(pos, pos + klen);
    pos += klen;
    let value = Buffer.alloc(0);
    if (type === 1) {
      [vlen, pos] = readVarint(rec, pos);
      value = rec.subarray(pos, pos + vlen);
      pos += vlen;
    }
    yield { key, seq: seq++, type, value };
  }
}

function parseVersionEdit(rec, state) {
  let pos = 0;
  const str = () => { let n; [n, pos] = readVarint(rec, pos); const s = rec.subarray(pos, pos + n); pos += n; return s; };
  while (pos < rec.length) {
    let tag; let a; let b; let c;
    [tag, pos] = readVarint(rec, pos);
    switch (tag) {
      case 1: str(); break;
      case 2: [a, pos] = readVarint(rec, pos); state.logNumber = a; break;
      case 3: [a, pos] = readVarint(rec, pos); break;
      case 4: [a, pos] = readVarint(rec, pos); break;
      case 5: [a, pos] = readVarint(rec, pos); str(); break;
      case 6: [a, pos] = readVarint(rec, pos); [b, pos] = readVarint(rec, pos); state.files.delete(b); break;
      case 7:
        [a, pos] = readVarint(rec, pos); [b, pos] = readVarint(rec, pos); [c, pos] = readVarint(rec, pos);
        str(); str();
        state.files.add(b);
        break;
      case 9: [a, pos] = readVarint(rec, pos); state.prevLogNumber = a; break;
      default: throw new Error('LevelDB: MANIFESTのタグが不正です: ' + tag);
    }
  }
}

/** db フォルダの全キー・値を返す: [{ key: Buffer, value: Buffer }]（キーの昇順） */
function readDb(dir) {
  const currentFile = path.join(dir, 'CURRENT');
  if (!fs.existsSync(currentFile)) throw new Error('LevelDBのCURRENTがありません: ' + dir);
  const manifestName = fs.readFileSync(currentFile, 'utf8').trim();
  const state = { files: new Set(), logNumber: 0, prevLogNumber: 0 };
  for (const rec of readLogRecords(fs.readFileSync(path.join(dir, manifestName)))) parseVersionEdit(rec, state);

  const latest = new Map(); // キー(latin1文字列) → { seq, type, key, value }
  const take = (e) => {
    const id = e.key.toString('latin1');
    const cur = latest.get(id);
    if (!cur || e.seq >= cur.seq) latest.set(id, { seq: e.seq, type: e.type, key: Buffer.from(e.key), value: Buffer.from(e.value) });
  };

  for (const num of state.files) {
    const base = String(num).padStart(6, '0');
    const file = ['.ldb', '.sst'].map((x) => path.join(dir, base + x)).find((f) => fs.existsSync(f));
    if (!file) throw new Error(`LevelDB: MANIFESTにあるテーブル ${base} が見つかりません`);
    for (const e of readTable(file)) take(e);
  }
  for (const name of fs.readdirSync(dir)) {
    const m = /^(\d+)\.log$/.exec(name);
    if (!m) continue;
    const num = Number(m[1]);
    if (num < state.logNumber && num !== state.prevLogNumber) continue; // 古いログは反映済み
    for (const rec of readLogRecords(fs.readFileSync(path.join(dir, name)))) {
      for (const e of readWriteBatch(rec)) take(e);
    }
  }
  return Array.from(latest.values()).filter((e) => e.type === 1)
    .map((e) => ({ key: e.key, value: e.value })).sort((a, b) => Buffer.compare(a.key, b.key));
}

// ---------------------------------------------------------------- 書き込み

function buildBlock(entries, restartInterval) {
  const parts = [];
  const restarts = [];
  let prev = Buffer.alloc(0);
  let size = 0;
  entries.forEach((e, i) => {
    let shared = 0;
    if (i % restartInterval === 0) restarts.push(size);
    else while (shared < prev.length && shared < e.key.length && prev[shared] === e.key[shared]) shared++;
    const head = Buffer.concat([varint(shared), varint(e.key.length - shared), varint(e.value.length)]);
    const chunk = Buffer.concat([head, e.key.subarray(shared), e.value]);
    parts.push(chunk);
    size += chunk.length;
    prev = e.key;
  });
  if (restarts.length === 0) restarts.push(0);
  const tail = Buffer.alloc(restarts.length * 4 + 4);
  restarts.forEach((r, i) => tail.writeUInt32LE(r, i * 4));
  tail.writeUInt32LE(restarts.length, restarts.length * 4);
  return Buffer.concat([...parts, tail]);
}

function internalKey(key, seq) {
  const t = Buffer.alloc(8);
  t.writeUInt32LE(((seq % 0x1000000) * 256 + 1) >>> 0, 0); // 下位: seq の下位24bit<<8 | type(1=Value)
  t.writeUInt32LE(Math.floor(seq / 0x1000000), 4);
  return Buffer.concat([key, t]);
}

function buildTable(sorted, compress) {
  const out = [];
  let offset = 0;
  const writeBlock = (raw) => {
    let contents = raw;
    let type = 0;
    if (compress) {
      const z = zlib.deflateRawSync(raw);
      if (z.length < raw.length - raw.length / 8) { contents = z; type = 4; } // leveldbと同じく、1/8以上縮むときだけ圧縮
    }
    const trailer = Buffer.alloc(5);
    trailer[0] = type;
    trailer.writeUInt32LE(maskCrc(crc32c(contents, trailer.subarray(0, 1))), 1);
    out.push(contents, trailer);
    const handle = { offset, size: contents.length };
    offset += contents.length + 5;
    return handle;
  };

  const index = [];
  let batch = [];
  let batchSize = 0;
  let seq = 0;
  let smallest = null;
  let largest = null;
  const flush = () => {
    if (!batch.length) return;
    const handle = writeBlock(buildBlock(batch, 16));
    index.push({ key: batch[batch.length - 1].key, value: Buffer.concat([varint(handle.offset), varint(handle.size)]) });
    batch = []; batchSize = 0;
  };
  for (const e of sorted) {
    const k = internalKey(e.key, ++seq);
    if (!smallest) smallest = k;
    largest = k;
    batch.push({ key: k, value: e.value });
    batchSize += k.length + e.value.length + 8;
    if (batchSize >= 4096) flush();
  }
  flush();

  const metaindex = writeBlock(buildBlock([], 16));
  const indexHandle = writeBlock(buildBlock(index, 1));
  const handles = Buffer.concat([varint(metaindex.offset), varint(metaindex.size), varint(indexHandle.offset), varint(indexHandle.size)]);
  const footer = Buffer.alloc(48);
  handles.copy(footer);
  MAGIC.copy(footer, 40);
  out.push(footer);
  return { data: Buffer.concat(out), smallest, largest, lastSeq: seq };
}

function logRecord(data) {
  // 1ブロックに収まる大きさ（MANIFESTの1レコード）だけを想定する
  if (data.length > LOG_BLOCK - 7) throw new Error('LevelDB: MANIFESTのレコードが大きすぎます');
  const head = Buffer.alloc(7);
  head.writeUInt16LE(data.length, 4);
  head[6] = 1;
  head.writeUInt32LE(maskCrc(crc32c(head.subarray(6, 7), data)), 0);
  return Buffer.concat([head, data]);
}

/** entries: [{ key: Buffer, value: Buffer }] を db フォルダとして書き出す。opts.compress=false で無圧縮 */
function writeDb(dir, entries, opts = {}) {
  const sorted = [...entries].sort((a, b) => Buffer.compare(a.key, b.key));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1].key.equals(sorted[i].key)) throw new Error('LevelDB: キーが重複しています: ' + sorted[i].key.toString('latin1'));
  }
  fs.mkdirSync(dir, { recursive: true });
  const TABLE = 3; const LOGN = 4; const MANIFEST = 2;
  const table = buildTable(sorted, opts.compress !== false);
  const base = (n) => String(n).padStart(6, '0');

  const edit = [varint(1), varint(COMPARATOR.length), Buffer.from(COMPARATOR),
    varint(2), varint(LOGN), varint(3), varint(LOGN + 1), varint(4), varint(table.lastSeq)];
  if (sorted.length) {
    edit.push(varint(7), varint(0), varint(TABLE), varint(table.data.length),
      varint(table.smallest.length), table.smallest, varint(table.largest.length), table.largest);
  }
  fs.writeFileSync(path.join(dir, `${base(TABLE)}.ldb`), table.data);
  fs.writeFileSync(path.join(dir, `${base(LOGN)}.log`), Buffer.alloc(0));
  fs.writeFileSync(path.join(dir, `MANIFEST-${base(MANIFEST)}`), logRecord(Buffer.concat(edit)));
  fs.writeFileSync(path.join(dir, 'CURRENT'), `MANIFEST-${base(MANIFEST)}\n`);
}

module.exports = { readDb, writeDb, snappyDecompress, crc32c, maskCrc, _internals: { buildBlock, blockEntries, readVarint, varint, readTable, logRecord, readLogRecords } };
