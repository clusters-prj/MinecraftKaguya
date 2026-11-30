'use strict';
// NBT のバイナリ読み書き（外部依存なし）。
//
// メモリ上の表現:
//   タグ      = { type: 'int', value: 5 }
//   compound  = { type: 'compound', value: Map<string, タグ> }
//   list      = { type: 'list', value: { type: 要素の型名, items: [生の値...] } }
//   生の値    = byte/short/int/float/double → number, long → BigInt, string → string,
//               compound → Map, list → { type, items }, byteArray → Int8Array,
//               intArray → Int32Array, longArray → BigInt64Array
const zlib = require('zlib');
const os = require('os');

if (os.endianness() !== 'LE') {
  throw new Error('このツールはリトルエンディアンのCPUでのみ動作します');
}

const TYPE_NAMES = ['end', 'byte', 'short', 'int', 'long', 'float', 'double',
  'byteArray', 'string', 'list', 'compound', 'intArray', 'longArray'];
const TYPE_IDS = Object.fromEntries(TYPE_NAMES.map((n, i) => [n, i]));
const MAX_DEPTH = 512;

class Reader {
  constructor(buf, le = false) { this.buf = buf; this.pos = 0; this.le = le; }
  need(n) {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('NBT: データが途中で終わっています');
  }
  u8() { this.need(1); return this.buf[this.pos++]; }
  i8() { this.need(1); return this.buf.readInt8(this.pos++); }
  u16() { this.need(2); const v = this.le ? this.buf.readUInt16LE(this.pos) : this.buf.readUInt16BE(this.pos); this.pos += 2; return v; }
  i16() { this.need(2); const v = this.le ? this.buf.readInt16LE(this.pos) : this.buf.readInt16BE(this.pos); this.pos += 2; return v; }
  i32() { this.need(4); const v = this.le ? this.buf.readInt32LE(this.pos) : this.buf.readInt32BE(this.pos); this.pos += 4; return v; }
  i64() { this.need(8); const v = this.le ? this.buf.readBigInt64LE(this.pos) : this.buf.readBigInt64BE(this.pos); this.pos += 8; return v; }
  f32() { this.need(4); const v = this.le ? this.buf.readFloatLE(this.pos) : this.buf.readFloatBE(this.pos); this.pos += 4; return v; }
  f64() { this.need(8); const v = this.le ? this.buf.readDoubleLE(this.pos) : this.buf.readDoubleBE(this.pos); this.pos += 8; return v; }
  string() {
    const len = this.u16();
    this.need(len);
    const s = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len;
    return s;
  }
}

function readPayload(r, typeId, depth) {
  if (depth > MAX_DEPTH) throw new Error('NBT: ネストが深すぎます');
  switch (typeId) {
    case 1: return r.i8();
    case 2: return r.i16();
    case 3: return r.i32();
    case 4: return r.i64();
    case 5: return r.f32();
    case 6: return r.f64();
    case 7: {
      const len = r.i32();
      r.need(len);
      const a = new Int8Array(len);
      for (let i = 0; i < len; i++) a[i] = r.buf.readInt8(r.pos + i);
      r.pos += len;
      return a;
    }
    case 8: return r.string();
    case 9: {
      const elem = r.u8();
      const len = r.i32();
      if (len < 0) throw new Error('NBT: listの長さが不正です');
      if (len > 0 && (elem === 0 || elem > 12)) throw new Error('NBT: listの要素型が不正です');
      const items = new Array(len);
      for (let i = 0; i < len; i++) items[i] = readPayload(r, elem, depth + 1);
      return { type: TYPE_NAMES[elem], items };
    }
    case 10: {
      const m = new Map();
      for (;;) {
        const t = r.u8();
        if (t === 0) break;
        if (t > 12) throw new Error('NBT: タグ型が不正です: ' + t);
        const name = r.string();
        m.set(name, { type: TYPE_NAMES[t], value: readPayload(r, t, depth + 1) });
      }
      return m;
    }
    case 11: {
      const len = r.i32();
      r.need(len * 4);
      const a = new Int32Array(len);
      for (let i = 0; i < len; i++) a[i] = r.i32();
      return a;
    }
    case 12: {
      const len = r.i32();
      r.need(len * 8);
      const a = new BigInt64Array(len);
      for (let i = 0; i < len; i++) a[i] = r.i64();
      return a;
    }
    default:
      throw new Error('NBT: 未知のタグ型: ' + typeId);
  }
}

/**
 * バッファを解析し、ルートの { name, tag } を返す。
 * 既定はJava版(ビッグエンディアン。gzip / zlib / 非圧縮を自動判定)。{ le: true } でBedrock版(リトルエンディアン・非圧縮)。
 */
function parse(input, opts = {}) {
  let buf = input;
  if (!opts.le) {
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    else if (buf.length >= 2 && buf[0] === 0x78) buf = zlib.inflateSync(buf);
  }
  return readRoot(new Reader(buf, !!opts.le));
}

