'use strict';
// Anvil（.mca）リージョンファイルの読み書き。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SECTOR = 4096;
const REGION_RE = /^r\.(-?\d+)\.(-?\d+)\.mca$/;

function listRegionFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const m = REGION_RE.exec(name);
    if (m) out.push({ file: path.join(dir, name), rx: Number(m[1]), rz: Number(m[2]) });
  }
  return out;
}

function inflate(type, data) {
  switch (type) {
    case 1: return zlib.gunzipSync(data);
    case 2: return zlib.inflateSync(data);
    case 3: return data;
    case 4: throw new Error('LZ4圧縮のリージョンは未対応です (server.propertiesのregion-file-compressionをdeflateにして保存し直してください)');
    default: throw new Error('未知の圧縮方式: ' + type);
  }
}

/** リージョンファイルのチャンクを順に返す。{ lx, lz, data(非圧縮NBTバイト列) }。want(lx, lz) が false のチャンクは展開しない */
function* readRegion(file, want) {
  const buf = fs.readFileSync(file);
  if (buf.length < SECTOR * 2) return; // 空ファイル
  const dir = path.dirname(file);
  const m = REGION_RE.exec(path.basename(file));
  for (let i = 0; i < 1024; i++) {
    const entry = buf.readUInt32BE(i * 4);
    if (entry === 0) continue;
    if (want && !want(i % 32, Math.floor(i / 32))) continue;
    const offset = (entry >>> 8) * SECTOR;
    const sectors = entry & 0xff;
    if (sectors === 0 || offset + 5 > buf.length) {
      throw new Error(`${path.basename(file)}: チャンク ${i} の位置が不正です`);
    }
    const length = buf.readUInt32BE(offset);
    let type = buf.readUInt8(offset + 4);
    let data;
    if (type & 0x80) {
      // 巨大チャンク: 本体は c.<x>.<z>.mcc に外出しされている
      type &= 0x7f;
      const cx = Number(m[1]) * 32 + (i % 32);
      const cz = Number(m[2]) * 32 + Math.floor(i / 32);
      data = fs.readFileSync(path.join(dir, `c.${cx}.${cz}.mcc`));
    } else {
      if (length < 1 || offset + 4 + length > buf.length) {
        throw new Error(`${path.basename(file)}: チャンク ${i} の長さが不正です`);
      }
      data = buf.subarray(offset + 5, offset + 4 + length);
    }
    yield { lx: i % 32, lz: Math.floor(i / 32), data: inflate(type, data) };
  }
}

/**
 * リージョンファイルを書き出す。
 * chunks: [{ lx, lz, data(非圧縮NBTバイト列) }]。タイムスタンプは再現性のため0にする。
 */
function writeRegion(file, chunks) {
  const header = Buffer.alloc(SECTOR * 2);
  const bodies = [];
  let sector = 2;
  const sorted = [...chunks].sort((a, b) => (a.lz * 32 + a.lx) - (b.lz * 32 + b.lx));
  const dir = path.dirname(file);
  const m = REGION_RE.exec(path.basename(file));
  for (const c of sorted) {
    const idx = c.lz * 32 + c.lx;
    const comp = zlib.deflateSync(c.data);
    let body;
    if (comp.length + 5 > 255 * SECTOR) {
      const cx = Number(m[1]) * 32 + c.lx;
      const cz = Number(m[2]) * 32 + c.lz;
      fs.writeFileSync(path.join(dir, `c.${cx}.${cz}.mcc`), comp);
      body = Buffer.alloc(5);
      body.writeUInt32BE(1, 0);
      body.writeUInt8(2 | 0x80, 4);
    } else {
      body = Buffer.alloc(5 + comp.length);
      body.writeUInt32BE(comp.length + 1, 0);
      body.writeUInt8(2, 4);
      comp.copy(body, 5);
    }
    const sectors = Math.ceil(body.length / SECTOR);
    const padded = Buffer.alloc(sectors * SECTOR);
    body.copy(padded);
    header.writeUInt32BE(((sector << 8) | sectors) >>> 0, idx * 4);
    bodies.push(padded);
    sector += sectors;
  }
  fs.writeFileSync(file, Buffer.concat([header, ...bodies]));
}

module.exports = { listRegionFiles, readRegion, writeRegion, REGION_RE };
