# world-text

Minecraft（Java版・統合版 Bedrock版）のワールドを、**Git の差分で読めるテキスト**と相互変換する CLI です。
サーバーを止めたあとも、リポジトリ上のテキストを PR で編集 → マージ後にワールドへ復元、という流れを可能にするためのツールです。

- Node.js 18 以上。**外部ライブラリ不要**（`npm install` は要りません）。
- 対応: **Java 版** 1.18 以降（`DataVersion` 2825 以上。Paper のワールドフォルダがそのまま使えます）と、
  **統合版（Bedrock 版）** のワールド（サブチャンク形式 v1 / v8 / v9。詳しくは「統合版（Bedrock 版）」の節）。
  どちらの版かはワールドフォルダから自動判定します（`db/CURRENT` があれば統合版）。
- 未対応: Java 版 1.17 以前のチャンク形式、LZ4 圧縮のリージョン、**Java ⇔ 統合版のワールド変換**（ブロック名や状態の対応表が要るため）。
- `.mcworld` は zip なので、展開したフォルダ（`level.dat` と `db/` があるもの）を指定してください。

## 使い方

```bash
# ワールド → テキスト
node 管理ツール/world-text/cli.js to-text  <ワールドフォルダ> <テキストフォルダ>

# テキスト → ワールド
node 管理ツール/world-text/cli.js to-world <テキストフォルダ> <ワールドフォルダ>

# テキストが壊れていないか検査（ワールド不要。PR のチェック向け）
node 管理ツール/world-text/cli.js validate <テキストフォルダ>

# 手で編集したチャンクの整形を、ツールの出力と同じ形にそろえる（中身は変えない）
node 管理ツール/world-text/cli.js normalize <テキストフォルダ>

# ワールドとテキストが一致しているか確認
node 管理ツール/world-text/cli.js verify <ワールドフォルダ> <テキストフォルダ>
```

| オプション | 対象 | 意味 |
|---|---|---|
| `--dimension <id>` | to-text / verify / validate / to-world | そのディメンションだけ処理（例 `minecraft:overworld`）。複数指定可。`world.json` の `onlyDimensions` に記録され、次回の `to-text` の既定になる。validate / to-world では「それ以外のディメンションがあればエラー」になる |
| `--x <最小..最大>` | to-text / verify / validate / to-world | このX範囲（ブロック座標、両端を含む）のチャンクだけ処理する。例 `--x -1000..1000`。片側は省略可（`..1000`）。validate / to-world では「範囲外のチャンクがあればエラー」になる |
| `--z <最小..最大>` | 同上 | Z範囲。書き方は `--x` と同じ |
| `--no-entities` | to-text | エンティティ（`entities/`）を含めない |
| `--no-data` | to-text | マップ（Java 版は `data/` 内の `map_*.dat` など、統合版は `map_*`）を含めない。`data/` のそれ以外のファイル（26.x の `world_gen_settings.dat` など、ワールドを開くのに必要なもの）は常に含める |
| `--keep-player` | to-text | プレイヤーデータを残す（Java 版は `level.dat` の `Player`、統合版は `~local_player` と `player_*`）と、スコアボード（`scoreboard.dat`。プレイヤー名を含む）。既定は個人情報なので除く |
| `--layout legacy\|dimensions` | to-world | ワールドフォルダの配置（Java 版）。省略時は `world.json` の記録どおり |
| `--no-compress` | to-world | LevelDB を無圧縮で書く（統合版）。既定は実機と同じ raw deflate |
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

## Paper（26.x）のワールドを、普通のクライアントで開けるようにする

Paper（26.x）は、オーバーワールドのデータ（`world_gen_settings.dat` など）を、ワールド直下の `data/` ではなく、
`dimensions/minecraft/overworld/data/` に置きます。普通のクライアントは直下の `data/minecraft/world_gen_settings.dat` を読み、
無いと「Overworld settings missing」でワールドを開けません。

`to-text` は、**直下の `data/` に無いファイルだけを**、オーバーワールドのフォルダの `data/` から、直下の `data/` として取り込みます
（同じ名前が直下にあれば直下を優先。`paper/` 以下は Paper 専用なので取り込みません。`--no-data` ならマップは除きます）。
復元（`to-world`）すると、普通のクライアントが読む位置に戻ります。

サーバーからコピーするときは、`data/` と `dimensions/minecraft/overworld/data/` も、含めてください。

## 統一ファイル（`.worldtext`）

