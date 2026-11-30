'use strict';
// 変換するX/Z範囲（ブロック座標・両端を含む）。チャンクは分割できないので、範囲にかかるチャンクは丸ごと含める。

const SPAN_RE = /^\s*(-?\d{1,9})?\s*(?:\.\.|,|〜|~)\s*(-?\d{1,9})?\s*$/;

/** "-1000..1000" / "..1000" / "-1000.." を [min, max] にする。片側を省くと無制限(null) */
function parseSpan(text, name) {
  const m = SPAN_RE.exec(String(text));
  if (!m) throw new Error(`${name} の範囲は "最小..最大" の形で指定してください（例: -1000..1000。片側は省略可）: ${text}`);
  const min = m[1] === undefined ? null : Number(m[1]);
  const max = m[2] === undefined ? null : Number(m[2]);
  if (min !== null && max !== null && min > max) throw new Error(`${name} の範囲は 最小 <= 最大 にしてください: ${text}`);
  return [min, max];
}

/** { x: "-1000..1000", z: "-1000..1000" }（どちらも省略可）→ 範囲オブジェクト。両方省略なら undefined */
function buildRange({ x, z } = {}) {
  if (x === undefined && z === undefined) return undefined;
  const [minX, maxX] = x === undefined ? [null, null] : parseSpan(x, 'X');
  const [minZ, maxZ] = z === undefined ? [null, null] : parseSpan(z, 'Z');
  if (minX === null && maxX === null && minZ === null && maxZ === null) return undefined;
  return { minX, maxX, minZ, maxZ };
}

// 1チャンク = 16ブロック、1リージョン = 32チャンク = 512ブロック
const overlaps = (lo, hi, min, max) => (min === null || hi >= min) && (max === null || lo <= max);

function chunkInRange(r, cx, cz) {
  return !r || (overlaps(cx * 16, cx * 16 + 15, r.minX, r.maxX) && overlaps(cz * 16, cz * 16 + 15, r.minZ, r.maxZ));
}

function regionInRange(r, rx, rz) {
  return !r || (overlaps(rx * 512, rx * 512 + 511, r.minX, r.maxX) && overlaps(rz * 512, rz * 512 + 511, r.minZ, r.maxZ));
}

/** 範囲オブジェクトを world.json に記録する形（{ x: "-1000..1000", z: "..500" }。無制限の側は空）にする */
const specOf = (r) => ({ x: `${r.minX ?? ''}..${r.maxX ?? ''}`, z: `${r.minZ ?? ''}..${r.maxZ ?? ''}` });

/** world.json に記録された範囲（{ x: "-1000..1000", z: ... }）を範囲オブジェクトにする。無ければ undefined */
function rangeFromMeta(meta) {
  if (!meta || meta.range === undefined) return undefined;
  if (typeof meta.range !== 'object' || meta.range === null) throw new Error('world.json の range は { x, z } の形にしてください');
  return buildRange({ x: meta.range.x, z: meta.range.z });
}

/** 範囲の配列（undefined は無視）のすべてに入っているか */
const inAll = (ranges, cx, cz) => ranges.every((r) => !r || chunkInRange(r, cx, cz));

const describe = (r) => (r ? `X ${r.minX ?? '−∞'}〜${r.maxX ?? '∞'}, Z ${r.minZ ?? '−∞'}〜${r.maxZ ?? '∞'}` : '制限なし');

module.exports = { parseSpan, buildRange, chunkInRange, regionInRange, rangeFromMeta, specOf, inAll, describe };
