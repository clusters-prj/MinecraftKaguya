'use strict';
// 連続する同じ値を "値*個数" にまとめる。例: [3,3,3,1] → "3*3 1"
// 区切りは半角スペース。個数1のときは値だけを書く。

function encode(values, start = 0, end = values.length) {
  const parts = [];
  let i = start;
  while (i < end) {
    let j = i + 1;
    while (j < end && values[j] === values[i]) j++;
    parts.push(j - i === 1 ? String(values[i]) : `${values[i]}*${j - i}`);
    i = j;
  }
  return parts.join(' ');
}

/** 文字列を展開して Uint16Array にする。長さがexpectedと違えばエラー。max未満の値のみ許可 */
function decode(text, expected, max, what) {
  const out = new Uint16Array(expected);
  let n = 0;
  const trimmed = String(text).trim();
  if (trimmed === '') throw new Error(`${what}: 空です`);
  for (const tok of trimmed.split(/\s+/)) {
    const m = /^(\d+)(?:\*(\d+))?$/.exec(tok);
    if (!m) throw new Error(`${what}: 不正なトークン "${tok}"`);
    const v = Number(m[1]);
    const run = m[2] === undefined ? 1 : Number(m[2]);
    if (v >= max) throw new Error(`${what}: パレット番号 ${v} は範囲外です (0..${max - 1})`);
    if (run < 1 || n + run > expected) throw new Error(`${what}: 要素数が ${expected} と一致しません`);
    out.fill(v, n, n + run);
    n += run;
  }
  if (n !== expected) throw new Error(`${what}: 要素数が ${n} です (期待 ${expected})`);
  return out;
}

module.exports = { encode, decode };
