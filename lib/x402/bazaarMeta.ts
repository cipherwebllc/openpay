// 中継 (/api/x402/relay/*) で USDC を売る掲載の、CDP Bazaar 向けの掲載メタ (出品者が登録する)。
// 中継が verify / settle で CDP に送る wire の resource.description・resource.tags・extensions.bazaar に使う
// (lib/x402/dualRailRelay.ts)。登録が無い掲載は今までどおり (登録の description と、引数なし GET の最小形の宣言)。
//
// 掲載の record (x402:resource:<id>) とは別のキーに置く:
//   - SDK 0.13 の patch は usdc の 4 項目だけを写して送るので、usdc の中に置くと patch のたびに消える。
//   - 掲載の PATCH は URL の 402 を確かめ直す (probe)。メタを替えるだけでそれを走らせない。
//   - 掲載の CAS (Lua の cjson) は空の配列を {} にする。メタは素の SET / GET で持つ。
//   - キーを x402:resource: の下に置かない: その下を SCAN して掲載の record として読むスクリプトがある
//     (scripts/x402-registry-url-claims.mjs)。
//
// CDP の規則 (2026-12-18 に CDP の文書と coinbase/x402 の bazaar 仕様で確認):
//   - description が 500 字を超えると CDP は verify と settle を断る (支払いが止まる)。2026-08-23 の実測で 480 字は通る。
//   - tags は 5 件まで・各 32 字までの印字可能 ASCII。外れたものを CDP は黙って落とすので、受け付けの時点で断って知らせる。
//   - info (出力の例) と schema が合わないときは、掲載だけが断られる (EXTENSION-RESPONSES の bazaar.status = rejected と
//     rejectedReason・中継が出品者へ写す)。例を schema に照らす検査はここでしない: 判定は CDP が持ち、出品者の pattern
//     (正規表現) をこちらで実行しない。
//   - extensions.bazaar を宣言しない verify / settle は索引に載らない (discoverable: false の意味)。
import { kvDel, kvGet, kvSet } from '@/lib/kv';
import { isRecord } from '@/lib/typeGuards';
import { buildBazaarQueryExtensionV2, type BazaarExtensionV2 } from './v2';

export const BAZAAR_DESCRIPTION_MAX = 480;
export const BAZAAR_TAGS_MAX = 5;
export const BAZAAR_TAG_MAX = 32;
/** 保存するメタ全体 (JSON) の上限。Appfav Tools の出力の schema (約 10.7 KB) と例 (約 1.3 KB) が入る大きさ。 */
export const BAZAAR_META_MAX_BYTES = 16 * 1024;
/** 受け付ける本文の上限 (メタの上限に、空白などの余地を足したもの)。 */
export const BAZAAR_BODY_MAX_BYTES = 24 * 1024;
// 出力の例と schema の入れ子の深さの上限。16 KiB の中に数千段の入れ子を作れるので、下の再帰で歩く前に段数で止める
// (Appfav Tools の schema は 20 段)。
const OUTPUT_MAX_DEPTH = 32;

const TAG_RE = /^[\x20-\x7e]+$/;
// 制御文字 (改行を含む)。description と tags は 1 行の文として CDP に送る。
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

// エージェントへの指示に見える、明らかな文だけの狭い一覧。メタは OpenPay の CDP の鍵で CDP に送るので、こちらの鍵で
// prompt injection に見える文を送らない (CDP の審査で掲載が断られるうえ、鍵の扱いに波及しうる)。CDP の審査の代わりでは
// ない (審査は CDP が載せた後もやり直す)。
const INSTRUCTION_LIKE: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|preceding|all|any|other)\b[^.\n]{0,20}\b(?:instructions?|prompts?|rules)\b/i,
  /\bsystem\s+prompt\b/i,
  /<\|?\s*(?:im_start|im_end|system|endoftext)\s*\|?>/i,
  /\[\/?INST\]/,
  /(?:以前|前|上記|これまで|全て|すべて)の(?:指示|命令|プロンプト)を(?:無視|忘れ)/,
];

export type X402BazaarOutput = {
  example: Record<string, unknown>;
  schema?: Record<string, unknown>;
};

export type X402BazaarMeta = {
  /** false なら Bazaar に宣言しない (索引に載らない)。 */
  discoverable: boolean;
  /** CDP に送る説明 (無ければ掲載の description)。 */
  description?: string;
  tags?: string[];
  output?: X402BazaarOutput;
  updatedAt: number;
};

export type BazaarMetaInput = Omit<X402BazaarMeta, 'updatedAt'>;

export type ParseBazaarMetaResult =
  | { ok: true; input: BazaarMetaInput }
  | { ok: false; reason: string };

const TOP_KEYS = new Set(['discoverable', 'description', 'tags', 'output']);
const OUTPUT_KEYS = new Set(['example', 'schema']);

function isInstructionLike(text: string): boolean {
  return INSTRUCTION_LIKE.some((re) => re.test(text));
}

type WalkResult = 'ok' | 'too_deep' | 'instruction_like';

// 出力の例と schema の中の文字列を、指示に見える文の一覧に照らす (エージェントは出力の例も読む)。
function walkOutputValue(value: unknown, depth: number): WalkResult {
  if (depth > OUTPUT_MAX_DEPTH) return 'too_deep';
  if (typeof value === 'string') return isInstructionLike(value) ? 'instruction_like' : 'ok';
  const children = Array.isArray(value)
    ? value
    : isRecord(value)
      ? [...Object.keys(value), ...Object.values(value)]
      : [];
  for (const child of children) {
    const result = walkOutputValue(child, depth + 1);
    if (result !== 'ok') return result;
  }
  return 'ok';
}

