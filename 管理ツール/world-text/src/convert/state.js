'use strict';
// ブロックステート文字列の読み書き（Java版・統合版）。変換規則は blocks.js にある。
//
//  Java版   : minecraft:oak_stairs[facing=north,half=bottom]     … 値はすべて文字列
//  統合版   : minecraft:oak_stairs[upside_down_bit=false,weirdo_direction=3]@18168865
//             … 値は true/false・整数・"文字列"（JSON の書き方）。末尾の @N はブロックステートのバージョン

/** Java版の文字列 → { name, props: { キー: 文字列 } } */
function parseJava(s) {
  const m = /^([^\[\]=,]+)(?:\[(.*)\])?$/.exec(s);
  if (!m) throw new Error(`Java版のブロックステートの書式が不正です: "${s}"`);
  const props = {};
  if (m[2]) {
    for (const kv of m[2].split(',')) {
      const eq = kv.indexOf('=');
      if (eq <= 0) throw new Error(`Java版のブロックステートのプロパティが不正です: "${s}"`);
      props[kv.slice(0, eq)] = kv.slice(eq + 1);
    }
  }
  return { name: m[1], props };
}

function formatJava(name, props) {
  const keys = Object.keys(props).sort();
  return keys.length ? `${name}[${keys.map((k) => `${k}=${props[k]}`).join(',')}]` : name;
}

/** 統合版の文字列 → { name, props: { キー: boolean|number|string }, version: number|null }。コンパクトでない形（{...}）は null */
function parseBedrock(s) {
  if (s.startsWith('{')) return null;
  let i = 0;
  while (i < s.length && s[i] !== '[' && s[i] !== '@') i++;
  const name = s.slice(0, i);
  if (!name) return null;
  const props = {};
  if (s[i] === '[') {
    i++;
    for (;;) {
      let j = i;
      while (j < s.length && s[j] !== '=') j++;
      if (j >= s.length) return null;
      const key = s.slice(i, j);
      j++;
      let value;
      if (s[j] === '"') {
        let m = j + 1;
        while (m < s.length && s[m] !== '"') m += s[m] === '\\' ? 2 : 1;
        value = JSON.parse(s.slice(j, m + 1));
        j = m + 1;
      } else {
        let m = j;
        while (m < s.length && s[m] !== ',' && s[m] !== ']') m++;
        const raw = s.slice(j, m);
        if (raw === 'true') value = true;
        else if (raw === 'false') value = false;
        else if (/^-?\d+$/.test(raw)) value = Number(raw);
        else return null;
        j = m;
      }
      props[key] = value;
      if (s[j] === ',') { i = j + 1; continue; }
      if (s[j] === ']') { i = j + 1; break; }
      return null;
    }
  }
  let version = null;
  if (i < s.length) {
    const m = /^@(-?\d+)$/.exec(s.slice(i));
    if (!m) return null;
    version = Number(m[1]);
  }
  return { name, props, version };
}

function formatBedrock(name, props, version) {
  const keys = Object.keys(props).sort();
  const kv = keys.map((k) => {
    const v = props[k];
    return `${k}=${typeof v === 'string' ? JSON.stringify(v) : String(v)}`;
  });
  return name + (kv.length ? `[${kv.join(',')}]` : '') + (version === null || version === undefined ? '' : `@${version}`);
}

module.exports = { parseJava, formatJava, parseBedrock, formatBedrock };
