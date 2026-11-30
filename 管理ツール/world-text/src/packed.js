'use strict';
// 1.16以降のパック形式: 1つのlongに floor(64/bits) 個の値を詰め、値はlongをまたがない。
// BigInt64Array の中身を32bitの語として直接読み書きする（リトルエンディアン前提。nbt.jsで確認済み）。

function ceilLog2(n) {
  let bits = 0;
  while ((1 << bits) < n) bits++;
  return bits;
}

function unpack(longs, bits, count) {
  const perLong = Math.floor(64 / bits);
  const needed = Math.ceil(count / perLong);
  if (longs.length < needed) {
    throw new Error(`パック配列が短すぎます (必要 ${needed}, 実際 ${longs.length})`);
  }
  const words = new Uint32Array(longs.buffer, longs.byteOffset, longs.length * 2);
  const mask = (1 << bits) - 1;
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    const li = Math.floor(i / perLong);
    const s = (i - li * perLong) * bits;
    const lo = words[li * 2];
    const hi = words[li * 2 + 1];
    let v;
    if (s + bits <= 32) v = (lo >>> s) & mask;
    else if (s >= 32) v = (hi >>> (s - 32)) & mask;
    else v = ((lo >>> s) | (hi << (32 - s))) & mask;
    out[i] = v;
  }
  return out;
}

function pack(values, bits) {
  const perLong = Math.floor(64 / bits);
  const n = Math.ceil(values.length / perLong);
  const longs = new BigInt64Array(n);
  const words = new Uint32Array(longs.buffer, longs.byteOffset, n * 2);
  for (let i = 0; i < values.length; i++) {
    const li = Math.floor(i / perLong);
    const s = (i - li * perLong) * bits;
    const v = values[i];
    if (s + bits <= 32) {
      words[li * 2] = (words[li * 2] | (v << s)) >>> 0;
    } else if (s >= 32) {
      words[li * 2 + 1] = (words[li * 2 + 1] | (v << (s - 32))) >>> 0;
    } else {
      words[li * 2] = (words[li * 2] | (v << s)) >>> 0;
      words[li * 2 + 1] = (words[li * 2 + 1] | (v >>> (32 - s))) >>> 0;
    }
  }
  return longs;
}

module.exports = { ceilLog2, unpack, pack };
