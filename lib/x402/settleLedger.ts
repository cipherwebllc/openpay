import 'server-only';

// x402 settle 台帳 (運営向け・1 settle = 1 行)。計測レイヤーの月次カウンタ (lib/metrics) は
// 「何件」しか分からず、外部購入の分析 (2026-09-15) では on-chain の着金先が全 first-party 商品で
// 同一のため「誰が・どの商品を・いくらで」を確定できなかった。その穴を埋める最小の記録:
//   x402:settle:ledger:<YYYY-MM> → LPUSH JSON (月ごとに最大 SETTLE_LEDGER_MAX 行・TTL 400 日)
// 読み出しは運営スクリプト (scripts/settle-ledger-report.mjs) が KV を直接読む。管理 API は作らない。
//
// 掟 12/13: money-path には触れず、応答返却後 (after()) に no-throw で追記するだけ。記録の失敗は
// 決済応答へ波及させない。settle の真実はオンチェーンと facilitator の応答であり、この台帳は
// あくまで運営ヒント (欠損しうる)。

import { createHash } from 'node:crypto';
import { after } from 'next/server';
import { kvGet, kvLpush } from '@/lib/kv';
import { logger } from '@/lib/logger';
import { resourceUrlClaimKey } from './resourceUrlClaim.mjs';
import { ledgerResourceForReviewedRule } from './reviewedPathRules';

export const SETTLE_LEDGER_MAX = 5000;
// resource は 402 の echo (2026-09-23 から実リクエストの query を含む) = 買い手が長さを制御できる。
// 1 行の肥大が月バケット (5000 行) と payer 索引の容量を圧迫する波及を断つため、記録時に切り詰める。
export const SETTLE_LEDGER_RESOURCE_MAX_CHARS = 512;
const SETTLE_LEDGER_TTL_SEC = 400 * 24 * 60 * 60;

export type SettleLedgerSource =
  /** first-party USDC 商品 (標準 x402・CDP facilitator・lib/x402/vanillaGate) */
  | 'usdc-vanilla'
  /** 第三者出品の USDC 面 (dual-rail リレー・lib/x402/dualRailRelay) */
  | 'usdc-dual-rail'
  /** JPYC facilitator settle (app/api/facilitator/settle・first-party と第三者の両方) */
  | 'jpyc-facilitator';

export type SettleLedgerEntry = {
  /** ISO 8601 (UTC)。 */
  at: string;
  source: SettleLedgerSource;
  network: string;
  /**
   * 商品の URL (first-party は絶対 URL・第三者は登録 URL)。審査済みの掲載の型 (lib/x402/reviewedPathRules.ts) の
   * 中の URL は、末尾の ID を先頭 6 文字に切り詰めて残す (query・fragment も落とす)。ジョブの ID の全体を、支払人と
   * 同じ行に残さないため。
   */
  resource: string;
  /**
   * resource を切り詰めた行に、記録の関数が付ける (呼び出し側は渡さない)。切り詰める前の pathname の
   * sha256 の先頭 8 文字 = 購入履歴 (lib/agent/purchases.ts) と MCP の wallet_history が出す pathTag と同じ値。
   * 切り詰めたあとの URL から計算すると、同じ購入なのに履歴と一致しなくなる。
   */
  pathTag?: string;
  /**
   * 型で買われたと帰属できた行に、記録の関数が付ける掲載 ID (呼び出し側は渡さない)。ジョブごとに URL が違うので、
   * レポートはこれで商品を集計する。付くのは、resource が型にちょうど合い (買い手の照合と同じ)、payTo がその掲載の
   * 審査済みの受取先と同じで、その URL がほかの掲載の URL そのものではないとき。確かめられなければ付けない。
   */
  listingId?: string;
  /** 買い手 (facilitator 応答の payer)。取れなければ null。 */
  payer: string | null;
  payTo: string;
  /** 表示単位の金額 (USDC は 6 桁・JPYC は 18 桁から変換済み)。 */
  amount: string;
  asset: 'USDC' | 'JPYC';
  /** JPYC facilitator の利用料 (表示単位)。USDC 面には無い。 */
  fee?: string;
  tx: string | null;
};