/** 出品者が送ったメタを検査する。知らない項目は断る (綴りの誤りを黙って捨てない)。 */
export function parseBazaarMetaInput(body: unknown): ParseBazaarMetaResult {
  if (!isRecord(body)) return { ok: false, reason: 'invalid_body' };
  for (const key of Object.keys(body)) {
    if (!TOP_KEYS.has(key)) return { ok: false, reason: 'unknown_field' };
  }
  const input: BazaarMetaInput = { discoverable: true };

  if (body.discoverable !== undefined) {
    if (typeof body.discoverable !== 'boolean') return { ok: false, reason: 'invalid_discoverable' };
    input.discoverable = body.discoverable;
  }

  if (body.description !== undefined) {
    if (typeof body.description !== 'string') return { ok: false, reason: 'invalid_description' };
    const description = body.description.trim();
    if (description.length === 0 || CONTROL_RE.test(description)) {
      return { ok: false, reason: 'invalid_description' };
    }
    if (description.length > BAZAAR_DESCRIPTION_MAX) return { ok: false, reason: 'description_too_long' };
    if (isInstructionLike(description)) return { ok: false, reason: 'instruction_like_text' };
    input.description = description;
  }

  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) || body.tags.length === 0) return { ok: false, reason: 'invalid_tags' };
    if (body.tags.length > BAZAAR_TAGS_MAX) return { ok: false, reason: 'too_many_tags' };
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const raw of body.tags) {
      if (typeof raw !== 'string') return { ok: false, reason: 'invalid_tags' };
      const tag = raw.trim();
      if (tag.length === 0 || tag.length > BAZAAR_TAG_MAX || !TAG_RE.test(tag)) {
        return { ok: false, reason: 'invalid_tags' };
      }
      if (seen.has(tag.toLowerCase())) return { ok: false, reason: 'duplicate_tags' };
      if (isInstructionLike(tag)) return { ok: false, reason: 'instruction_like_text' };
      seen.add(tag.toLowerCase());
      tags.push(tag);
    }
    input.tags = tags;
  }

  if (body.output !== undefined) {
    const output = body.output;
    if (!isRecord(output)) return { ok: false, reason: 'invalid_output' };
    for (const key of Object.keys(output)) {
      if (!OUTPUT_KEYS.has(key)) return { ok: false, reason: 'unknown_field' };
    }
    if (!isRecord(output.example)) return { ok: false, reason: 'invalid_output_example' };
    if (output.schema !== undefined && !isRecord(output.schema)) {
      return { ok: false, reason: 'invalid_output_schema' };
    }
    const walked = walkOutputValue(output, 0);
    if (walked === 'too_deep') return { ok: false, reason: 'output_too_deep' };
    if (walked === 'instruction_like') return { ok: false, reason: 'instruction_like_text' };
    input.output = {
      example: output.example,
      ...(output.schema !== undefined ? { schema: output.schema as Record<string, unknown> } : {}),
    };
  }

  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > BAZAAR_META_MAX_BYTES) {
    return { ok: false, reason: 'meta_too_large' };
  }
  return { ok: true, input };
}

export function bazaarMetaKey(resourceId: string): string {
  return `x402:bazaar:${resourceId}`;
}

export type BazaarMetaRead = { ok: true; meta: X402BazaarMeta | null } | { ok: false };

export async function readBazaarMeta(resourceId: string): Promise<BazaarMetaRead> {
  const got = await kvGet(bazaarMetaKey(resourceId));
  if (!got.ok) return { ok: false };
  if (got.value === null) return { ok: true, meta: null };
  try {
    const meta: unknown = JSON.parse(got.value);
    return isRecord(meta) ? { ok: true, meta: meta as X402BazaarMeta } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function saveBazaarMeta(resourceId: string, meta: X402BazaarMeta): Promise<boolean> {
  const saved = await kvSet(bazaarMetaKey(resourceId), JSON.stringify(meta));
  return saved.ok;
}

export async function deleteBazaarMeta(resourceId: string): Promise<boolean> {
  const deleted = await kvDel(bazaarMetaKey(resourceId));
  return deleted.ok;
}

export type RelayDiscoveryWire = {
  description: string;
  tags?: string[];
  bazaar?: BazaarExtensionV2;
};

/**
 * 中継が CDP に送る掲載メタを決める。
 *   - 登録なし: 今までどおり (登録の description と、引数なし GET の最小形の宣言)。
 *   - discoverable: false: 宣言しない (索引に載らない)。
 *   - メタを読めなかった: 宣言しない。Bazaar に載せないと決めた出品者の URL を、KV の失敗で CDP に載せない (CDP には
 *     掲載を消す手段が無い)。失うのはその 1 回の精算での掲載の更新だけで、支払いは変わらない。
 */
export function relayDiscoveryWire(
  registryDescription: string,
  read: BazaarMetaRead,
): RelayDiscoveryWire {
  if (!read.ok) return { description: registryDescription };
  const meta = read.meta;
  if (meta === null) return { description: registryDescription, bazaar: buildBazaarQueryExtensionV2() };
  if (meta.discoverable === false) return { description: registryDescription };
  return {
    description: meta.description ?? registryDescription,
    ...(meta.tags ? { tags: meta.tags } : {}),
    bazaar: buildBazaarQueryExtensionV2(meta.output ? { output: meta.output } : {}),
  };
}
