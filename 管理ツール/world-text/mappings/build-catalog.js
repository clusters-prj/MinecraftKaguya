#!/usr/bin/env node
'use strict';
// 変換表のもとになるカタログ（mappings/*-blocks.json）を、テキスト化したワールドから作る開発用スクリプト。
//
//   node mappings/build-catalog.js bedrock <統合版のテキストフォルダ> mappings/bedrock-blocks.json
//   node mappings/build-catalog.js java    <Java版のテキストフォルダ> mappings/java-blocks.json
//
// 統合版: 「全ブロック展示」のワールド（全ブロックを既定の状態で並べたもの）を想定。ブロックごとの既定の状態（全プロパティ）を記録する。
// Java版: 実際のワールドに現れたブロックごとに、プロパティとその値の一覧を記録する（既知のブロック名の一覧としても使う）。
const fs = require('fs');
const path = require('path');
const { parseJava, parseBedrock } = require('../src/convert/state');

function* chunkFiles(dir) {
  const base = path.join(dir, 'dimensions');
  const walk = function* (d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) yield* walk(p);
      else if (/^c\..*\.json$/.test(e.name)) yield p;
    }
  };
  yield* walk(base);
}

function bedrock(dir) {
  const blocks = {};
  const versions = new Map();
  for (const f of chunkFiles(dir)) {
    const chunk = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const sec of chunk.sections || []) {
      for (const st of sec.storages) {
        if (typeof st !== 'object') continue;
        for (const s of Object.values(st.palette)) {
          const p = parseBedrock(s);
          if (!p) continue;
          if (!(p.name in blocks)) blocks[p.name] = p.props;
          if (p.version !== null) versions.set(p.version, (versions.get(p.version) || 0) + 1);
        }
      }
    }
  }
  const stateVersion = [...versions.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const sorted = Object.fromEntries(Object.keys(blocks).sort().map((k) => [k, blocks[k]]));
  return { stateVersion, blocks: sorted };
}

function java(dir) {
  const acc = {};
  for (const f of chunkFiles(dir)) {
    const chunk = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const sec of chunk.sections || []) {
      for (const s of Object.values((sec.blocks || {}).palette || {})) {
        const p = parseJava(s);
        const a = acc[p.name] || (acc[p.name] = {});
        for (const [k, v] of Object.entries(p.props)) (a[k] || (a[k] = new Set())).add(v);
      }
    }
  }
  const out = {};
  for (const n of Object.keys(acc).sort()) {
    out[n] = Object.fromEntries(Object.keys(acc[n]).sort().map((k) => [k, [...acc[n][k]].sort()]));
  }
  return { blocks: out };
}

const [kind, src, dst] = process.argv.slice(2);
if (!['bedrock', 'java'].includes(kind) || !src || !dst) {
  console.error('使い方: node mappings/build-catalog.js <bedrock|java> <テキストフォルダ> <出力JSON>');
  process.exit(1);
}
const data = kind === 'bedrock' ? bedrock(src) : java(src);
fs.writeFileSync(dst, JSON.stringify(data, null, 1) + '\n');
console.log(`${kind}: ${Object.keys(data.blocks).length} ブロックを ${dst} に書きました`);