/** UTC 月バケット (lib/metrics と同じ切り方)。 */
export function settleLedgerMonth(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 7);
}

export function settleLedgerKey(month: string): string {
  return `x402:settle:ledger:${month}`;
}

/** atomic 整数文字列 → 表示単位 (末尾ゼロ落とし)。float を経由しない。 */
export function atomicToHuman(atomic: string, decimals: number): string {
  if (!/^[0-9]+$/.test(atomic)) return atomic;
  const padded = atomic.padStart(decimals + 1, '0');
  const int = padded.slice(0, padded.length - decimals);
  const frac = padded.slice(padded.length - decimals).replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

// 型で買われた行を、どの掲載の売上に数えるか。null = 帰属できない (掲載 ID を付けない)。
//   - resource は要求が申告した表示用の値で検証されていない。受取先が審査済みの受取先と違う行は数えない。
//   - 買い手の SDK は、URL がどれかの掲載の URL そのものなら、型ではなくその掲載の条件で払う (完全一致が先)。
//     その URL を別の掲載が持っているなら、この型の掲載の売上ではない。URL の持ち主は、登録の URL の印
//     (x402:resource:urlclaim:*) を 1 回読んで確かめる。読めなければ数えない (誤って数えるより、数えない)。
//   - 受取先まで同じ型が、違う掲載 ID で 2 つ以上あれば (公開中と retired の重なりを含む)、どちらの売上かを
//     決められない。数えない。
//   - 候補になるのは、書いたままが URL の標準形の resource だけ (ledgerResourceForReviewedRule)。`/./`・`/x/../`・
//     大文字のホスト・既定の port など、正規化で形が変わる書き方の行は、切り詰めるが数えない (印の鍵は書いたままの
//     URL から作るので、そういう書き方では、買い手の SDK が選んだ掲載と印の持ち主が食い違いうる)。
// 受け入れた残り (どちらも、影響は運営のレポートの帰属だけ。支払い・受取先・買い手の履歴には及ばない):
//   1. 印を読むのは購入のあと (settle のあとの after())。買い手が別の掲載の完全一致で払ってからこの行を書くまでの
//      間に、その掲載が URL を変えるか消えると、印はもう無く、この行は型の掲載に数える。この窓を閉じるには、購入の
//      時点の掲載を settle の経路で記録する必要がある (money-path に付帯処理を足すことになる) ので閉じない。
//   2. 標準形でない書き方 (`/./` など) のまま残っている古い掲載 (今は登録も URL の変更も受け付けない書き方。
//      resourceUrlForm.ts)。買い手の SDK は URL を正規化して掲載を引くので、標準形のジョブの URL をその古い掲載の
//      完全一致で払える。印は古い書き方の鍵にしか無く、標準形から、ありうる書き方を全部たどることはできない。
//      その行は型の掲載に数える。数えるのは受取先が審査済みの受取先と同じ行だけなので、取り違えるのは、同じ
//      受取先の 2 つの掲載の間に限られる。
async function attributedListingId(
  input: SettleLedgerEntry,
  reviewed: NonNullable<ReturnType<typeof ledgerResourceForReviewedRule>>,
): Promise<string | null> {
  if (typeof input.payTo !== 'string') return null;
  const payTo = input.payTo.toLowerCase();
  const listingIds = new Set(
    reviewed.candidates
      .filter((candidate) => candidate.payTo.toLowerCase() === payTo)
      .map((candidate) => candidate.listingId),
  );
  if (listingIds.size !== 1) return null;
  const [listingId] = listingIds;
  const claim = await kvGet(resourceUrlClaimKey(input.resource));
  if (!claim.ok) return null;
  return claim.value === null || claim.value === listingId ? listingId : null;
}

// 型の中の URL (ジョブごとの支払い URL) は、ID を切り詰めてから書く。切り詰めは受取先も帰属も見ない (ID を残さない
// ことは、誰の支払いでも同じ)。切り詰める前の pathname から、購入履歴用の pathTag を作って一緒に残す。
// 設定が空・型に合わない resource は、入力のまま (既存の行と同じ形・KV も読まない)。
async function withReviewedRule(input: SettleLedgerEntry): Promise<SettleLedgerEntry> {
  let truncated: SettleLedgerEntry;
  let reviewed: ReturnType<typeof ledgerResourceForReviewedRule>;
  try {
    reviewed = ledgerResourceForReviewedRule(input.resource);
    if (reviewed === null) return input;
    truncated = {
      ...input,
      resource: reviewed.resource,
      pathTag: createHash('sha256').update(reviewed.pathname).digest('hex').slice(0, 8),
      // 呼び出し側が渡した値は使わない (帰属できたときだけ、下で設定の掲載 ID を入れる)。
      listingId: undefined,
    };
  } catch {
    // この整形の失敗 (設定の読み込み・形の違う入力) を、台帳の 1 行の欠落や、応答のあとの未処理の reject に
    // 広げない。入力のまま書く (この関数は after() の中・記録の try の外で呼ばれる)。
    return input;
  }
  try {
    const listingId = await attributedListingId(input, reviewed);
    return listingId === null ? truncated : { ...truncated, listingId };
  } catch {
    // 帰属の確認 (KV の読み取り) の失敗で、切り詰めた行まで落とさない。掲載 ID なしで書く。
    return truncated;
  }
}

/** 1 行を追記する。失敗しても throw しない (付帯処理の隔離)。 */
export async function recordSettleLedger(rawInput: SettleLedgerEntry): Promise<void> {
  // 月バケットは、帰属の確認 (KV の読み取りの待ち) の前に決める。待ちが月末をまたいでも、12/31 の行を
  // 翌月のバケットに入れない (main と同じ「記録を始めた時刻の月」)。
  const month = settleLedgerMonth();
  const input = await withReviewedRule(rawInput);
  const entry: SettleLedgerEntry = input.resource.length > SETTLE_LEDGER_RESOURCE_MAX_CHARS
    ? { ...input, resource: input.resource.slice(0, SETTLE_LEDGER_RESOURCE_MAX_CHARS) }
    : input;
  try {
    const result = await kvLpush(settleLedgerKey(month), JSON.stringify(entry), {
      trimStart: 0,
      trimStop: SETTLE_LEDGER_MAX - 1,
      ttlSec: SETTLE_LEDGER_TTL_SEC,
    });
    if (!result.ok) {
      logger.warn('x402.settle_ledger.record_failed', { source: entry.source });
    }
  } catch {
    logger.warn('x402.settle_ledger.record_failed', { source: entry.source });
  }

  // payer 索引の障害を月バケット・決済応答へ波及させない (独立した付帯処理)。
  try {
    if (entry.payer?.length === 42 && /^0x[0-9a-fA-F]{40}$/.test(entry.payer)) {
      const result = await kvLpush(`x402:settle:payer:${entry.payer.toLowerCase()}`, JSON.stringify(entry), {
        trimStart: 0,
        trimStop: 200,
        ttlSec: SETTLE_LEDGER_TTL_SEC,
      });
      if (!result.ok) {
        logger.warn('x402.settle_ledger.payer_index_failed', { source: entry.source });
      }
    }
  } catch {
    logger.warn('x402.settle_ledger.payer_index_failed', { source: entry.source });
  }
}

/**
 * 応答返却後に追記を予約する (掟 12: post-response は after())。
 * リクエストスコープ外 (テスト等) では after() が throw するため直接実行に落とす。
 */
export function recordSettleLedgerAfterResponse(entry: SettleLedgerEntry): void {
  try {
    after(() => recordSettleLedger(entry));
  } catch {
    void recordSettleLedger(entry);
  }
}
