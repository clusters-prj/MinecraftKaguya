# world-text

Minecraft（Java版）のワールドを、**Git の差分で読めるテキスト**と相互変換する CLI です。
サーバーを止めたあとも、リポジトリ上のテキストを PR で編集 → マージ後にワールドへ復元、という流れを可能にするためのツールです。

- Node.js 18 以上。**外部ライブラリ不要**（`npm install` は要りません）。
- 対応: Java 版 1.18 以降（`DataVersion` 2825 以上）。Paper のワールドフォルダがそのまま使えます。
- 未対応: 1.17 以前のチャンク形式、Bedrock（.mcworld）、LZ4 圧縮のリージョン。

## 使い方

```bash
# ワールド → テキスト
node 管理ツール/world-text/cli.js to-text  <ワールドフォルダ> <テキストフォルダ>

# テキスト → ワールド
node 管理ツール/world-text/cli.js to-world <テキストフォルダ> <ワールドフォルダ>

# テキストが壊れていないか検査（ワールド不要。PR のチェック向け）
node 管理ツール/world-text/cli.js validate <テキストフォルダ>

# ワールドとテキストが一致しているか確認
node 管理ツール/world-text/cli.js verify <ワールドフォルダ> <テキストフォルダ>
```

| オプション | 対象 | 意味 |
|---|---|---|
| `--dimension <id>` | to-text / verify | そのディメンションだけ処理（例 `minecraft:overworld`）。複数指定可 |
| `--no-entities` | to-text | エンティティ（`entities/`）を含めない |
| `--no-data` | to-text | `data/` 以下（マップ・スコアボード等）を含めない |
| `--keep-player` | to-text | `level.dat` の `Player` を残す（既定は個人情報なので削除） |
| `--layout legacy\|dimensions` | to-world | ワールドフォルダの配置。省略時は `world.json` の記録どおり |
| `--force` | to-text / to-world | 空でない出力先にも書く |

`to-text` は出力先の `world.json` / `level.snbt` / `data/` / `dimensions/` を作り直します（`world.json` のない空でないフォルダには、`--force` なしでは書きません）。出力は決定的なので、ワールドが変わっていなければ差分は出ません。

## コントリビュートの流れ

1. リポジトリを clone し、ワールドを復元する
   ```bash
   node 管理ツール/world-text/cli.js to-world <リポジトリ内のテキストフォルダ> ./my-world
   ```
2. `./my-world` を Paper サーバー（ローカル）に置いて編集する（建築・WorldEdit など）。**サーバーを停止してから**次へ。
3. 変更をテキストに戻す
   ```bash
   node 管理ツール/world-text/cli.js to-text ./my-world <リポジトリ内のテキストフォルダ>
   ```
4. `git diff` で変わったチャンクだけが差分になっていることを確認し、ブランチを切って PR を出す。
5. マージ後、メンテナーが `to-world` で復元する。

小さな修正ならテキストを直接編集しても構いません（下の形式を参照）。編集後は `validate` で検査してください。

## テキスト形式

```
<テキストフォルダ>/
  world.json        形式バージョン・DataVersion・ディメンション一覧・元のフォルダ配置
  level.snbt        level.dat を SNBT（Minecraft の文字列 NBT）にしたもの
  data/**.snbt      data/ 以下の .dat
  dimensions/<名前空間>/<名前>/chunks/r.<rx>.<rz>/c.<cx>.<cz>.json    1チャンク = 1ファイル
```

チャンクファイルの例（抜粋）:

```json
{
  "chunk": [3, 2],
  "dataVersion": 4189,
  "status": "minecraft:full",
  "inhabitedTime": 0,
  "yPos": -4,
  "sections": [
    {
      "y": 4,
      "blocks": {
        "palette": { "0": "minecraft:air", "1": "minecraft:dirt", "2": "minecraft:grass_block[snowy=false]" },
        "layers": ["1*256", "1*256", "2*200 0*56", ...]
      },
      "biomes": { "palette": { "0": "minecraft:plains" } }
    }
  ],
  "blockEntities": [{ "pos": [51, 5, 36], "nbt": "{Items:[...],id:\"minecraft:chest\"}" }],
  "entities": ["{id:\"minecraft:cow\",Pos:[...]}"],
  "extra": { "structures": "{...}" }
}
```

- **`sections[].y`**: セクション番号（Y 座標 ÷ 16 を切り下げ）。`-4` なら Y=-64〜-49。
- **`blocks.palette`**: 番号 → ブロックステート。**使われているものだけ、文字列順**に並びます。
- **`blocks.layers`**: 16 個の文字列。`layers[n]` がセクション内の高さ n（0〜15）の 1 段分で、
  16×16 = 256 マスを **z 方向 → x 方向**の順（`z*16 + x`）に並べて **RLE** にしたものです。
  `a*n` は「パレット番号 a が n 個連続」、`a` だけなら 1 個。空白区切り。
  パレットが 1 種類だけのセクションは `layers` を省略します（全部そのブロック）。
- **`biomes`**: 4×4×4 = 64 セルを `cells`（RLE、`y*16 + z*4 + x` 順）で持ちます。1 種類なら省略。
- **`blockEntities` / `entities` / `extra`**: SNBT 文字列です。キーはアルファベット順で、型が分かるよう
  `1b`（byte）・`1s`（short）・`1L`（long）・`1.0f`（float）・`1.0d`（double）の接尾辞が付きます。
  ブロックエンティティの座標は `pos` から復元されるので、`nbt` の中には `x/y/z` を書きません。

### 保存しないもの（復元時にサーバーが作り直す）

光量（`SkyLight` / `BlockLight`）、`Heightmaps`、`LastUpdate`、`isLightOn`。復元したワールドは初回ロード時に光量が再計算されます。
**POI（`poi/`）と `playerdata/` は含みません。** POI は村人の職業ブロックなどの記録で、無くてもゲームは動きますが、
村人が職場や寝床を探し直すことがあります。プレイヤーデータは個人情報のため意図的に外しています。

## 注意

- 実サーバー（Paper）の本番ワールドでの確認はまだです。必ず**コピーしたワールドで**
  `to-text` → `verify` → `to-world` を試してから運用してください。
  確認済みなのは、1.18.2 / 1.19.4 / 1.20.6 / 1.21.1 の実チャンクデータと、合成ワールドによる往復一致です。
- 新しいバージョンのワールド配置（`dimensions/<名前空間>/<名前>/region`）にも対応していますが、実物での確認は未了です。
- `level.snbt` には `LastPlayed` など毎回変わる値が含まれるため、`to-text` のたびに少し差分が出ます。
- 大きなワールドは Git に載せにくいので、保存するディメンションを `--dimension` で絞るなど運用で調整してください。
  目安: ノイズの多い地形 256 チャンクで約 8MB（圧縮すると約 1MB）。

## テスト

```bash
cd 管理ツール/world-text && npm test
```

bit パックは BigInt で別実装した参照と突き合わせています。合成ワールドで ワールド → テキスト → ワールド → テキスト が
完全一致することも確認します。