テキスト形式のフォルダを 1 つにまとめて受け渡すときの形です。**中身は、このフォルダ全体（`world.json`、`level.snbt`、`dimensions/…`）を zip にしたものです。**
zip と区別がつくよう、拡張子を `.worldtext` にします（Web の変換ページと投稿ページは、この形でやり取りします）。

- Web の変換ページが「ワールド → テキスト」で出力するのは、`world.worldtext` です。
- 自分で作るなら、テキストフォルダを zip にして、拡張子を `.worldtext` に変えます。逆に、中を見たいときは、拡張子を `.zip` に戻して展開します。
- Git のリポジトリでは、チャンクごとのファイルのまま管理します（差分が読めるように、1 つにまとめません）。

## 範囲を絞る（`--x` / `--z`）

大きなワールドは、必要な範囲だけをテキストにできます。たとえば X も Z も -1000〜1000 ブロックの範囲なら次のとおりです。

```bash
node tools/world-text/cli.js to-text <ワールドフォルダ> world --x -1000..1000 --z -1000..1000
```

- 座標は**ブロック座標**で、両端を含みます。`..1000` や `-1000..` のように片側だけ指定すると、もう片側は無制限です。
  `--x` だけ、`--z` だけの指定もできます。**Y（高さ）は制限できません**。
- チャンクは分割できないので、**範囲にかかるチャンクは丸ごと含まれます**（実際の範囲は 16 ブロック単位で少し広がります）。
  チャンクに属するエンティティ・ブロックエンティティも、そのチャンクと一緒に扱われます。
- すべてのディメンションに同じ範囲が適用されます（絞りたいディメンションは `--dimension` と併用）。
- 範囲に関係なく含まれるもの: `level.dat`（`level.snbt`）、Java 版の `data/`、統合版の `misc/`（マップ等）と `files/`。
  容量を減らしたいときは `--no-data` も使ってください。
- `verify` には、`to-text` で付けたものと**同じオプション**（`--x` `--z` `--no-data` など）を付けてください。違うと差分として報告されます。
- **対象のディメンションも同じ仕組みで制限できます。** たとえばエンドを外して運用するなら、最初の `to-text` に
  `--dimension minecraft:overworld --dimension minecraft:the_nether` を付けます。`world.json` に `"onlyDimensions"` が記録され、
  以降は省略しても同じになります。`validate` と `to-world` は、許可されていないディメンションがあるとエラーにします。
  `world.json` に載せずに `dimensions/` へ置かれたディメンションも検出します。CI などでは `--dimension` を明示してください。
- **範囲は `world.json` に記録されます**（`"range": { "x": "-1000..1000", "z": "-1000..1000" }`）。
  - `to-text` で `--x` / `--z` を省略すると、**出力先の `world.json` に記録された範囲が自動で使われます**（「記録された範囲を使います」と表示されます）。
    貢献用リポジトリのように範囲を決めて運用するとき、うっかり範囲外を混ぜないための仕組みです。
  - `--no-data` を付けて出力した場合も、`world.json` に `"noData": true` が記録され、次回以降の `to-text`（`--no-data` 省略時）の既定になります。
  - `validate` と `to-world` は、記録された範囲の外のチャンクがあるとエラーにします。`--x` / `--z` を付けると、その範囲も守ります。
    `world.json` の `range` は書き換えられるので、CI などでは `--x` / `--z` を明示してください。
- **`to-text` は出力先の `dimensions/` を作り直します。** すでにあるテキストへ範囲を絞って出力すると、範囲外のチャンクのテキストは消えます。
  範囲を絞って運用するときは、最初から最後まで同じ範囲で `to-text` してください。
- 範囲を絞ったテキストを `to-world` で戻すと、**その範囲のチャンクだけを持つ新しいワールド**になります。
  元のワールドの別の場所と合体させる機能はありません。

## 統合版（Bedrock 版）

`to-text` に統合版のワールドフォルダを渡すと、Java 版と同じ骨格のテキストになります。`to-world` / `validate` / `verify` は
`world.json` の `"edition": "bedrock"` を見て自動で統合版として動きます。

```
<テキストフォルダ>/
  world.json        edition・level.dat のヘッダ情報(levelDat)・ディメンション一覧
  level.snbt        level.dat（8バイトのヘッダを除いたNBT）をSNBTにしたもの
  files/            levelname.txt、world_behavior_packs.json、world_resource_packs.json（そのままコピー）
  misc/*.json       チャンクに属さないLevelDBのキー（マップ・スコアボード・ポータル等）。1キー=1ファイル
  dimensions/<名前空間>/<名前>/chunks/r.<rx>.<rz>/c.<cx>.<cz>.json
```

