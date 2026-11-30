'use strict';
// 差分が読みやすいJSON整形。スカラーだけの短い配列は1行、それ以外は1要素1行にする。

function pretty(v, indent = '') {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]';
    if (v.every((x) => x === null || typeof x !== 'object')) {
      const inline = '[' + v.map((x) => JSON.stringify(x)).join(', ') + ']';
      if (indent.length + inline.length <= 100) return inline;
    }
    const next = indent + '  ';
    return '[\n' + v.map((x) => next + pretty(x, next)).join(',\n') + '\n' + indent + ']';
  }
  const keys = Object.keys(v).filter((k) => v[k] !== undefined); // JSON.stringifyと同じく undefined は出力しない
  if (keys.length === 0) return '{}';
  const next = indent + '  ';
  return '{\n' + keys.map((k) => next + JSON.stringify(k) + ': ' + pretty(v[k], next)).join(',\n') + '\n' + indent + '}';
}

module.exports = { pretty };
