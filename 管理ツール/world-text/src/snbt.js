'use strict';
// SNBT（Minecraftの文字列NBT）との相互変換。
// 出力は常に「型サフィックス付き・文字列は引用符付き」なので、読み戻しても型が変わらない。
// compoundのキーはアルファベット順に並べる（差分を安定させるため）。

const BARE_KEY = /^[A-Za-z0-9_\-.+]+$/;

function fmtFloat(v) {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  if (Object.is(v, -0)) return '-0.0';
  let s = null;
  for (let p = 1; p <= 9; p++) {
    const c = v.toPrecision(p);
    if (Math.fround(Number(c)) === v) { s = String(Number(c)); break; }
  }
  if (s === null) s = String(v);
  return /[.eE]/.test(s) ? s : s + '.0';
}

function fmtDouble(v) {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  if (Object.is(v, -0)) return '-0.0';
  const s = String(v);
  return /[.eE]/.test(s) ? s : s + '.0';
}

function quote(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (c < 0x20) out += '\\u' + c.toString(16).padStart(4, '0');
    else out += ch;
  }
  return out + '"';
}

const SCALARS = new Set(['byte', 'short', 'int', 'long', 'float', 'double', 'string',
  'byteArray', 'intArray', 'longArray']);

function emit(type, value, pretty, depth) {
  switch (type) {
    case 'byte': return value + 'b';
    case 'short': return value + 's';
    case 'int': return String(value);
    case 'long': return String(value) + 'L';
    case 'float': return fmtFloat(value) + 'f';
    case 'double': return fmtDouble(value) + 'd';
    case 'string': return quote(value);
    case 'byteArray': return '[B;' + Array.from(value, (x) => x + 'b').join(',') + ']';
    case 'intArray': return '[I;' + Array.from(value).join(',') + ']';
    case 'longArray': return '[L;' + Array.from(value, (x) => x + 'L').join(',') + ']';
    case 'list': {
      if (value.items.length === 0) return '[]';
      const parts = value.items.map((it) => emit(value.type, it, pretty, depth + 1));
      if (!pretty || SCALARS.has(value.type)) return '[' + parts.join(',') + ']';
      const pad = '  '.repeat(depth + 1);
      return '[\n' + parts.map((p) => pad + p).join(',\n') + '\n' + '  '.repeat(depth) + ']';
    }
    case 'compound': {
      const keys = Array.from(value.keys()).sort();
      if (keys.length === 0) return '{}';
      const k2s = (k) => (BARE_KEY.test(k) ? k : quote(k));
      if (!pretty) {
        return '{' + keys.map((k) => k2s(k) + ':' + emit(value.get(k).type, value.get(k).value, false, 0)).join(',') + '}';
      }
      const pad = '  '.repeat(depth + 1);
      return '{\n' + keys.map((k) => pad + k2s(k) + ': ' + emit(value.get(k).type, value.get(k).value, true, depth + 1))
        .join(',\n') + '\n' + '  '.repeat(depth) + '}';
    }
    default:
      throw new Error('SNBT: 未知のタグ型: ' + type);
  }
}

/** タグをSNBT文字列にする。pretty=trueで複数行に整形 */
function stringify(tag, pretty = false) {
  return emit(tag.type, tag.value, pretty, 0);
}

// ---------------------------------------------------------------- パーサ

class SnbtError extends Error {}

function fail(p, msg) {
  throw new SnbtError(`SNBT: ${msg} (位置 ${p.i})`);
}

function skipWs(p) {
  while (p.i < p.s.length && /\s/.test(p.s[p.i])) p.i++;
}

