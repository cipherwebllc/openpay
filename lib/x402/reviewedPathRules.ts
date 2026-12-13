import 'server-only';

// 審査済みの掲載の「URL の型 (path rule)」。ジョブごとに支払い URL が変わる売り手のために、掲載の代表 URL のほかに
// 「同じ origin・固定のパス・末尾に接頭辞つき固定長の ID 1 つ」の URL も、同じ掲載の条件で買えるとカタログに書く。
//
// 型を持てるのは、OpenPay が 1 件ずつ審査して env (X402_REVIEWED_PATH_RULES) に書いた掲載だけ。売り手が自分で
// 足す API・画面・KV の項目は無い (env の変更 = 承認事項が審査の関門)。ここがするのは 3 つ:
//   1. env を読んで検査する。1 件でも形が違えば、設定の全体を無効にして警告する (型なし = 今までどおり完全一致だけ)。
//      各項目は、審査した代表 URL (resource)・origin・受取先 (payTo) と、型 (prefix・idPrefix・idLength) を持つ。
//   2. 公開カタログの射影 (lib/x402/discoveryItem.ts) に、条件を満たす掲載の pathRule を渡す。
//   3. 運営の settle 台帳 (lib/x402/settleLedger.ts) に、型の中の URL かどうかを答える (ジョブの ID を残さないため)。
//
// 公開 (2) と台帳 (3) で、設定の読み方が違う。
//   - 公開は厳しく: 1 件でも不正なら 1 つも出さない。`retired: true` の項目も出さない。
//   - 台帳はゆるく: 項目ごとに読み、正しい項目は (retired でも・ほかの項目が不正でも) 切り詰めに使う。型の公開を
//     止めたあとも、買い手のカタログのキャッシュ (5 分) と進行中の購入の settle は遅れて届く。そのときにジョブの ID の
//     全体が支払人と同じ行に残らないようにするため。売り手が営業を続けるかぎり、その URL の settle は (買い手の
//     ALLOWED_HOSTS 経由などで) いつでも届きうる。だから、型を取り下げるときは項目を `retired: true` にして、
//     そのまま残す (消さない。docs/ENV.md)。
// verify / settle / 予約の route はこれを読まない (money-path は変えない)。買い手を守るのは SDK の署名前の照合。
//
// 照合 (matchesPathRule) と型の形の検査は、SDK の packages/x402-sdk/src/pathRule.mjs と同じ結果にする。
// 両方が tests/fixtures/x402/path-rule-vectors.json の同じ表を読む。

import { getAddress, isAddress } from 'viem';
import { logger } from '@/lib/logger';
import type { X402Resource } from './registry';

/** 公開中の項目 (`retired` でない項目) の上限。 */
export const REVIEWED_PATH_RULES_MAX = 20;
/** `retired: true` の項目の上限。取り下げた型は消さずに残すので、公開中の上限とは別に数える。 */
export const REVIEWED_PATH_RULES_RETIRED_MAX = 100;

export type PathRule = {
  /** 固定のパス。`/` で始まり `/` で終わる。 */
  prefix: string;
  /** 末尾の ID の決まった接頭辞 (空でもよい)。 */
  idPrefix: string;
  /** 接頭辞のあとの文字数 (16〜64)。 */
  idLength: number;
};

export type ReviewedPathRule = PathRule & {
  listingId: string;
  /** `https://` + 小文字のドメイン名。port・パスなし。 */
  origin: string;
  /** 審査したときの受取先 (checksum)。掲載の payTo がこれと違えば型を出さない。 */
  payTo: `0x${string}`;
  /** 審査した代表 URL (文字列そのまま)。掲載の url がこれと 1 文字でも違えば型を出さない。 */
  resource: string;
};

export type ReviewedPathRulesParse =
  // rules = 公開に使う項目。retired = `retired: true` の項目 (公開しない・台帳の切り詰めにだけ使う)。
  | { ok: true; rules: ReviewedPathRule[]; retired: ReviewedPathRule[] }
  | { ok: false; reason: string; index?: number };

