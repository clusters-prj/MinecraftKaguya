# mappings/

Java 版 ⇔ 統合版の変換（`convert`）で使うデータです。使い方と範囲は [../README.md](../README.md) の「版の変換」を見てください。

| ファイル | 作り方 |
|---|---|
| `block-names.json` | 手書き。名前が違うブロックだけ（Java 版 → 統合版）。テストで、双方のカタログに存在し、変換先が重複しないことを確認している |
| `bedrock-blocks.json` | `build-catalog.js bedrock` で、「全ブロック展示」の統合版ワールド（全ブロックを既定の状態で並べたもの）から作る |
| `java-blocks.json` | `build-catalog.js java` で、Java 版のテキスト（このリポジトリの `world/`）から作る |
| `biomes.json` | 手書き。バイオーム名 → 統合版の ID |

```bash
node mappings/build-catalog.js bedrock <統合版のテキストフォルダ> mappings/bedrock-blocks.json
node mappings/build-catalog.js java    <Java版のテキストフォルダ> mappings/java-blocks.json
```

## 広げるとき

- **統合版 → Java で対応先になれるのは、`java-blocks.json` にあるブロックだけ**です（実際のワールドに出てきたものから作っているため）。
  Java 版に存在するのにカタログに無いブロックがあるときは、そのブロックを含む Java 版のワールドをテキスト化して、`build-catalog.js java` を作り直してください。
- 名前が違うブロックは `block-names.json` に足します。プロパティの扱いが違うものは `../src/convert/blocks.js` の `GROUPS`（系統ごとの規則）に足します。
  値の意味（向きの数値など）は、**実機で確認してから**規則にしてください。確認できていないものを推測で足すと、建物が回転・反転します。
- 変換できないブロックの一覧と、それが何チャンクに影響するかは、`node cli.js convert <元> <出力> --to <版> --base <基準> --dry-run` で見られます。
