#!/usr/bin/env node
'use strict';
const { exportWorld, importWorld, validateText, normalizeText, verify } = require('./src/world');
const { buildRange, describe, rangeFromMeta } = require('./src/range');
const { convertText, formatReport } = require('./src/convert');
const fs = require('fs');
const path = require('path');

const USAGE = `world-text — Minecraft(Java版・Bedrock版)のワールド ⇔ テキスト変換ツール
版はワールドフォルダから自動判定します（db/CURRENT があればBedrock）。

使い方:
  node cli.js to-text  <ワールドフォルダ> <出力テキストフォルダ> [オプション]
  node cli.js to-world <テキストフォルダ> <出力ワールドフォルダ> [オプション]
  node cli.js validate <テキストフォルダ>
  node cli.js verify   <ワールドフォルダ> <テキストフォルダ> [オプション]
  node cli.js normalize <テキストフォルダ>
  node cli.js convert  <元のテキストフォルダ> <出力テキストフォルダ> --to <java|bedrock> --base <出力する版のテキストフォルダ> [オプション]

convert: テキスト形式のワールドを、もう一方の版（Java版 ⇔ 統合版）のテキスト形式に変換します。ブロックとバイオームだけを変換し、
         ブロックエンティティ・エンティティは引き継ぎません（件数を報告します）。変換表にないブロックは、既定ではエラーにして何も書きません。
  --to <java|bedrock>     出力する版
  --base <フォルダ>       出力する版の既存のテキストフォルダ。world.json・level.snbt・data/ などをここから借りる（必須）
  --on-unmapped <error|air|keep>  変換できないブロックの扱い。error=中止（既定） / air=空気に置き換え / keep=元の名前のまま残す
  --assume-cardinal       4方向の向き（かまど・金床など）を「正面と同じ向き」とみなして変換する（実機で未確認のため、既定は変換不能）
  --dry-run               何も書かず、変換できるかの報告だけを出す
  --force                 出力先が空でなくても書き込む

to-text のオプション:
  --dimension <id>   このディメンションだけ変換する (例: minecraft:overworld)。複数回指定可。world.json に記録され、次回以降の既定になる
  --x <最小..最大>   このX範囲（ブロック座標・両端を含む）のチャンクだけ変換する。例: --x -1000..1000。片側は省略可（..1000）
  --z <最小..最大>   Z範囲。--x と同じ書き方。範囲にかかるチャンクは丸ごと含まれる（Yは制限しない）
  --no-entities      エンティティ(entities/)を含めない
  --no-data          マップ（Java: data/ 内の map_*.dat など、Bedrock: map_*）を含めない。data/ のそれ以外のファイル（world_gen_settings.dat 等）は含める
  --keep-player      プレイヤーデータを残す（Java: level.dat内のPlayer、Bedrock: ~local_playerとplayer_*）と、スコアボード（プレイヤー名を含む）。既定では個人情報のため除く
  --force            出力先が空でなくても書き込む

to-world のオプション:
  --x / --z                     指定した範囲の外のチャンクがテキストにあればエラーにする（world.json に記録された範囲は常に守る）
  --dimension <id>              指定したディメンション以外がテキストにあればエラーにする（world.json に記録されたものは常に守る）
  --layout <legacy|dimensions>  ワールドフォルダの配置（Java版）。省略時は world.json の記録に従う
  --no-compress                 LevelDBを無圧縮で書く（Bedrock版）。既定は実機と同じraw deflate
  --force                       出力先が空でなくても書き込む

normalize: チャンクのJSONの整形を、ツールが出力する形にそろえます（中身は変えません。手で編集したあとの差分を減らす）。
validate: テキストが壊れていないか検査します（ワールドは不要。PRのチェック用）。
          --x / --z を付けると、その範囲の外のチャンクがあればエラーにします。world.json に range があれば、それも守ります。
          --dimension を付ける（複数可）と、それ以外のディメンションがあればエラーにします（world.json の onlyDimensions も守る）。
verify:   ワールドの内容とテキストが一致するか確認します。to-text で付けたのと同じオプション
          （--dimension / --x / --z / --no-data / --keep-player）を付けてください。違うと差分として報告されます。`;

function parseArgs(argv) {
  const pos = [];
  const opts = { dimensions: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dimension') opts.dimensions.push(argv[++i]);
    else if (a === '--layout') opts.layout = argv[++i];
    else if (a === '--x') opts.x = argv[++i];
    else if (a === '--z') opts.z = argv[++i];
    else if (a === '--no-entities') opts.entities = false;
    else if (a === '--no-data') opts.data = false;
    else if (a === '--keep-player') opts.keepPlayer = true;
    else if (a === '--no-compress') opts.compress = false;
    else if (a === '--to') opts.to = argv[++i];
    else if (a === '--base') opts.base = argv[++i];
    else if (a === '--on-unmapped') opts.onUnmapped = argv[++i];
    else if (a === '--assume-cardinal') opts.assumeCardinal = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('--')) throw new Error('不明なオプション: ' + a);
    else pos.push(a);
  }
  return { pos, opts };
}