/** 台帳の切り詰めに使う項目。attributable = 設定の全体が正しい (掲載 ID を売上の帰属に使ってよい)。 */
export type LedgerPathRule = ReviewedPathRule & { retired: boolean; attributable: boolean };

const ENTRY_KEYS = ['idLength', 'idPrefix', 'listingId', 'origin', 'payTo', 'prefix', 'resource'];
// 設定が全体として不正なとき、台帳のために項目ごとに読む件数の上限 (壊れた巨大な値で settle のたびに重くしない)。
// 正しい設定の最大 (公開中 20 + retired 100) の 2 倍。
const LEDGER_LENIENT_MAX = 2 * (REVIEWED_PATH_RULES_MAX + REVIEWED_PATH_RULES_RETIRED_MAX);
const RULE_KEYS = ['idLength', 'idPrefix', 'prefix'];
const MAX_PREFIX_SEGMENTS = 15;
const SEGMENT = /^[A-Za-z0-9._~-]{1,64}$/;
const ID_PREFIX = /^[A-Za-z0-9_-]{0,16}$/;
const ID_BODY = /^[A-Za-z0-9_-]+$/;
const MIN_ID_LENGTH = 16;
const MAX_ID_LENGTH = 64;
// 掲載 ID は crypto.randomUUID()。照会の route (/api/discovery/[id]) の上限 100 文字に合わせ、URL に置ける文字だけ。
const LISTING_ID = /^[A-Za-z0-9_-]{1,100}$/;
// 小文字のドメイン名 (ラベル 2 つ以上)。最後のラベルは英字で始める = IP リテラル (10 進・16 進の数値ラベル) を表せない。
const ORIGIN =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_HOST_LENGTH = 253;
// 台帳に残す ID の先頭の文字数 (Appfav のログの決まりと同じ 6 文字・接頭辞を含む)。
const LEDGER_ID_CHARS = 6;

function hasExactlyKeys(value: object, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

/**
 * `{ prefix, idPrefix, idLength }` の形の検査。SDK の parsePathRule と同じ答え (欠け・型違い・知らない項目は不可)。
 */
export function parsePathRuleShape(value: unknown): PathRule | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  if (!hasExactlyKeys(value, RULE_KEYS)) return null;
  const { prefix, idPrefix, idLength } = value as Record<string, unknown>;
  if (typeof prefix !== 'string' || !prefix.startsWith('/') || !prefix.endsWith('/')) return null;
  const segments = prefix.slice(1, -1).split('/');
  if (
    segments.length > MAX_PREFIX_SEGMENTS ||
    segments.some((segment) => !SEGMENT.test(segment) || segment === '.' || segment === '..')
  ) {
    return null;
  }
  if (typeof idPrefix !== 'string' || !ID_PREFIX.test(idPrefix)) return null;
  if (
    typeof idLength !== 'number' ||
    !Number.isInteger(idLength) ||
    idLength < MIN_ID_LENGTH ||
    idLength > MAX_ID_LENGTH
  ) {
    return null;
  }
  return { prefix, idPrefix, idLength };
}

/**
 * 型を置ける origin か。SDK の isPathRuleOrigin と同じ答え (共有の表の origins)。
 * `https://` + 小文字のドメイン名 (ラベル 2 つ以上・最後のラベルは英字で始まる)。IP アドレス・`localhost`・末尾のドット・
 * port・パス・userinfo・大文字や Unicode の書き方は不可。
 */
