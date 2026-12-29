// Arc の Circle Gateway 残高 (domain 26) を読んで検査する部品。env も設定も読まない: 接続先は呼び出し側が渡す。
// ブラウザの引き出し (arcPayout.ts・crossChain の設定) と、サーバーの x402 (lib/x402/arcFunds.ts・x402Config) は
// 接続先の決め方が別なので、既定値をここに置かない (mainnet と testnet の取り違えを作らない)。

import { parseUnits, type Address } from 'viem';
import { CIRCLE_DOMAIN_ARC, type FetchLike } from './types';

// /v1/balances・/v1/estimate は human USDC (小数 6 桁まで) の文字列。Number や丸めを経由しない。
export function parseGatewayUsdc(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,6})?$/.test(value)) {
    throw new Error(`Invalid Gateway ${field}: expected an unsigned decimal with at most 6 decimal places`);
  }
  return parseUnits(value, 6);
}

export type ArcGatewayBalance =
  // pendingBatch (精算待ち) は Circle の文書に無い項目なので、受け取ったまま渡す。ここで検査すると、使わない決済の経路が
  // その項目の形の変更で止まる。使う側 (引き出しの画面) が検査する。
  | { status: 'ok'; available: bigint; pendingBatch: unknown }
  // error は画面に出す文 (相手の応答の一部が混ざりうる)。reason はログに書いてよい語。
  | { status: 'error'; error: string; reason: `http_${number}` | 'timeout' | 'failed' };

/**
 * アドレスの Arc の Gateway 残高。取れないときは status:'error' (0 とみなさない)。
 * 別の domain・別のアドレスの行が混ざった応答は信用しない。入金したことのないアドレスにも残高 0 の行が返る。
 */
export async function readArcGatewayBalance(
  depositor: Address,
  opts: { baseUrl: string; fetch?: FetchLike; signal?: AbortSignal },
): Promise<ArcGatewayBalance> {
  const fetchImpl = opts.fetch ?? fetch;
  // Circle の障害・形式違い・時間切れを例外にせず「取得できない」に閉じる (偽の 0 を作らない)。
  try {
    const res = await fetchImpl(`${opts.baseUrl}/v1/balances`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'USDC', sources: [{ domain: CIRCLE_DOMAIN_ARC, depositor }] }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      return { status: 'error', error: `Circle Gateway /v1/balances HTTP ${res.status}`, reason: `http_${res.status}` };
    }
    const json = (await res.json()) as { balances?: unknown };
    const rows = Array.isArray(json.balances) ? json.balances : [];
    if (rows.length !== 1) throw new Error('Unexpected Gateway balance rows');
    const row = rows[0] as { domain?: unknown; depositor?: unknown; balance?: unknown; pendingBatch?: unknown };
    if (row.domain !== CIRCLE_DOMAIN_ARC || typeof row.depositor !== 'string' ||
        row.depositor.toLowerCase() !== depositor.toLowerCase()) {
      throw new Error('Gateway balance row does not match the requested Arc depositor');
    }
    return { status: 'ok', available: parseGatewayUsdc(row.balance, 'balance'), pendingBatch: row.pendingBatch };
  } catch (err) {
    return {
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
      reason: err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'failed',
    };
  }
}
