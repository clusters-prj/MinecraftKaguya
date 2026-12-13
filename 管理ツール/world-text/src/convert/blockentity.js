'use strict';
// ブロックエンティティ（看板の文字・入れ物の中身・スポナーなど）の Java ⇔ 統合版の変換。
// Java も統合版のテキスト形式も、ブロックエンティティを { pos, nbt }（nbt は SNBT の文字列）で持つ。
const snbt = require('../snbt');
const bedrockCatalog = require('../../mappings/bedrock-blocks.json');
const blockNames = require('../../mappings/block-names.json');

// ---- 看板の文字
// Java: {front_text:{color, has_glowing_text, messages:[4つ]}, back_text:{...}, is_waxed, id:"minecraft:sign"}。messages の各要素は、文字列・{text, color, ...}・{"": 文字列}（リストの中で文字列を包んだ形）
// 統合版: {FrontText:{Text:"1行目\n2行目\n3行目\n4行目", SignTextColor:<ARGB の整数>, IgnoreLighting:<光る文字>, ...}, BackText:{...}, IsWaxed, id:"Sign"}
// 統合版の TextOwner（書いた人の Xbox ユーザー ID）は、個人情報なので、読んでも書かない。
const DYE_RGB = { white: 0xF9FFFE, orange: 0xF9801D, magenta: 0xC74EBD, light_blue: 0x3AB3DA, yellow: 0xFED83D, lime: 0x80C71F, pink: 0xF38BAA, gray: 0x474F52, light_gray: 0x9D9D97, cyan: 0x169C9C, purple: 0x8932B8, blue: 0x3C44AA, brown: 0x835432, green: 0x5E7C16, red: 0xB02E26 };
const argb = (rgb) => (0xFF000000 | rgb) | 0;
const SIGN_BLACK = -16777216; // 実機の看板の黒（0xFF000000）
const TEXT_CODES = { black: '0', dark_blue: '1', dark_green: '2', dark_aqua: '3', dark_red: '4', dark_purple: '5', gold: '6', gray: '7', dark_gray: '8', blue: '9', green: 'a', aqua: 'b', red: 'c', light_purple: 'd', yellow: 'e', white: 'f' };
const STYLE_CODES = { bold: 'l', italic: 'o', obfuscated: 'k', strikethrough: 'm', underlined: 'n' };
const q = (s) => JSON.stringify(s);

/** SNBT のリストのタグ → 各要素のタグの配列（リストは { type: 要素の型, items: [値...] } を持つ） */
const listTags = (tag) => (tag && tag.type === 'list' && tag.value && Array.isArray(tag.value.items) ? tag.value.items.map((v) => ({ type: tag.value.type, value: v })) : []);

/** Java の文字コンポーネント（SNBT のタグ）→ 統合版の書式つき文字列（色・太字などは § の書式コード） */
function componentText(tag) {
  if (!tag) return '';
  if (tag.type === 'string') return tag.value;
  if (tag.type === 'list') return listTags(tag).map(componentText).join('');
  if (tag.type !== 'compound') return '';
  const m = tag.value;
  const t = m.get('text') || m.get('');
  let s = t && t.type === 'string' ? t.value : '';
  const extra = m.get('extra');
  s += listTags(extra).map(componentText).join('');
  let codes = '';
  const c = m.get('color');
  if (c && c.type === 'string' && TEXT_CODES[c.value]) codes += `§${TEXT_CODES[c.value]}`;
  for (const [k, code] of Object.entries(STYLE_CODES)) { const v = m.get(k); if (v && Number(v.value) === 1) codes += `§${code}`; }
  return codes && s ? `${codes}${s}§r` : s;
}

