// x402 facilitator payment の read-only status endpoint。
// 署名済み facilitator body を既存の署名 recover + KV/on-chain truth で照合し、
// relay status と同じ settled / unused / indeterminate 語彙を返す。settle/broadcast は行わない。
// 本文に reservationToken (verify が返した予約の token) があるときだけ、reservation: 'matched' | 'unmatched' を
// 足す (この token の settle が送った取引で決済されたか・lib/x402/facilitatorStatus.ts)。無いときの応答は従来どおり。

import { NextResponse } from 'next/server';
import { env } from '@/lib/env';
import { MAX_BODY_BYTES } from '@/lib/relay/relayRoute';
import { readTextBodyCapped } from '@/lib/httpBodyCap';
import {
  resolveFacilitatorPaymentStatus,
  resolveFacilitatorReservationStatus,
} from '@/lib/x402/facilitatorStatus';
import { checkFacilitatorStatusRateLimit } from '@/lib/x402/facilitatorStatusRateLimit';

export const runtime = 'nodejs';
export const maxDuration = 15;

export async function POST(req: Request): Promise<NextResponse> {
  if (!env.enableX402Facilitator) {
    return NextResponse.json({ ok: false, error: 'not_found' }, { status: 404 });
  }

  if (!(await checkFacilitatorStatusRateLimit(req))) {
    return NextResponse.json(
      { ok: false, error: 'ip_rate_limited' },
      { status: 429, headers: { 'Retry-After': '60' } },
    );
  }

  // 認証なしの入口なので、上限を大きく超える body は最後まで読まずに 413 (応答は req.text() で読んでいたときと同じ)。
  const bodyRead = await readTextBodyCapped(req, MAX_BODY_BYTES);
  if (!bodyRead.ok && bodyRead.reason === 'unreadable') {
    return NextResponse.json(
      { ok: false, error: 'invalid_payload' },
      { status: 400 },
    );
  }
  if (!bodyRead.ok) {
    return NextResponse.json(
      { ok: false, error: 'payload_too_large' },
      { status: 413 },
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(bodyRead.text);
  } catch {
    return NextResponse.json(
      { ok: false, error: 'invalid_payload' },
      { status: 400 },
    );
  }

  // reservationToken は key があるときだけ読む (値が文字列でなくても unmatched で答える)。
  const withToken =
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    Object.hasOwn(raw, 'reservationToken');
  const result = withToken
    ? await resolveFacilitatorReservationStatus(
        raw,
        (raw as Record<string, unknown>).reservationToken,
      )
    : await resolveFacilitatorPaymentStatus(raw);
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error },
      { status: 400 },
    );
  }
  const reservation =
    'reservation' in result ? { reservation: result.reservation } : {};
  if (result.state === 'settled') {
    return NextResponse.json({
      ok: true,
      state: result.state,
      txHash: result.txHash,
      ...reservation,
    });
  }
  return NextResponse.json({ ok: true, state: result.state, ...reservation });
}