function parseQuoted(p) {
  const q = p.s[p.i++];
  let out = '';
  while (p.i < p.s.length) {
    const ch = p.s[p.i++];
    if (ch === q) return out;
    if (ch === '\\') {
      if (p.i >= p.s.length) break;
      const e = p.s[p.i++];
      switch (e) {
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 's': out += ' '; break;
        case 'u': {
          const hex = p.s.substr(p.i, 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail(p, '\\u の後ろが不正です');
          out += String.fromCharCode(parseInt(hex, 16));
          p.i += 4;
          break;
        }
        case '\\': case '"': case "'": out += e; break;
        default: fail(p, '不明なエスケープ \\' + e);
      }
    } else {
      out += ch;
    }
  }
  return fail(p, '文字列が閉じていません');
}

function readBare(p) {
  const start = p.i;
  while (p.i < p.s.length && BARE_KEY.test(p.s[p.i])) p.i++;
  return p.s.slice(start, p.i);
}

const RE_INT = /^[-+]?\d+$/;
const RE_NUM = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?';
const RE_BYTE = /^([-+]?\d+)[bB]$/;
const RE_SHORT = /^([-+]?\d+)[sS]$/;
const RE_LONG = /^([-+]?\d+)[lL]$/;
const RE_FLOAT = new RegExp('^(' + RE_NUM + ')[fF]$');
const RE_DOUBLE = new RegExp('^(' + RE_NUM + ')[dD]?$');
const RE_SPECIAL = /^([-+]?(?:NaN|Infinity))[fFdD]?$/;

function special(s) {
  if (/NaN/.test(s)) return NaN;
  return s.startsWith('-') ? -Infinity : Infinity;
}

function classify(tok) {
  let m;
  if (tok === 'true') return { type: 'byte', value: 1 };
  if (tok === 'false') return { type: 'byte', value: 0 };
  if (RE_INT.test(tok)) return { type: 'int', value: Number(tok) | 0 };
  if ((m = RE_BYTE.exec(tok))) return { type: 'byte', value: (Number(m[1]) << 24) >> 24 };
  if ((m = RE_SHORT.exec(tok))) return { type: 'short', value: (Number(m[1]) << 16) >> 16 };
  if ((m = RE_LONG.exec(tok))) return { type: 'long', value: BigInt.asIntN(64, BigInt(m[1])) };
  if ((m = RE_SPECIAL.exec(tok))) {
    return /[fF]$/.test(tok) ? { type: 'float', value: special(m[1]) } : { type: 'double', value: special(m[1]) };
  }
  if ((m = RE_FLOAT.exec(tok))) return { type: 'float', value: Math.fround(Number(m[1])) };
  if ((m = RE_DOUBLE.exec(tok))) return { type: 'double', value: Number(m[1]) };
  return { type: 'string', value: tok };
}

function parseValue(p, depth) {
  if (depth > 512) fail(p, 'ネストが深すぎます');
  skipWs(p);
  const c = p.s[p.i];
  if (c === undefined) fail(p, '値がありません');
  if (c === '{') return parseCompound(p, depth);
  if (c === '[') return parseList(p, depth);
  if (c === '"' || c === "'") return { type: 'string', value: parseQuoted(p) };
  const tok = readBare(p);
  if (tok === '') fail(p, `予期しない文字 '${c}'`);
  return classify(tok);
}

function parseCompound(p, depth) {
  p.i++; // {
  const m = new Map();
  skipWs(p);
  if (p.s[p.i] === '}') { p.i++; return { type: 'compound', value: m }; }
  for (;;) {
    skipWs(p);
    const c = p.s[p.i];
    let key;
    if (c === '"' || c === "'") key = parseQuoted(p);
    else { key = readBare(p); if (key === '') fail(p, 'キーが不正です'); }
    skipWs(p);
    if (p.s[p.i] !== ':') fail(p, "':' がありません");
    p.i++;
    m.set(key, parseValue(p, depth + 1));
    skipWs(p);
    const d = p.s[p.i++];
    if (d === '}') return { type: 'compound', value: m };
    if (d !== ',') fail(p, "',' か '}' が必要です");
  }
}

function parseList(p, depth) {
  p.i++; // [
  const arr = /^\s*([BIL])\s*;/.exec(p.s.slice(p.i, p.i + 16));
  if (arr) {
    p.i += arr[0].length;
    const kind = arr[1];
    // 配列の中身は数値だけで入れ子がないので、閉じ括弧までをまとめて切り出して高速に読む
    const close = p.s.indexOf(']', p.i);
    if (close < 0) fail(p, "配列が ']' で閉じていません");
    const body = p.s.slice(p.i, close).trim();
    const toks = body === '' ? [] : body.split(',');
    const re = kind === 'B' ? /^\s*([-+]?\d+)[bB]?\s*$/ : kind === 'I' ? /^\s*([-+]?\d+)\s*$/ : /^\s*([-+]?\d+)[lL]?\s*$/;
    const nums = new Array(toks.length);
    for (let i = 0; i < toks.length; i++) {
      const m = re.exec(toks[i]);
      if (!m) fail(p, `配列の要素が不正です: "${toks[i].trim()}"`);
      nums[i] = m[1];
    }
    p.i = close + 1;
    if (kind === 'B') return { type: 'byteArray', value: Int8Array.from(nums, (x) => (Number(x) << 24) >> 24) };
    if (kind === 'I') return { type: 'intArray', value: Int32Array.from(nums, (x) => Number(x) | 0) };
    return { type: 'longArray', value: BigInt64Array.from(nums, (x) => BigInt.asIntN(64, BigInt(x))) };
  }
  const items = [];
  let elemType = null;
  skipWs(p);
  if (p.s[p.i] === ']') { p.i++; return { type: 'list', value: { type: 'end', items } }; }
  for (;;) {
    const t = parseValue(p, depth + 1);
    if (elemType === null) elemType = t.type;
    else if (elemType !== t.type) fail(p, `listの要素型が混在しています (${elemType} と ${t.type})`);
    items.push(t.value);
    skipWs(p);
    const d = p.s[p.i++];
    if (d === ']') break;
    if (d !== ',') fail(p, "',' か ']' が必要です");
  }
  return { type: 'list', value: { type: elemType, items } };
}

/** SNBT文字列をタグに戻す */
function parse(text) {
  const p = { s: text, i: 0 };
  const t = parseValue(p, 0);
  skipWs(p);
  if (p.i < p.s.length) fail(p, '末尾に余分な文字があります');
  return t;
}

module.exports = { stringify, parse, SnbtError };