/** Java の看板のブロックエンティティ → 統合版のブロックエンティティ（SNBT）。読めなければ null */
function javaSignToBedrock(nbtText, bedrockId = 'Sign') {
  let t;
  try { t = snbt.parse(nbtText); } catch { return null; }
  const side = (name) => {
    const s = t.value.get(name);
    const lines = ['', '', '', ''];
    let color = SIGN_BLACK;
    let glow = 0;
    if (s && s.type === 'compound') {
      const msgs = s.value.get('messages');
      listTags(msgs).slice(0, 4).forEach((m, i) => { lines[i] = componentText(m).replace(/\n/g, ' '); });
      const c = s.value.get('color');
      if (c && c.type === 'string' && DYE_RGB[c.value] !== undefined) color = argb(DYE_RGB[c.value]);
      const g = s.value.get('has_glowing_text');
      if (g && Number(g.value) === 1) glow = 1;
    }
    return `{FilteredText:"",HideGlowOutline:0b,IgnoreLighting:${glow}b,PersistFormatting:1b,SignTextColor:${color},Text:${q(lines.join('\n'))}}`;
  };
  const w = t.value.get('is_waxed');
  return `{BackText:${side('back_text')},BlockEntityVersion:0,FrontText:${side('front_text')},IsWaxed:${w && Number(w.value) === 1 ? 1 : 0}b,id:${q(bedrockId)}}`;
}

const nearestDye = (v) => {
  if (v === SIGN_BLACK || v === 0) return 'black';
  const r = (v >> 16) & 255, g = (v >> 8) & 255, b = v & 255;
  let best = 'black', bd = (0x1D - r) ** 2 + (0x1D - g) ** 2 + (0x21 - b) ** 2;
  for (const [n, rgb] of Object.entries(DYE_RGB)) {
    const d = (((rgb >> 16) & 255) - r) ** 2 + (((rgb >> 8) & 255) - g) ** 2 + ((rgb & 255) - b) ** 2;
    if (d < bd) { bd = d; best = n; }
  }
  return best;
};

/** 統合版の看板のブロックエンティティ → Java の看板のブロックエンティティ（SNBT）。書式コードは外す。読めなければ null */
function bedrockSignToJava(nbtText) {
  let t;
  try { t = snbt.parse(nbtText); } catch { return null; }
  const side = (name) => {
    const s = t.value.get(name);
    let lines = ['', '', '', ''];
    let color = 'black';
    let glow = 0;
    if (s && s.type === 'compound') {
      const tx = s.value.get('Text');
      if (tx && tx.type === 'string') { const parts = tx.value.split('\n'); lines = [0, 1, 2, 3].map((i) => (parts[i] || '').replace(/§[0-9a-fk-or]/gi, '')); }
      const c = s.value.get('SignTextColor');
      if (c && c.type === 'int') color = nearestDye(c.value);
      const g = s.value.get('IgnoreLighting');
      if (g && Number(g.value) === 1) glow = 1;
    }
    return `{color:${q(color)},has_glowing_text:${glow}b,messages:[${lines.map(q).join(',')}]}`;
  };
  const w = t.value.get('IsWaxed');
  return `{back_text:${side('BackText')},front_text:${side('FrontText')},id:"minecraft:sign",is_waxed:${w && Number(w.value) === 1 ? 1 : 0}b}`;
}


// ---------------------------------------------------------------- アイテム
// Java:    {Slot:0b, count:12, id:"minecraft:apple", components:{...}}
// 統合版:  {Count:12b, Damage:0s, Name:"minecraft:apple", Slot:0b, WasPickedUp:0b, Block:{...}（ブロックのとき）, tag:{...}}
// 変換するのは、名前・個数・位置・名前・説明文・エンチャント・耐久・修理コスト・（ポーションの種類）。ほかの components は、捨てる（件数を報告する）。