ディメンションは `minecraft:overworld` / `minecraft:the_nether` / `minecraft:the_end`、それ以外は `bedrock:dimension_<番号>` です。

チャンクのファイルは Java 版とほぼ同じ見た目です。

```json
{
  "chunk": [0, 0],
  "chunkVersion": 42,
  "finalized": 2,
  "sections": [
    {
      "y": 0,
      "format": 9,
      "storages": [
        {
          "palette": {
            "0": "minecraft:air@18168865",
            "1": "minecraft:deepslate[pillar_axis=\"y\"]@18168865"
          },
          "layers": ["1*256", "0 1*255", "..."]
        }
      ]
    }
  ],
  "biomes": { "heightmap": "170*14 292 ...", "storages": [{ "palette": { "0": "24" } }, "same", "..."] },
  "blockEntities": [{ "pos": [3, 18, 0], "nbt": "{Active:1b,id:\"Conduit\"}" }],
  "entities": [{ "id": "0000000b00000004", "nbt": "{...}" }],
  "extra": { "63": "0d04b7489a446af0" }
}
```

- **`sections[].storages`**: 1 つ目がブロック、2 つ目（あれば）が水没状態などの層です。`layers` の読み方は Java 版と同じです
  （高さ y=0〜15 の 16 行、各行は `z*16 + x` の 256 マスを RLE にしたもの）。同じブロックだけのときは `layers` がありません。
- **パレットの書式**: `名前[状態=値,…]@ブロックのバージョン`。値は `true`/`false`、整数、`"文字列"` のいずれか。
  この形に収まらないものは、完全な SNBT `{name:…,states:…}` で書かれます（情報は落ちません）。
- **`biomes`**: `heightmap` は 256 個の高さ（RLE）、`storages` は下のセクションから順のバイオーム（IDは数値のまま）。
  `"same"` は「1 つ下と同じ」です。
- **`entities`**: 実機では別のキー（`digp…` と `actorprefix…`）に入っているものを、チャンクごとにまとめています。
  `id` はキーに使われる 8 バイト（16 進数）で、`UniqueID` とは別物なので書き換えないでください。複数のチャンクが同じエンティティを
  参照することがあり、その場合は同じ内容を両方のファイルに持ちます（内容が食い違うと `validate` がエラーにします）。
- **`extra`**: 意味を解釈しない値で、キーはチャンクのタグ番号、値は 16 進数のバイト列です。そのまま書き戻します。
- **`misc/`**: NBT として読める値は SNBT、そうでないものは base64 で持ちます。マップ（`map_*`）は 1 枚あたり数十 KB と大きいので、
  容量が気になる場合は `--no-data` で除外できます。

### 統合版でも保存しないもの

- ブロックのパレットの並び順や、`bits` の取り方は**正規化**されます（意味は同じで、バイト列は元と一致しないことがあります）。
- `world_icon.jpeg`、`level.dat_old`、LevelDB のログ・古い世代のファイルは含みません。復元すると `db/` は新しく作り直され、
  初回に開いたときにゲームが整理します。
- **プレイヤーデータは既定で除外**します（`~local_player` と `player_*`）。

### 検証状況（統合版）

- **実機のワールドで確認済み**: 実際の Bedrock サーバーが保存したワールド（約 6,800 チャンク、サブチャンク約 6 万個、エンティティ、マップ）を
  `to-text` → `validate` → `to-world` → `verify` し、一致することを確認しています。
- 実機のワールドに含まれていたサブチャンクは形式 v9 だけです。v1 / v8 は仕様に基づく実装で、合成データのテストでのみ確認しています。
- **LevelDB の書き込みは、実機が書いたファイルと突き合わせて確認**しています。実機の `.ldb` のブロック 364 個を展開して
  このツールのビルダーで組み直すとすべてバイト一致し、CRC と MANIFEST のレコードもすべて一致しました。
- **未確認**: 復元したワールドを **実際の Bedrock（ゲーム／専用サーバー）で開く**ところまでは確認できていません。
  標準の LevelDB での読み出し確認も、環境の都合でできていません。必ず**コピーしたワールドで**開けることを確かめてください。
  `--no-compress` は、標準のLevelDBでも読める無圧縮ブロックで書くので、開けないときの切り分けに使えます。

## 注意

- **Java 版**: 実サーバー（Paper）の本番ワールドでの確認はまだです。必ず**コピーしたワールドで**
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
