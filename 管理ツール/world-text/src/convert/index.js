'use strict';
// テキスト形式のワールドを、もう一方の版のテキスト形式に変換する（Java版 ⇔ 統合版）。
//
//   convertText(元のテキストフォルダ, 出力フォルダ, { to: 'java' | 'bedrock', base: 出力する版の既存のテキストフォルダ, ... })
//
// 出力には、base（出力する版のテキストフォルダ）の world.json・level.snbt・data/ などをそのまま持ってくる。
// チャンクだけを、元のフォルダから変換して置く。つまり「出力する版のワールドに、元のチャンクを上書きする」ための形になる。
const fs = require('fs');
const path = require('path');
const { readMeta, iterTextRegions, textDimDir, chunkRel, writeFile } = require('../world');
const { pretty } = require('../pretty');
const { createConverter } = require('./blocks');
const { javaChunkToBedrock, bedrockChunkToJava, createBiomes, Report } = require('./chunks');

const editionOf = (meta) => (meta.edition === 'bedrock' ? 'bedrock' : 'java');
const isEmptyDir = (d) => !fs.existsSync(d) || fs.readdirSync(d).length === 0;

/** base のオーバーワールドから最初のチャンクを探して、統合版の chunkVersion を借りる */
function findBedrockChunkVersion(baseDir, meta) {
  for (const id of meta.dimensions) {
    for (const reg of iterTextRegions(textDimDir(baseDir, id))) {
      for (const c of reg.chunks) if (Number.isInteger(c.text.chunkVersion)) return c.text.chunkVersion;
    }
  }
  return undefined;
}

function convertText(srcDir, dstDir, opts = {}) {
  const to = opts.to;
  if (to !== 'java' && to !== 'bedrock') throw new Error('--to には java か bedrock を指定してください');
  if (!opts.base) throw new Error('--base（出力する版のテキストフォルダ。world.json や level.snbt を借ります）を指定してください');
  const onUnmapped = opts.onUnmapped || 'error';
  if (!['error', 'air', 'keep'].includes(onUnmapped)) throw new Error('--on-unmapped は error / air / keep のどれかです');

  const srcMeta = readMeta(srcDir);
  const baseMeta = readMeta(opts.base);
  if (editionOf(srcMeta) === to) throw new Error(`変換元はすでに ${to} 版のテキストです`);
  if (editionOf(baseMeta) !== to) throw new Error(`--base は ${to} 版のテキストフォルダにしてください（${editionOf(baseMeta)} 版でした）`);
  const dryRun = !!opts.dryRun;
  if (!dryRun && !isEmptyDir(dstDir) && !opts.force) {
    throw new Error(`出力先が空ではありません: ${dstDir}（上書きするなら --force）`);
  }

  const conv = createConverter({ assumeCardinal: !!opts.assumeCardinal });
  const biomes = createBiomes(require('../../mappings/biomes.json'));
  const report = new Report();
  const ctx = {
    conv, biomes, report, onUnmapped,
    dataVersion: baseMeta.dataVersion,
    bedrockChunkVersion: to === 'bedrock' ? (findBedrockChunkVersion(opts.base, baseMeta) ?? 42) : undefined,
  };
  if (to === 'java' && !Number.isInteger(ctx.dataVersion)) throw new Error('--base の world.json に dataVersion がありません');

  const createdDst = !dryRun && isEmptyDir(dstDir);
  const written = [];
  try {
    if (!dryRun) {
      fs.mkdirSync(dstDir, { recursive: true });
      for (const name of fs.readdirSync(opts.base)) {
        if (name === 'dimensions' || name === 'world.json') continue;
        fs.cpSync(path.join(opts.base, name), path.join(dstDir, name), { recursive: true });
      }
    }
    for (const dim of srcMeta.dimensions) {
      ctx.dim = dim;
      for (const reg of iterTextRegions(textDimDir(srcDir, dim))) {
        for (const c of reg.chunks) {
          if (c.text.entitiesOnly || (!c.text.sections && !c.text.biomes)) {
            for (const e of c.text.entities || []) report.drop('エンティティ');
            continue;
          }
          let out;
          try {
            out = to === 'bedrock' ? javaChunkToBedrock(c.text, ctx) : bedrockChunkToJava(c.text, ctx);
          } catch (e) {
            throw new Error(`${c.file}: ${e.message}`);
          }
          if (!dryRun) {
            writeFile(path.join(textDimDir(dstDir, dim), chunkRel(c.cx, c.cz)), pretty(out) + '\n');
            written.push(c.file);
          }
        }
      }
    }
    if (onUnmapped === 'error' && report.unmapped.size) {
      const err = new Error(`変換できないブロックの状態が ${report.unmapped.size} 通りありました（--on-unmapped air か keep を付けると、置き換えて続行します）`);
      err.report = report;
      throw err;
    }
    if (!dryRun) {
      const meta = { ...baseMeta, dimensions: srcMeta.dimensions };
      writeFile(path.join(dstDir, 'world.json'), pretty(meta) + '\n');
    }
  } catch (e) {
    if (createdDst) fs.rmSync(dstDir, { recursive: true, force: true });
    if (e.report === undefined) e.report = report;
    throw e;
  }
  return report;
}

/** 変換の報告を人が読める行にする */
function formatReport(report, limit = 40) {
  const lines = [];
  lines.push(`変換したチャンク: ${report.chunks}`);
  if (report.unmapped.size) {
    const rows = [...report.unmapped.entries()].sort((a, b) => b[1].chunks.size - a[1].chunks.size);
    lines.push(`変換できなかったブロックの状態: ${rows.length} 通り（影響するチャンク数の多い順）`);
    for (const [state, e] of rows.slice(0, limit)) lines.push(`  ${String(e.chunks.size).padStart(6)} チャンク  ${state}  … ${e.reason}`);
    if (rows.length > limit) lines.push(`  ...ほか ${rows.length - limit} 種類`);
  }
  if (report.dropped.size) {
    lines.push('変換しなかったもの（ブロックエンティティ・エンティティは、今は引き継ぎません）:');
    for (const [k, n] of [...report.dropped.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit)) lines.push(`  ${String(n).padStart(6)} 個  ${k}`);
  }
  for (const w of report.biomeWarnings) lines.push('警告: ' + w);
  return lines;
}

module.exports = { convertText, formatReport };