const ENCHANT_IDS = {
  protection: 0, fire_protection: 1, feather_falling: 2, blast_protection: 3, projectile_protection: 4, thorns: 5, respiration: 6, depth_strider: 7,
  aqua_affinity: 8, sharpness: 9, smite: 10, bane_of_arthropods: 11, knockback: 12, fire_aspect: 13, looting: 14, efficiency: 15, silk_touch: 16,
  unbreaking: 17, fortune: 18, power: 19, punch: 20, flame: 21, infinity: 22, luck_of_the_sea: 23, lure: 24, frost_walker: 25, mending: 26,
  binding_curse: 27, vanishing_curse: 28, impaling: 29, riptide: 30, loyalty: 31, channeling: 32, multishot: 33, piercing: 34, quick_charge: 35,
  soul_speed: 36, swift_sneak: 37, wind_burst: 38, density: 39, breach: 40,
};
// 統合版のポーションの種類（Damage の値）。実機で確認したのは、水の瓶=0・凡庸=1・濃厚=3。残りは、一般的な並びに基づく予想
const POTION_TYPES = ['water', 'mundane', 'long_mundane', 'thick', 'awkward', 'night_vision', 'long_night_vision', 'invisibility', 'long_invisibility', 'leaping', 'long_leaping', 'strong_leaping',
  'fire_resistance', 'long_fire_resistance', 'swiftness', 'long_swiftness', 'strong_swiftness', 'slowness', 'long_slowness', 'water_breathing', 'long_water_breathing', 'healing', 'strong_healing',
  'harming', 'strong_harming', 'poison', 'long_poison', 'strong_poison', 'regeneration', 'long_regeneration', 'strong_regeneration', 'strength', 'long_strength', 'strong_strength',
  'weakness', 'long_weakness', 'decay', 'turtle_master', 'long_turtle_master', 'strong_turtle_master', 'slow_falling', 'long_slow_falling', 'strong_slowness'];
const POTION_ALIASES = { wither: 'decay', 'luck': 'water' };

// 旗: 統合版の色の番号は、染料の色の逆の並び（黒=0 と 白=15 を実機で確認。ほかは一般的な並びに基づく予想）。柄は、2〜3文字の記号（cr=十字, hh=上半分, rs=右の縞 を実機で確認）
const BANNER_COLORS = { black: 0, red: 1, green: 2, brown: 3, blue: 4, purple: 5, cyan: 6, light_gray: 7, gray: 8, pink: 9, lime: 10, yellow: 11, light_blue: 12, magenta: 13, orange: 14, white: 15 };
const BANNER_PATTERNS = {
  stripe_bottom: 'bs', stripe_top: 'ts', stripe_left: 'ls', stripe_right: 'rs', stripe_center: 'cs', stripe_middle: 'ms', stripe_downright: 'drs', stripe_downleft: 'dls',
  small_stripes: 'ss', cross: 'cr', straight_cross: 'sc', diagonal_left: 'ld', diagonal_right: 'rd', diagonal_up_left: 'lud', diagonal_up_right: 'rud', half_vertical: 'vh',
  half_vertical_right: 'vhr', half_horizontal: 'hh', half_horizontal_bottom: 'hhb', square_bottom_left: 'bl', square_bottom_right: 'br', square_top_left: 'tl', square_top_right: 'tr',
  triangle_bottom: 'bt', triangle_top: 'tt', triangles_bottom: 'bts', triangles_top: 'tts', circle: 'mc', rhombus: 'mr', border: 'bo', curly_border: 'cbo', bricks: 'bri',
  gradient: 'gra', gradient_up: 'gru', creeper: 'cre', skull: 'sku', flower: 'flo', mojang: 'moj', globe: 'glb', piglin: 'pig', flow: 'flw', guster: 'gus',
};