function readRoot(r) {
  const t = r.u8();
  if (t !== 10) throw new Error('NBT: ルートがcompoundではありません');
  const name = r.string();
  return { name, tag: { type: 'compound', value: readPayload(r, 10, 0) } };
}

/** buf の pos からルートcompoundを1つ読み、{ name, tag, pos(読み終えた位置) } を返す */
function parseAt(buf, pos, opts = { le: true }) {
  const r = new Reader(buf, !!opts.le);
  r.pos = pos;
  const root = readRoot(r);
  return { ...root, pos: r.pos };
}

/** Bedrock版のように、ルートcompoundが複数連続しているバッファを全部読む（リトルエンディアン） */
function parseSequence(input, opts = { le: true }) {
  const r = new Reader(input, !!opts.le);
  const out = [];
  while (r.pos < input.length) out.push(readRoot(r));
  return out;
}

class Writer {
  constructor(le = false) { this.buf = Buffer.allocUnsafe(1024); this.pos = 0; this.le = le; }
  ensure(n) {
    if (this.pos + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + n) size *= 2;
    const nb = Buffer.allocUnsafe(size);
    this.buf.copy(nb, 0, 0, this.pos);
    this.buf = nb;
  }
  u8(v) { this.ensure(1); this.buf[this.pos++] = v; }
  i8(v) { this.ensure(1); this.buf.writeInt8(v, this.pos++); }
  i16(v) { this.ensure(2); if (this.le) this.buf.writeInt16LE(v, this.pos); else this.buf.writeInt16BE(v, this.pos); this.pos += 2; }
  i32(v) { this.ensure(4); if (this.le) this.buf.writeInt32LE(v, this.pos); else this.buf.writeInt32BE(v, this.pos); this.pos += 4; }
  i64(v) { this.ensure(8); if (this.le) this.buf.writeBigInt64LE(v, this.pos); else this.buf.writeBigInt64BE(v, this.pos); this.pos += 8; }
  f32(v) { this.ensure(4); if (this.le) this.buf.writeFloatLE(v, this.pos); else this.buf.writeFloatBE(v, this.pos); this.pos += 4; }
  f64(v) { this.ensure(8); if (this.le) this.buf.writeDoubleLE(v, this.pos); else this.buf.writeDoubleBE(v, this.pos); this.pos += 8; }
  string(s) {
    const len = Buffer.byteLength(s, 'utf8');
    if (len > 0xffff) throw new Error('NBT: 文字列が長すぎます');
    this.ensure(2 + len);
    if (this.le) this.buf.writeUInt16LE(len, this.pos); else this.buf.writeUInt16BE(len, this.pos);
    this.pos += 2;
    this.buf.write(s, this.pos, 'utf8');
    this.pos += len;
  }
  result() { return this.buf.subarray(0, this.pos); }
}

function writePayload(w, type, value) {
  switch (type) {
    case 'byte': w.i8(value); break;
    case 'short': w.i16(value); break;
    case 'int': w.i32(value); break;
    case 'long': w.i64(BigInt.asIntN(64, BigInt(value))); break;
    case 'float': w.f32(value); break;
    case 'double': w.f64(value); break;
    case 'byteArray':
      w.i32(value.length);
      for (let i = 0; i < value.length; i++) w.i8(value[i]);
      break;
    case 'string': w.string(value); break;
    case 'list':
      if (value.items.length === 0) { w.u8(0); w.i32(0); break; }
      w.u8(TYPE_IDS[value.type]);
      w.i32(value.items.length);
      for (const it of value.items) writePayload(w, value.type, it);
      break;
    case 'compound':
      for (const [k, t] of value) {
        w.u8(TYPE_IDS[t.type]);
        w.string(k);
        writePayload(w, t.type, t.value);
      }
      w.u8(0);
      break;
    case 'intArray':
      w.i32(value.length);
      for (let i = 0; i < value.length; i++) w.i32(value[i]);
      break;
    case 'longArray':
      w.i32(value.length);
      for (let i = 0; i < value.length; i++) w.i64(value[i]);
      break;
    default:
      throw new Error('NBT: 未知のタグ型: ' + type);
  }
}

/** ルートcompoundを非圧縮のバイナリにする。{ le: true } でBedrock版(リトルエンディアン) */
function serialize(rootTag, name = '', opts = {}) {
  if (rootTag.type !== 'compound') throw new Error('NBT: ルートはcompoundである必要があります');
  const w = new Writer(!!opts.le);
  w.u8(10);
  w.string(name);
  writePayload(w, 'compound', rootTag.value);
  return w.result();
}

const compound = (map) => ({ type: 'compound', value: map instanceof Map ? map : new Map(Object.entries(map)) });
const tag = (type, value) => ({ type, value });

module.exports = { TYPE_NAMES, TYPE_IDS, parse, parseAt, parseSequence, serialize, compound, tag };
