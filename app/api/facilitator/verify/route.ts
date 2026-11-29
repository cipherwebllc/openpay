// x402 facilitator: POST /api/facilitator/verify
// body { x402Version, paymentPayload, paymentRequirements } を **broadcast せず** 検証し
// { isValid, invalidReason?, payer? } を返す (x402 v2 の VerifyResponse 形)。
// 検証本体は共有 verifyForwarderSettle (recover relay /settle と同一実装) を使う。
// 署名が正しくても、同じ authorization に別の resource の予約が前からあると読めたときは
// { isValid:false, invalidReason:'reservation_invalid' } (settle が同じ理由で必ず断る組だけ)。
// flag OFF は 404・facilitator 未準備 (forwarder/feeReceiver/JPYC 欠落) は 503。

import { NextResponse } from 'next/server';
import { env } from '@/lib/env';
import { x402FacilitatorReady } from '@/lib/x402/facilitatorConfig';
import {
  parseFacilitatorRequest,
  x402VerifyDeps,
} from '@/lib/x402/facilitatorSettle';
import { verifyForwarderSettle } from '@/lib/relay/forwarderRecover';
import { clientIp } from '@/lib/net/ipHash';
import { checkReadRateLimit } from '@/lib/relay/relayGuards';
import { MAX_BODY_BYTES, anonymizeIp } from '@/lib/relay/relayRoute';
import { readTextBodyCapped } from '@/lib/httpBodyCap';
import {
  readFacilitatorReservation,
  reserveFacilitatorPayment,
} from '@/lib/x402/facilitatorReservation';

export const runtime = 'nodejs';
export const maxDuration = 15;

export async function POST(req: Request): Promise<NextResponse> {
  if (!env.enableX402Facilitator) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  // checkReadRateLimit は no-throw / KV 障害時 fail-open (R6a #613)。
  const ipPrefix = anonymizeIp(clientIp(req) ?? '');
  if (!(await checkReadRateLimit(`x402verify:${ipPrefix}`, 60, 60))) {
    return NextResponse.json(
      { isValid: false, invalidReason: 'rate_limited' },
      { status: 429 },
    );
  }

  // 認証なしの入口なので、上限を大きく超える body は最後まで読まずに 413 (応答は req.text() で読んでいたときと同じ)。
  const bodyRead = await readTextBodyCapped(req, MAX_BODY_BYTES);
  if (!bodyRead.ok && bodyRead.reason === 'unreadable') {
    return NextResponse.json(
      { isValid: false, invalidReason: 'invalid_json' },
      { status: 400 },
    );
  }
  if (!bodyRead.ok) {
    return NextResponse.json(
      { isValid: false, invalidReason: 'payload_too_large' },
      { status: 413 },
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bodyRead.text);
  } catch {
    return NextResponse.json(
      { isValid: false, invalidReason: 'invalid_json' },
      { status: 400 },
    );
  }

  const parsed = parseFacilitatorRequest(raw);
  if (!parsed.ok) {
    // 構造不正は 200 で {isValid:false} を返す (x402 client が facilitator エラーと混同しないように)。
    return NextResponse.json({ isValid: false, invalidReason: parsed.reason });
  }
  const { chainId, params, signature, expectedFeeValue } = parsed.parsed;

  const ready = x402FacilitatorReady(chainId);
  if (!ready.ready) {
    return NextResponse.json(
      { isValid: false, invalidReason: ready.reason },
      { status: 503 },
    );
  }

  const verified = await verifyForwarderSettle(
    { chainId, params, signature, rateLimitKeys: [] },
    x402VerifyDeps(expectedFeeValue),
  );
  if (!verified.ok) {
    const reason =
      verified.result.kind === 'rejected' ? verified.result.reason : 'invalid';
    return NextResponse.json({ isValid: false, invalidReason: reason, payer: params.from });
  }

  let reservationToken: string | undefined;
  // 自分で予約を作れなかったとき (KV の失敗と例外を除く) だけ、前からある予約と照合する。
  let checkExistingReservation = false;
  try {
    const reservation = await reserveFacilitatorPayment({
      raw,
      chainId,
      from: params.from,
      nonce: verified.nonce,
      validBefore: params.validBefore,
      // validBefore は整数秒の排他的境界。ceil で端数秒も消費済み扱いにする。
      nowSec: Math.ceil(Date.now() / 1000),
    });
    if (reservation.ok) reservationToken = reservation.token;
    else checkExistingReservation = reservation.reason !== 'reservation_unavailable';
  } catch {
    // 補助 reservation の KV 障害を、従来の署名検証と支払い可否へ波及させない。
  }

  if (checkExistingReservation) {
    // 同じ authorization に別の resource の予約が前からあると、settle は必ず reservation_invalid で断る。
    // ここで isValid: true を返すと、売り手が verify の後に走らせる upstream が支払われないまま残るので、
    // settle と同じ比べ方 (同じ Lua の先頭) で読み、resource が違うと分かったときだけ同じ理由で断る。
    // 予約なし・壊れた record・同じ resource は settle も予約の照合を通すので、今までどおり isValid: true。
    let existing: Awaited<ReturnType<typeof readFacilitatorReservation>> | undefined;
    try {
      existing = await readFacilitatorReservation({
        raw,
        chainId,
        from: params.from,
        nonce: verified.nonce,
      });
    } catch {
      // 補助 reservation の読み取りの障害を、従来の署名検証と支払い可否へ波及させない (読めなければ従来どおり)。
    }
    if (existing === 'other_resource') {
      return NextResponse.json({
        isValid: false,
        invalidReason: 'reservation_invalid',
        payer: params.from,
      });
    }
  }

  return NextResponse.json({
    isValid: true,
    payer: params.from,
    ...(reservationToken === undefined ? {} : { reservationToken }),
  });
}