/** 旗のブロックエンティティ。色は、ブロックの名前（blue_banner など）から。ブロックが旗でなければ null */
function bannerToBedrock(t, javaState) {
  const m = /^minecraft:([a-z_]+?)_(?:wall_)?banner(?:\[|$)/.exec(javaState || '');
  if (!m || BANNER_COLORS[m[1]] === undefined) return null;
  const patterns = [];
  for (const p of listTags(t.value.get('patterns'))) {
    if (p.type !== 'compound') continue;
    const c = p.value.get('color');
    const pt = p.value.get('pattern');
    const color = c && c.type === 'string' ? BANNER_COLORS[c.value] : undefined;
    const code = pt && pt.type === 'string' ? BANNER_PATTERNS[pt.value.replace(/^minecraft:/, '')] : undefined;
    if (color !== undefined && code) patterns.push(`{Color:${color},Pattern:${q(code)}}`);
  }
  return `{Base:${BANNER_COLORS[m[1]]},BlockEntityVersion:0,${patterns.length ? `Patterns:[${patterns.join(',')}],` : ''}Type:0,id:"Banner"}`;
}

const BANNER_COLOR_NAMES = Object.fromEntries(Object.entries(BANNER_COLORS).map(([k, v]) => [v, k]));
const BANNER_PATTERN_NAMES = Object.fromEntries(Object.entries(BANNER_PATTERNS).map(([k, v]) => [v, k]));

/** 統合版の旗のブロックエンティティ → { color: ベースの色の名前, patterns: Java の patterns の SNBT（無ければ空文字） }。読めなければ null */
function bannerToJava(nbtText) {
  let t;
  try { t = snbt.parse(nbtText); } catch { return null; }
  const base = t.value.get('Base');
  const color = base && BANNER_COLOR_NAMES[Number(base.value)];
  if (!color) return null;
  const patterns = [];
  for (const p of listTags(t.value.get('Patterns'))) {
    if (p.type !== 'compound') continue;
    const c = p.value.get('Color');
    const pt = p.value.get('Pattern');
    const cn = c && BANNER_COLOR_NAMES[Number(c.value)];
    const pn = pt && pt.type === 'string' && BANNER_PATTERN_NAMES[pt.value];
    if (cn && pn) patterns.push(`{color:${q(cn)},pattern:${q(`minecraft:${pn}`)}}`);
  }
  return { color, patterns: patterns.length ? `patterns:[${patterns.join(',')}],` : '' };
}

/** 本のページ（Java は {raw:"..."} か、文字列、コンポーネント）→ 統合版の {photoname, text} */
const pageText = (p) => {
  if (p.type === 'compound') { const raw = p.value.get('raw'); if (raw) return raw.type === 'string' ? raw.value : componentText(raw); }
  return componentText(p);
};
const bookTitle = (t) => (t && t.type === 'compound' && t.value.get('raw') ? pageText(t) : t ? componentText(t) : '');

const SKIP_NAME_MAP = /_(sign|hanging_sign|bed|banner|head|skull)$/; // ブロック名とアイテム名が違うもの（ブロックの対応表を使わない）
const bedrockItemName = (id) => (SKIP_NAME_MAP.test(id) ? id : (blockNames[id] || id));
const keyOk = (k) => /^[A-Za-z0-9_.+-]+$/.test(k);

/** ブロックアイテムの Block タグ（統合版の既定の状態）。ブロックでなければ空文字 */
function blockTag(name) {
  const st = bedrockCatalog.blocks[name];
  if (!st) return '';
  const props = Object.keys(st).sort().map((k) => {
    const v = st[k];
    return `${keyOk(k) ? k : q(k)}:${typeof v === 'boolean' ? (v ? '1b' : '0b') : typeof v === 'number' ? v : q(String(v))}`;
  });
  return `Block:{name:${q(name)},states:{${props.join(',')}},version:${bedrockCatalog.stateVersion}}`;
}

const compGet = (m, name) => m.get(name) || m.get(`minecraft:${name}`);
/** components（compound のタグ）→ Map（キーの minecraft: を外す） */
function components(itemMap) {
  const out = new Map();
  const c = itemMap.get('components');
  if (c && c.type === 'compound') for (const [k, v] of c.value) out.set(k.replace(/^minecraft:/, ''), v);
  return out;
}

/** Java のアイテム（compound の Map）→ 統合版のアイテムの SNBT。slot: 書く Slot（null なら書かない）。drop(kind) で、捨てたものを数える */
function javaItemToBedrock(m, slot, drop) {
  const idTag = m.get('id');
  if (!idTag || idTag.type !== 'string') return null;
  const jid = idTag.value;
  const countTag = m.get('count') || m.get('Count');
  const count = Math.max(1, Math.min(127, countTag ? Number(countTag.value) : 1));
  const comps = components(m);
  const name = bedrockItemName(jid);
  let damage = 0;
  const tag = [];
  // 耐久・修理コスト
  const dmg = comps.get('damage');
  if (dmg) tag.push(`Damage:${Number(dmg.value)}`); comps.delete('damage');
  const rc = comps.get('repair_cost');
  if (rc) tag.push(`RepairCost:${Number(rc.value)}`); comps.delete('repair_cost');
  // 名前・説明文
  const display = [];
  const cn = comps.get('custom_name');
  if (cn) display.push(`Name:${q(componentText(cn))}`); comps.delete('custom_name');
  const lore = comps.get('lore');
  if (lore && lore.type === 'list') display.push(`Lore:[${listTags(lore).map((l) => q(componentText(l))).join(',')}]`); comps.delete('lore');
  if (display.length) tag.push(`display:{${display.join(',')}}`);
  // エンチャント
  const en = comps.get('enchantments') || comps.get('stored_enchantments');
  const enKey = comps.has('enchantments') ? 'enchantments' : 'stored_enchantments';
  if (en && en.type === 'compound') {
    const levels = en.value.get('levels') && en.value.get('levels').type === 'compound' ? en.value.get('levels').value : en.value;
    const list = [];
    for (const [k, v] of levels) {
      const id = ENCHANT_IDS[k.replace(/^minecraft:/, '')];
      if (id !== undefined && typeof v.value === 'number') list.push(`{id:${id}s,lvl:${Math.min(32767, v.value)}s}`);
    }
    if (list.length) tag.push(`${enKey === 'enchantments' ? 'ench' : 'StoredEnchantments'}:[${list.join(',')}]`);
  }
  comps.delete('enchantments'); comps.delete('stored_enchantments');
  // ポーション
  const pc = comps.get('potion_contents');
  if (/^minecraft:(potion|splash_potion|lingering_potion)$/.test(jid) && pc && pc.type === 'compound') {
    const p = pc.value.get('potion');
    if (p && p.type === 'string') {
      const key = p.value.replace(/^minecraft:/, '');
      const i = POTION_TYPES.indexOf(POTION_ALIASES[key] || key);
      if (i >= 0) damage = i; else drop(`アイテムのポーション ${p.value}`);
    }
    comps.delete('potion_contents');
  }
  // 本: 書かれた本（題名・著者・ページ）と、書き込める本（ページ）。書いた人の ID（xuid）は、書かない
  const wb = comps.get('written_book_content');
  if (jid === 'minecraft:written_book' && wb && wb.type === 'compound') {
    const author = wb.value.get('author');
    const pages = listTags(wb.value.get('pages')).map((p) => `{photoname:"",text:${q(pageText(p))}}`);
    tag.push(`author:${q(author && author.type === 'string' ? author.value : '')}`, 'generation:0', `pages:[${pages.join(',')}]`, `title:${q(bookTitle(wb.value.get('title')))}`, 'xuid:""');
    comps.delete('written_book_content');
  }
  const wr = comps.get('writable_book_content');
  if (jid === 'minecraft:writable_book' && wr && wr.type === 'compound') {
    tag.push(`pages:[${listTags(wr.value.get('pages')).map((p) => `{photoname:"",text:${q(pageText(p))}}`).join(',')}]`);
    comps.delete('writable_book_content');
  }
  comps.delete('rarity'); comps.delete('max_stack_size');
  for (const k of comps.keys()) drop(`アイテムの components ${k}`);
  const block = blockTag(name);
  return `{${block ? `${block},` : ''}Count:${count}b,Damage:${damage}s,Name:${q(name)}${slot === null ? '' : `,Slot:${slot}b`},WasPickedUp:0b${tag.length ? `,tag:{${tag.join(',')}}` : ''}}`;
}

const EMPTY_ITEM = '{Count:0b,Damage:0s,Name:"",WasPickedUp:0b}';

/** Java の Items（リスト）→ [{ slot, m }]（slot は数、m は compound の Map） */
function itemEntries(t) {
  const items = t.value.get('Items');
  const out = [];
  for (const it of listTags(items)) {
    if (it.type !== 'compound') continue;
    const sl = it.value.get('Slot');
    out.push({ slot: sl ? Number(sl.value) : out.length, m: it.value });
  }
  return out;
}

/** スロット番号つきの Items（チェストなど）。remap で、スロット番号を変えられる */
function slottedItems(t, drop, remap = (s) => s) {
  const items = [];
  for (const e of itemEntries(t)) { const s = javaItemToBedrock(e.m, remap(e.slot), drop); if (s) items.push(s); }
  return `[${items.join(',')}]`;
}
/** 固定の長さ（本棚は6、棚は3）で、Slot を書かず、空の枠は空のアイテム */
function fixedItems(t, n, drop) {
  const arr = Array.from({ length: n }, () => EMPTY_ITEM);
  for (const e of itemEntries(t)) if (e.slot >= 0 && e.slot < n) { const s = javaItemToBedrock(e.m, null, drop); if (s) arr[e.slot] = s; }
  return `[${arr.join(',')}]`;
}

const num = (t, k, d = 0) => { const v = t.value.get(k); return v && typeof v.value === 'number' ? v.value : d; };

const CONTAINERS = {
  'minecraft:chest': (t, drop) => `{BlockEntityVersion:0,Findable:0b,Items:${slottedItems(t, drop)},id:"Chest"}`,
  'minecraft:trapped_chest': (t, drop) => `{BlockEntityVersion:0,Findable:0b,Items:${slottedItems(t, drop)},id:"Chest"}`,
  'minecraft:barrel': (t, drop) => `{BlockEntityVersion:0,Findable:0b,Items:${slottedItems(t, drop)},id:"Barrel"}`,
  'minecraft:hopper': (t, drop) => `{BlockEntityVersion:0,Items:${slottedItems(t, drop)},TransferCooldown:${num(t, 'TransferCooldown')},id:"Hopper"}`,
  'minecraft:furnace': (t, drop) => furnace(t, drop, 'Furnace'),
  'minecraft:blast_furnace': (t, drop) => furnace(t, drop, 'BlastFurnace'),
  'minecraft:smoker': (t, drop) => furnace(t, drop, 'Smoker'),
  // 醸造台: Java のスロットは 0〜2=瓶, 3=材料, 4=燃料。統合版は 0=材料, 1〜3=瓶, 4=燃料（実機で確認: 瓶は 1〜3）
  'minecraft:brewing_stand': (t, drop) => `{BlockEntityVersion:0,CookTime:${num(t, 'BrewTime')}s,FuelAmount:${num(t, 'Fuel')}s,FuelTotal:${num(t, 'Fuel') > 0 ? 20 : 0}s,Items:${slottedItems(t, drop, (s) => (s <= 2 ? s + 1 : s === 3 ? 0 : s))},id:"BrewingStand"}`,
  'minecraft:chiseled_bookshelf': (t, drop) => `{BlockEntityVersion:0,Items:${fixedItems(t, 6, drop)},LastInteractedSlot:${num(t, 'last_interacted_slot', -1)},id:"ChiseledBookshelf"}`,
  'minecraft:shelf': (t, drop) => `{BlockEntityVersion:0,Items:${fixedItems(t, 3, drop)},id:"Shelf"}`,
};
function furnace(t, drop, id) {
  return `{BlockEntityVersion:0,BurnDuration:${num(t, 'lit_total_time')}s,BurnTime:${num(t, 'lit_time_remaining')}s,CookTime:${num(t, 'cooking_time_spent')}s,Items:${slottedItems(t, drop)},StoredXPInt:0,id:"${id}"}`;
}
const isShulker = (id) => id === 'minecraft:shulker_box' || /^minecraft:[a-z_]+_shulker_box$/.test(id);

/** 飾り壺: 4面の陶片（Java は [back, left, right, front] の順。統合版も同じ順と予想）と、入れたアイテム。陶片が無い面は、レンガ */
function decoratedPotToBedrock(t, drop) {
  const sherds = [0, 1, 2, 3].map((i) => {
    const s = listTags(t.value.get('sherds'))[i];
    return q(s && s.type === 'string' ? s.value : 'minecraft:brick');
  });
  const item = t.value.get('item');
  const it = item && item.type === 'compound' ? javaItemToBedrock(item.value, null, drop) : null;
  return `{BlockEntityVersion:0,animation:0b,id:"DecoratedPot",${it ? `item:${it},` : ''}sherds:[${sherds.join(',')}]}`;
}

/** コマンドブロック。種類（衝撃・繰り返し・チェーン）と、条件つきかは、ブロックの状態から。命令・名前・「常にアクティブ」は、ブロックエンティティから */
function commandBlockToBedrock(t, javaState) {
  const m = /^minecraft:(chain_|repeating_)?command_block(?:\[(.*)\])?$/.exec(javaState || '');
  if (!m) return null;
  const mode = m[1] === 'repeating_' ? 1 : m[1] === 'chain_' ? 2 : 0;
  const conditional = /(^|,)conditional=true(,|$)/.test(m[2] || '') ? 1 : 0;
  const cmd = t.value.get('Command');
  const cn = t.value.get('CustomName');
  const auto = num(t, 'auto');
  return `{BlockEntityVersion:0,Command:${q(cmd && cmd.type === 'string' ? cmd.value : '')},CustomName:${q(cn ? componentText(cn) : '')},ExecuteOnFirstTick:0b,LPCommandMode:${mode},LPCondionalMode:${conditional}b,LPRedstoneMode:${auto}b,LastExecution:0L,LastOutput:"",LastOutputIsRawMessage:0b,LastOutputParams:[],SuccessCount:${num(t, 'SuccessCount')},TickDelay:0,TrackOutput:${num(t, 'TrackOutput', 1)}b,Version:57,auto:${auto}b,conditionMet:${num(t, 'conditionMet')}b,id:"CommandBlock",powered:${num(t, 'powered')}b}`;
}

/** Java のブロックエンティティ（{pos, nbt}）→ 統合版の SNBT。対象外・読めないときは null。drop(kind) で、捨てたものを数える */
function javaBlockEntityToBedrock(be, drop, javaState) {
  let t;
  try { t = snbt.parse(be.nbt); } catch { return null; }
  const idTag = t.value.get('id');
  const id = idTag && idTag.value;
  if (id === 'minecraft:sign') return javaSignToBedrock(be.nbt);
  if (id === 'minecraft:hanging_sign') return javaSignToBedrock(be.nbt, 'HangingSign');
  if (id === 'minecraft:command_block') return commandBlockToBedrock(t, javaState);
  if (id === 'minecraft:decorated_pot') return decoratedPotToBedrock(t, drop);
  if (id === 'minecraft:banner') return bannerToBedrock(t, javaState);
  if (CONTAINERS[id]) return CONTAINERS[id](t, drop);
  if (isShulker(id)) return `{BlockEntityVersion:0,Findable:0b,Items:${slottedItems(t, drop)},facing:1b,id:"ShulkerBox"}`;
  if (id === 'minecraft:mob_spawner') {
    const sd = t.value.get('SpawnData');
    const ent = sd && sd.type === 'compound' && sd.value.get('entity');
    const eid = ent && ent.type === 'compound' && ent.value.get('id');
    if (!eid || eid.type !== 'string') return ''; // モブの種類が空のスポナーは、書くものが無い（ブロックだけ）
    return `{BlockEntityVersion:0,Delay:${num(t, 'Delay')}s,DisplayEntityHeight:1.8f,DisplayEntityScale:1.0f,DisplayEntityWidth:0.8f,EntityIdentifier:${q(eid.value)},MaxNearbyEntities:${num(t, 'MaxNearbyEntities', 6)}s,MaxSpawnDelay:${num(t, 'MaxSpawnDelay', 800)}s,MinSpawnDelay:${num(t, 'MinSpawnDelay', 200)}s,RequiredPlayerRange:${num(t, 'RequiredPlayerRange', 16)}s,SpawnCount:${num(t, 'SpawnCount', 4)}s,SpawnRange:${num(t, 'SpawnRange', 4)}s,id:"MobSpawner"}`;
  }
  return null;
}

module.exports = { componentText, listTags, q, bannerToJava, javaSignToBedrock, bedrockSignToJava, javaItemToBedrock, javaBlockEntityToBedrock, POTION_TYPES, ENCHANT_IDS };
