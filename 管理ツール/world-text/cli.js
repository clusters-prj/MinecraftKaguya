#!/usr/bin/env node
'use strict';
const { exportWorld, importWorld, validateText, verify } = require('./src/world');

const USAGE = `world-text — Minecraft(Java版・Bedrock版)のワールド ⇔ テキスト変換ツール
版はワールドフォルダから自動判定します（db/CURRENT があればBedrock）。

使い方:
  node cli.js to-text  <ワールドフォルダ> <出力テキストフォルダ> [オプション]
  node cli.js to-world <テキストフォルダ> <出力ワールドフォルダ> [オプション]
  node cli.js validate <テキストフォルダ>
  node cli.js verify   <ワールドフォルダ> <テキストフォルダ> [オプション]

to-text のオプション:
  --dimension <id>   このディメンションだけ変換する (例: minecraft:overworld)。複数回指定可
  --no-entities      エンティティ(entities/)を含めない
  --no-data          data/ 以下(Java: マップ・スコアボード等)、またはBedrockのマップ(map_*)を含めない
  --keep-player      プレイヤーデータを残す（Java: level.dat内のPlayer、Bedrock: ~local_playerとplayer_*）。既定では個人情報のため除く
  --force            出力先が空でなくても書き込む

to-world のオプション:
  --layout <legacy|dimensions>  ワールドフォルダの配置（Java版）。省略時は world.json の記録に従う
  --no-compress                 LevelDBを無圧縮で書く（Bedrock版）。既定は実機と同じraw deflate
  --force                       出力先が空でなくても書き込む

validate: テキストが壊れていないか検査します（ワールドは不要。PRのチェック用）。
verify:   ワールドの内容とテキストが一致するか確認します。`;

function parseArgs(argv) {
  const pos = [];
  const opts = { dimensions: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dimension') opts.dimensions.push(argv[++i]);
    else if (a === '--layout') opts.layout = argv[++i];
    else if (a === '--no-entities') opts.entities = false;
    else if (a === '--no-data') opts.data = false;
    else if (a === '--keep-player') opts.keepPlayer = true;
    else if (a === '--no-compress') opts.compress = false;
    else if (a === '--force') opts.force = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('--')) throw new Error('不明なオプション: ' + a);
    else pos.push(a);
  }
  return { pos, opts };
}

function main() {
  const { pos, opts } = parseArgs(process.argv.slice(2));
  const [cmd, a, b] = pos;
  if (!cmd || opts.help) { console.log(USAGE); return; }
  const need = (n) => {
    if (pos.length - 1 !== n) throw new Error(`引数の数が違います。\n\n${USAGE}`);
  };
  switch (cmd) {
    case 'to-text': {
      need(2);
      console.log(`ワールド → テキスト: ${a} → ${b}`);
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
    case 'validate': {
      need(1);
      const { problems, chunks } = validateText(a);
      if (problems.length) {
        problems.forEach((p) => console.error('NG: ' + p));
        console.error(`${problems.length} 件の問題があります`);
        process.exitCode = 1;
      } else {
        console.log(`OK (${chunks} チャンクを検査しました)`);
      }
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