/** 出力先の world.json に記録された設定を { range, noData, dimensions } で返す。無い・読めないときは空 */
function readRecorded(dir) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'world.json'), 'utf8'));
    return {
      range: rangeFromMeta(meta) || undefined,
      noData: meta.noData === true,
      dimensions: Array.isArray(meta.onlyDimensions) ? meta.onlyDimensions : undefined,
    };
  } catch { return {}; }
}

function main() {
  const { pos, opts } = parseArgs(process.argv.slice(2));
  if (opts.x === undefined && process.argv.includes('--x')) throw new Error('--x に範囲を指定してください');
  if (opts.z === undefined && process.argv.includes('--z')) throw new Error('--z に範囲を指定してください');
  opts.range = buildRange({ x: opts.x, z: opts.z });
  const [cmd, a, b] = pos;
  if (!cmd || opts.help) { console.log(USAGE); return; }
  const need = (n) => {
    if (pos.length - 1 !== n) throw new Error(`引数の数が違います。\n\n${USAGE}`);
  };
  switch (cmd) {
    case 'to-text': {
      need(2);
      console.log(`ワールド → テキスト: ${a} → ${b}`);
      // 範囲を指定しなかったときは、出力先の world.json に記録された範囲を使う（誤って範囲外を混ぜないため）
      const recorded = readRecorded(b);
      if (!opts.range && recorded.range) {
        opts.range = recorded.range;
        console.log(`  出力先の world.json に記録された範囲を使います: ${describe(opts.range)}`);
      }
      if (opts.dimensions.length === 0 && recorded.dimensions && recorded.dimensions.length) {
        opts.dimensions = recorded.dimensions;
        console.log(`  出力先の world.json に記録されたディメンションを使います: ${opts.dimensions.join(', ')}`);
      }
      if (opts.data === undefined && recorded.noData) {
        opts.data = false;
        console.log('  出力先の world.json に記録された設定を使います: マップ等を含めない(--no-data)');
      }
      if (opts.range) console.log(`  範囲: ${describe(opts.range)}（範囲にかかるチャンクは丸ごと含む）`);
      const stats = exportWorld(a, b, opts);
      console.log(`完了 (${Object.values(stats).reduce((x, y) => x + y, 0)} チャンク)`);
      break;
    }
    case 'to-world': {
      need(2);
      console.log(`テキスト → ワールド: ${a} → ${b}`);
      const stats = importWorld(a, b, opts);
      console.log(`完了 (${Object.values(stats).reduce((x, y) => x + y, 0)} チャンク)`);
      break;
    }
    case 'convert': {
      need(2);
      console.log(`${opts.dryRun ? '（試し実行）' : ''}テキストの版変換: ${a} → ${b} (${opts.to || '?'} 版へ)`);
      try {
        const report = convertText(a, b, opts);
        formatReport(report).forEach((l) => console.log(l));
        console.log(opts.dryRun ? '試し実行を終えました（何も書いていません）' : `完了: ${b}`);
      } catch (e) {
        if (e.report) formatReport(e.report).forEach((l) => console.error(l));
        throw e;
      }
      break;
    }
    case 'validate': {
      need(1);
      const { problems, chunks } = validateText(a, opts);
      if (problems.length) {
        problems.forEach((p) => console.error('NG: ' + p));
        console.error(`${problems.length} 件の問題があります`);
        process.exitCode = 1;
      } else {
        console.log(`OK (${chunks} チャンクを検査しました)`);
      }
      break;
    }
    case 'normalize': {
      need(1);
      const { total, rewritten } = normalizeText(a);
      console.log(`OK (${total} チャンク中 ${rewritten} 件の整形をそろえました)`);
      break;
    }
    case 'verify': {
      need(2);
      const diffs = verify(a, b, opts);
      if (diffs.length) {
        diffs.slice(0, 50).forEach((d) => console.error('差分: ' + d));
        if (diffs.length > 50) console.error(`...ほか ${diffs.length - 50} 件`);
        process.exitCode = 1;
      } else {
        console.log('OK: ワールドとテキストは一致しています');
      }
      break;
    }
    default:
      throw new Error('不明なコマンド: ' + cmd + '\n\n' + USAGE);
  }
}

try {
  main();
} catch (e) {
  console.error('エラー: ' + e.message);
  process.exitCode = 1;
}