export function isPathRuleOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !ORIGIN.test(value)) return false;
  if (value.length - 'https://'.length > MAX_HOST_LENGTH) return false;
  try {
    // URL として読んでも同じ文字列に戻ること (書いたままが標準形)。
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

type EntryParse =
  | { ok: true; rule: ReviewedPathRule; retired: boolean }
  | { ok: false; reason: string };

// 設定の 1 項目の検査。必須は ENTRY_KEYS の 7 つ。任意は `retired` (真偽値) だけ。
function parseEntry(entry: unknown): EntryParse {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return { ok: false, reason: 'entry_not_an_object' };
  }
  const { retired, ...required } = entry as Record<string, unknown>;
  if (!hasExactlyKeys(required, ENTRY_KEYS)) return { ok: false, reason: 'entry_keys' };
  if (retired !== undefined && typeof retired !== 'boolean') return { ok: false, reason: 'retired' };
  const { listingId, origin, payTo, resource, prefix, idPrefix, idLength } = required;
  if (typeof listingId !== 'string' || !LISTING_ID.test(listingId)) return { ok: false, reason: 'listing_id' };
  if (!isPathRuleOrigin(origin)) return { ok: false, reason: 'origin' };
  if (typeof payTo !== 'string' || !isAddress(payTo)) return { ok: false, reason: 'pay_to' };
  const rule = parsePathRuleShape({ prefix, idPrefix, idLength });
  if (rule === null) return { ok: false, reason: 'path_rule' };
  // 代表 URL は、書いたままが標準形で、origin が同じで、自分の型に一致すること (matchesPathRule が 3 つとも見る)。
  if (typeof resource !== 'string' || !matchesPathRule(resource, { origin, ...rule })) {
    return { ok: false, reason: 'resource' };
  }
  return {
    ok: true,
    rule: { listingId, origin, payTo: getAddress(payTo), resource, ...rule },
    retired: retired === true,
  };
}

function parseJsonArray(raw: string): unknown[] | 'invalid_json' | 'not_an_array' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'invalid_json';
  }
  return Array.isArray(parsed) ? parsed : 'not_an_array';
}

/**
 * env の値 (JSON の配列) を読む。未設定・空は「型なし」(ok・0 件)。1 件でも形が違えば全体が無効 (ok: false)。
 * 一部だけを生かさない: 書き間違いのある設定のうち、どれが審査どおりかをコードは決められない。
 * `retired: true` の項目は公開に使わないので、掲載 ID・origin + prefix の重複の検査に入れない (審査し直した新しい
 * 項目と、取り下げた古い項目が並ぶことがある)。件数の上限は、公開中 (20) と retired (100) を別々に数える:
 * 取り下げた項目は台帳のために残し続けるので、公開できる型の数を減らさない。
 */
export function parseReviewedPathRules(raw: string | undefined): ReviewedPathRulesParse {
  if (raw === undefined || raw.trim() === '') return { ok: true, rules: [], retired: [] };
  const parsed = parseJsonArray(raw);
  if (!Array.isArray(parsed)) return { ok: false, reason: parsed };
  // 項目を 1 つずつ読む前の、全体の大きさの上限 (公開中と retired の上限の合計)。
  if (parsed.length > REVIEWED_PATH_RULES_MAX + REVIEWED_PATH_RULES_RETIRED_MAX) {
    return { ok: false, reason: 'too_many_rules' };
  }

  const rules: ReviewedPathRule[] = [];
  const retired: ReviewedPathRule[] = [];
  const listingIds = new Set<string>();
  const paths = new Set<string>();
  for (const [index, entry] of parsed.entries()) {
    const result = parseEntry(entry);
    if (!result.ok) return { ok: false, reason: result.reason, index };
    if (result.retired) {
      if (retired.length >= REVIEWED_PATH_RULES_RETIRED_MAX) {
        return { ok: false, reason: 'too_many_retired_rules', index };
      }
      retired.push(result.rule);
      continue;
    }
    const { rule } = result;
    if (rules.length >= REVIEWED_PATH_RULES_MAX) return { ok: false, reason: 'too_many_rules', index };
    if (listingIds.has(rule.listingId)) return { ok: false, reason: 'duplicate_listing_id', index };
    // ID に `/` は入らないので、origin + prefix が違えば 2 つの型は同じ URL に合わない。
    const path = `${rule.origin}${rule.prefix}`;
    if (paths.has(path)) return { ok: false, reason: 'duplicate_origin_prefix', index };
    listingIds.add(rule.listingId);
    paths.add(path);
    rules.push(rule);
  }
  return { ok: true, rules, retired };
}

