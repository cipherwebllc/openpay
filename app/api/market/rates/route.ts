// USDC → JPY レート (Coinbase の公開 API・lib/usdcJpyRate.ts) を取得して JSON で返す軽量プロキシ。
//
// 目的:
//   - /create・履歴の円換算用の単一データソース
//   - 取得元への直接 client fetch は IP ごとの rate limit に当たりやすいため、
//     Next route で集約 + revalidate: 300 で server 側 1 req/5min
//     に圧縮 (per-IP ではなく per-region/edge cache)
//   - JPYC は 1:1 peg なので fetch せず client 側で fixed 表示
//
// JSON shape: { usdcJpy: number, updatedAt: ISOString } または { error: string }
// 5xx は upstream 不調、502 = 上流が 200 でも shape 不正のときに返す。
// fetch 自体が throw した場合 (network / DNS 等) は Next が 500 を返すので
// client (useMarketRates) は isError で graceful fallback する。
//
// 観測: 502 path はすべて logger.warn で event "market.rates.upstream_error" を
// 発行。Sentry alert rule で event filter すれば取得元 (Coinbase) の outage を検知できる。
// (2026-09-29 まで CoinGecko。鍵なしの simple/price が 403 になり切り替えた・lib/usdcJpyRate.ts)

import { logger } from '@/lib/logger';
import { FX_RATE_MIN, FX_RATE_MAX } from '@/lib/fx';
import { USDC_JPY_SOURCE_URL, parseUsdcJpy, roundUsdcJpyForDisplay } from '@/lib/usdcJpyRate';

// Next 15: revalidate を export すると route が build 時に prerender される。
// 取得元が build 時に到達不能だと fetch reject で `Export encountered an
// error on /api/market/rates/route` で build 全体が abort する。
// dynamic='force-dynamic' で prerender を抑止し、毎 request で route handler を
// 実行する。data cache (下記 fetch の next.revalidate: 300) は引き続き 5 分
// 間 server-side で revalidate されるので、取得元への upstream は 5 分/region
// に 1 回程度に圧縮される (build dependency は無くなる)。
export const dynamic = 'force-dynamic';
export const revalidate = 300;

const UPSTREAM_TIMEOUT_MS = 10_000;

export async function GET(): Promise<Response> {
  // 5 分の再検証は fetch の next.revalidate で指定する。Coinbase は cache-control: no-store を返すので、
  // 本番で上流への呼び出しが 5 分に 1 回へ集約されているかは deploy 後に確かめる (未確認・2026-09-29)。
  // 取得元が応答しないとき、関数の実行時間の上限まで接続を持ち続けない (10 秒は同じ取得元を読む
  // lib/x402/storeUsdcRateProvider.ts と同じ)。時間切れは fetch の throw = 上のとおり 500 で、client は fallback する。
  // 時間切れが効くのは、cache に無くてこのリクエストが取得元を待つときだけ。期限の切れた cache を返しながら Next が
  // 裏で行う再検証には効かない (Next はその fetch から signal を外す)。
  const res = await fetch(USDC_JPY_SOURCE_URL, {
    next: { revalidate: 300 },
    headers: { 'User-Agent': 'OpenPay/1.0 (https://open-pay.jp)' },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (!res.ok) {
    logger.warn('market.rates.upstream_error', {
      reason: 'non-ok',
      status: res.status,
    });
    return Response.json(
      { error: 'upstream', status: res.status },
      { status: 502 },
    );
  }

  const parsed = parseUsdcJpy(await res.json());
  if (parsed === null) {
    logger.warn('market.rates.upstream_error', { reason: 'invalid-shape' });
    return Response.json({ error: 'invalid-shape' }, { status: 502 });
  }
  // 決済 (動的 QR の FX 換算) で使う前提の sanity band。取得元が単位ミス
  // (USD を返す等) や桁化けを起こした絶対額を generator が焼き込まないための guard。
  // 表示専用 strip も band 外を出すより unavailable に倒す方が安全。判定は丸める前の全桁で行う。
  if (parsed.value < FX_RATE_MIN || parsed.value > FX_RATE_MAX) {
    logger.warn('market.rates.upstream_error', {
      reason: 'out-of-band',
      usdcJpy: parsed.value,
    });
    return Response.json({ error: 'out-of-band' }, { status: 502 });
  }

  return Response.json({
    // client (表示・動的 QR の fxRate・支払い控え・会計 CSV) へは小数第 2 位に丸めて渡す (lib/usdcJpyRate.ts)。
    usdcJpy: roundUsdcJpyForDisplay(parsed.decimal),
    updatedAt: new Date().toISOString(),
  });
}