// 設定が全体として不正なときの、台帳だけのための読み方: 項目ごとに検査し、正しい項目だけを拾う。
// JSON として読めない・配列でない値からは何も拾えない (そのあいだの行は切り詰められない)。
function lenientLedgerRules(raw: string): LedgerPathRule[] {
  const parsed = parseJsonArray(raw);
  if (!Array.isArray(parsed)) return [];
  const rules: LedgerPathRule[] = [];
  for (const entry of parsed.slice(0, LEDGER_LENIENT_MAX)) {
    const result = parseEntry(entry);
    if (result.ok) rules.push({ ...result.rule, retired: result.retired, attributable: false });
  }
  return rules;
}

type Loaded = {
  raw: string | undefined;
  /** 掲載 ID → 公開に使う型。 */
  rules: ReadonlyMap<string, ReviewedPathRule>;
  /** 台帳の切り詰めに使う型 (公開中のものが先)。 */
  ledger: readonly LedgerPathRule[];
};
const NO_RULES: ReadonlyMap<string, ReviewedPathRule> = new Map();
let cached: Loaded | null = null;

// env の文字列が変わらない間は読み直さない (カタログは掲載ごと・台帳は settle ごとに呼ぶ)。
// 警告は env の値ごとに instance で 1 回。
function load(): Loaded {
  const raw = process.env.X402_REVIEWED_PATH_RULES;
  if (cached !== null && cached.raw === raw) return cached;
  const parsed = parseReviewedPathRules(raw);
  let rules = NO_RULES;
  let ledger: LedgerPathRule[] = [];
  if (parsed.ok) {
    if (parsed.rules.length > 0) rules = new Map(parsed.rules.map((rule) => [rule.listingId, rule]));
    ledger = [
      ...parsed.rules.map((rule) => ({ ...rule, retired: false, attributable: true })),
      ...parsed.retired.map((rule) => ({ ...rule, retired: true, attributable: true })),
    ];
  } else {
    ledger = lenientLedgerRules(raw ?? '');
    // 設定の中身 (掲載 ID・受取先) は出さない。どの項目のどこが違うかだけ。
    logger.warn('x402.reviewed_path_rules.invalid', {
      reason: parsed.reason,
      ...(parsed.index === undefined ? {} : { index: parsed.index }),
      // 台帳の切り詰めに使える項目の数 (0 なら、ジョブの URL がそのまま台帳に残る)。
      ledgerRules: ledger.length,
    });
  }
  cached = { raw, rules, ledger };
  return cached;
}

/** 掲載 ID → 公開に使う審査済みの型。env が壊れていれば空 (警告つき)。`retired` の項目は入らない。 */
export function reviewedPathRules(): ReadonlyMap<string, ReviewedPathRule> {
  return load().rules;
}

/** 台帳の切り詰めに使う型 (公開中・retired・設定が不正なときは正しい項目だけ)。 */
export function ledgerPathRules(): readonly LedgerPathRule[] {
  return load().ledger;
}

type PathPattern = PathRule & { origin: string };

function idOf(pathname: string, rule: PathRule): string | null {
  if (!pathname.startsWith(rule.prefix)) return null;
  const id = pathname.slice(rule.prefix.length);
  if (!id.startsWith(rule.idPrefix) || id.length !== rule.idPrefix.length + rule.idLength) return null;
  return ID_BODY.test(id.slice(rule.idPrefix.length)) ? id : null;
}

/**
 * 買い手が払える URL かの照合。SDK の matchPathRule と同じ答え: 書いたままが標準形の https・userinfo / port /
 * query / fragment なし・origin が同じ・パスが prefix + idPrefix + ちょうど idLength 文字の [A-Za-z0-9_-]。
 * 型を置けない origin (isPathRuleOrigin) の型には、どの URL も合わない。
 */
export function matchesPathRule(rawUrl: string, rule: PathPattern): boolean {
  if (typeof rawUrl !== 'string' || !isPathRuleOrigin(rule.origin)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.href !== rawUrl) return false;
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    // 末尾の `?` や `#` だけでも search・hash は空になる。
    rawUrl.includes('?') ||
    rawUrl.includes('#')
  ) {
    return false;
  }
  if (parsed.origin !== rule.origin) return false;
  return idOf(parsed.pathname, rule) !== null;
}

/**
 * 公開カタログに出す型。次をすべて満たす掲載だけ (満たさなければ null = 型なしの普通の掲載として出る):
 *   1. 設定に、その掲載 ID の項目がある
 *   2. 掲載が公開中 (active で hidden でない)。ID 照会は公開待ちの hidden も返すので、ここで確かめる
 *   3. 掲載の url の origin が、設定の origin と同じ
 *   4. 掲載の url が、設定の resource (審査した代表 URL) と文字列として同じ
 *   5. 掲載の payTo が、設定の payTo と同じ
 * 4 を「型に一致する」にしない: 売り手が代表 URL を同じ型の中の別のジョブの URL に替えても型が残ってしまう。
 * 設定の resource は読み込み時に origin と型を確かめてあるので、4 が成り立てば 3 も成り立つ。
 * 売り手が url や payTo を変えると 4・5 が崩れ、審査し直すまで型が止まる (安全側)。
 */
export function publicPathRuleFor(resource: X402Resource): PathRule | null {
  const rules = reviewedPathRules();
  if (rules.size === 0) return null;
  const rule = rules.get(resource.id);
  if (rule === undefined) return null;
  if (resource.active !== true || resource.hidden === true) return null;
  // 3 と 4: 審査した代表 URL との文字列の一致。
  if (resource.url !== rule.resource) return null;
  if (typeof resource.payTo !== 'string' || resource.payTo.toLowerCase() !== rule.payTo.toLowerCase()) {
    return null;
  }
  return { prefix: rule.prefix, idPrefix: rule.idPrefix, idLength: rule.idLength };
}

export type LedgerReviewedResource = {
  /** 台帳に残す URL: origin + prefix + ID の先頭 6 文字 (query・fragment なし)。 */
  resource: string;
  /** 切り詰める前の pathname (購入履歴の pathTag の計算に使う。保存しない)。 */
  pathname: string;
  /**
   * この resource を「買い手が型で払える URL」としてちょうど含む型 (書いたままの照合・設定の全体が正しいときだけ)。
   * 公開中のものが先。売上の帰属の候補で、受取先の一致は呼び出し側が見る。
   */
  candidates: readonly LedgerPathRule[];
};

/**
 * 運営の台帳に書く前の resource の扱い。型の中の URL なら、末尾の ID を先頭 6 文字に切り詰めた URL を返す
 * (それ以外は null)。切り詰めは、買い手のための照合 (matchesPathRule) より広く取る: query・fragment・ホストの
 * 大文字のように書き方が違っても、パスが型の形なら同じジョブの URL なので、ID の全体を残さない (query と fragment も
 * 落とす)。retired の型と、不正な設定の中の正しい項目も切り詰めに使う。支払いを許す判断には使わない。
 */
export function ledgerResourceForReviewedRule(resource: string): LedgerReviewedResource | null {
  const rules = ledgerPathRules();
  if (rules.length === 0 || typeof resource !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(resource);
  } catch {
    return null;
  }
  let truncated: string | null = null;
  const candidates: LedgerPathRule[] = [];
  for (const rule of rules) {
    if (parsed.origin !== rule.origin) continue;
    const id = idOf(parsed.pathname, rule);
    if (id === null) continue;
    // 同じ pathname に合う型は prefix が同じなので、どの型で切り詰めても同じ文字列になる。
    truncated ??= `${rule.origin}${rule.prefix}${id.slice(0, LEDGER_ID_CHARS)}`;
    if (rule.attributable && matchesPathRule(resource, rule)) candidates.push(rule);
  }
  if (truncated === null) return null;
  return { resource: truncated, pathname: parsed.pathname, candidates };
}
