import 'server-only';

import { randomBytes } from 'node:crypto';
import type { Address, Hex } from 'viem';
import { kvEval, kvSet } from '@/lib/kv';

// 予約が束縛するもの (これ以外は束縛しない・第 7 回レビュー B14 で明記):
//   - key    = chainId / from / nonce (同じ authorization の予約は 1 つだけ。並行の verify は止めない: 予約を作れなかった
//     verify も、別の resource の予約が前からあると読めたとき以外は、token なしで isValid:true を返す)
//   - record = resource (別 resource への settle を拒む) ・ token (verify を通った本人の settle であること)
// 金額・受取先・期限・fee は予約の仕事ではなく、settle 本体の EIP-712 署名検証と server 権威の fee 照合が守る。
// かつて record に paymentHash (payload+requirements の SHA-256) を保存していたが、consume の Lua は
// 参照しておらず「検証しているように見える」だけだったので持たない。旧 record に残る paymentHash は無視される
// (Lua は version / resource / token / state しか読まない)。
const RESERVATION_PREFIX = 'x402fac:reservation:v1:';
export const DEFAULT_MAX_UPSTREAM_SECONDS = 60;
export const DEFAULT_SETTLEMENT_GRACE_SECONDS = 30;
export const RESERVATION_ADMISSION_MARGIN_SECONDS = 5;

const CONSUME_RESERVATION =
  "local current=redis.call('GET',KEYS[1]); " +
  'if not current then return 0 end; ' +
  'local ok,record=pcall(cjson.decode,current); ' +
  'if not ok or record.version~=1 then return -2 end; ' +
  'if record.resource~=ARGV[1] then return -1 end; ' +
  'if ARGV[3]=="1" and record.token~=ARGV[2] then return -1 end; ' +
  'if record.state=="consumed" then return 2 end; ' +
  'if record.state~="reserved" then return -2 end; ' +
  "local ttl=redis.call('TTL',KEYS[1]); " +
  'if ttl<=0 then return 0 end; ' +
  'record.state="consumed"; ' +
  "redis.call('SET',KEYS[1],cjson.encode(record),'EX',ttl); return 1";
// 公開済み SDK は /verify の追加 token を echo しないため、token 未指定なら同じ
// resource の予約だけを原子的に consume/replay する互換経路を残す。

// 予約を書き換えずに、consume が resource の違いで断る (-1) かどうかだけを先に読む (verify 用)。
// resource の比較までの文と順は CONSUME_RESERVATION の先頭と同じにする: record なし → 0・JSON でない /
// version が 1 でない → -2・resource が違う → -1。token・state・TTL は見ない (settle の consume が決める)。
// verify と settle で判定がずれると「verify は通ったのに settle が必ず断る」組が残るので、先頭が同じ文で
// あることを tests/lib/x402/facilitatorReservation.test.ts が固定する (consume を直したらここも直す)。
const PEEK_RESERVATION_RESOURCE =
  "local current=redis.call('GET',KEYS[1]); " +
  'if not current then return 0 end; ' +
  'local ok,record=pcall(cjson.decode,current); ' +
  'if not ok or record.version~=1 then return -2 end; ' +
  'if record.resource~=ARGV[1] then return -1 end; ' +
  'return 1';

type ReservationIdentity = {
  chainId: number;
  from: Address;
  nonce: Hex;
};

type ReservationInput = ReservationIdentity & {
  raw: unknown;
  validBefore: bigint;
  nowSec: number;
  nowMs?: () => number;
};

type ReservationRecord = {
  version: 1;
  state: 'reserved' | 'consumed';
  resource: string;
  token: string;
};

export type ReserveFacilitatorPaymentResult =
  | { ok: true; token: string }
  | {
      ok: false;
      reason:
        | 'authorization_reserved'
        | 'insufficient_validity_window'
        | 'invalid_reservation'
        | 'reservation_unavailable';
    };

export type ConsumeFacilitatorPaymentResult =
  | { status: 'consumed' | 'replay' | 'missing' | 'invalid' }
  | { status: 'unavailable' };

// other_resource だけが「settle の consume は resource の違いで必ず断る」を意味する。
// invalid_record (壊れている・version 違い) は consume でも照合を通す側 (unavailable) なので、断る理由にしない。
export type ReadFacilitatorReservationResult =
  | 'same_resource'
  | 'other_resource'
  | 'invalid_record'
  | 'missing'
  | 'unavailable';

type ReservationKv = {
  set: (
    key: string,
    value: string,
    options?: { nx?: boolean; ttlSec?: number },
  ) => Promise<
    | { ok: true; value: 'OK' | null }
    | { ok: false; reason: string }
  >;
  eval: (
    script: string,
    keys: string[],
    args: string[],
  ) => Promise<
    | { ok: true; value: number }
    | { ok: false; reason: string }
  >;
};

const DEFAULT_KV: ReservationKv = {
  set: (key, value, options) => kvSet(key, value, options),
  eval: (script, keys, args) => kvEval<number>(script, keys, args),
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0
    ? Number(value)
    : null;
}

function positiveInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Number(value)
    : null;
}

function reservationWindow(raw: unknown): number | null {
  if (!isObject(raw)) return null;
  const context = raw.reservation;
  if (context === undefined) {
    // 公開済み gate は upstream 時間を送らないが verify 後の処理を許すため、0 秒扱いで
    // 短期限署名を通し無料 upstream へ波及させず、新 gate と同じ既定時間を確保する。
    return DEFAULT_MAX_UPSTREAM_SECONDS + DEFAULT_SETTLEMENT_GRACE_SECONDS;
  }
  if (!isObject(context)) return null;

  const maxUpstreamSeconds = nonNegativeInteger(
    context.maxUpstreamSeconds ?? 0,
  );
  const settlementGraceSeconds = positiveInteger(
    context.settlementGraceSeconds ?? DEFAULT_SETTLEMENT_GRACE_SECONDS,
  );
  if (maxUpstreamSeconds === null || settlementGraceSeconds === null) {
    return null;
  }
  const required = maxUpstreamSeconds + settlementGraceSeconds;
  return Number.isSafeInteger(required) ? required : null;
}

function reservationDescriptor(raw: unknown): { resource: string } | null {
  if (!isObject(raw)) return null;
  const paymentPayload = raw.paymentPayload;
  const paymentRequirements = raw.paymentRequirements;
  if (!isObject(paymentPayload) || !isObject(paymentRequirements)) return null;
  const resource = paymentRequirements.resource;
  if (typeof resource !== 'string' || resource.length === 0) return null;
  return { resource };
}

function reservationKey({ chainId, from, nonce }: ReservationIdentity): string {
  return `${RESERVATION_PREFIX}${chainId}:${from.toLowerCase()}:${nonce.toLowerCase()}`;
}

function recordFor(
  descriptor: NonNullable<ReturnType<typeof reservationDescriptor>>,
  state: ReservationRecord['state'],
  token: string,
): string {
  return JSON.stringify({
    version: 1,
    state,
    ...descriptor,
    token,
  } satisfies ReservationRecord);
}

export async function reserveFacilitatorPayment(
  input: ReservationInput,
  store: ReservationKv = DEFAULT_KV,
): Promise<ReserveFacilitatorPaymentResult> {
  const nowMs = input.nowMs ?? Date.now;
  const admissionStartedAtMs = nowMs();
  const descriptor = reservationDescriptor(input.raw);
  const requiredValiditySeconds = reservationWindow(input.raw);
  if (!descriptor || requiredValiditySeconds === null) {
    return { ok: false, reason: 'invalid_reservation' };
  }

  const remaining = input.validBefore - BigInt(input.nowSec);
  // SET NX の通信・scheduler 遅延で、token を返す時点には seller の宣言した
  // upstream + settle 猶予を割り込む波及を断つ。境界値も余裕なしとして拒否する。
  const requiredAtAdmission =
    BigInt(requiredValiditySeconds) +
    BigInt(RESERVATION_ADMISSION_MARGIN_SECONDS);
  if (remaining < requiredAtAdmission) {
    return { ok: false, reason: 'insufficient_validity_window' };
  }
  if (remaining <= 0n || remaining > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, reason: 'invalid_reservation' };
  }

  const token = `x402r1_${randomBytes(32).toString('hex')}`;
  const result = await store.set(
    reservationKey(input),
    recordFor(descriptor, 'reserved', token),
    {
      nx: true,
      ttlSec: Number(remaining),
    },
  );
  if (!result.ok) {
    // KV 応答喪失時に未確認の token を返す波及を断ち、呼び出し側の従来 verify 経路へ委ねる。
    return { ok: false, reason: 'reservation_unavailable' };
  }
  if (result.value === null) {
    return { ok: false, reason: 'authorization_reserved' };
  }
  const elapsedMs = Math.max(0, nowMs() - admissionStartedAtMs);
  const elapsedSeconds = Math.ceil(elapsedMs / 1000);
  const remainingAfterReserve = remaining - BigInt(elapsedSeconds);
  if (remainingAfterReserve < requiredAtAdmission) {
    // token はまだ外部へ返していない。予約を残したまま token 発行だけを見送り、
    // 期限余裕のない補助 reservation を settle の必須条件にする波及を断つ。
    return { ok: false, reason: 'insufficient_validity_window' };
  }
  return { ok: true, token };
}

export async function consumeFacilitatorPayment(
  input: ReservationIdentity & { raw: unknown; reservationToken?: unknown },
  store: ReservationKv = DEFAULT_KV,
): Promise<ConsumeFacilitatorPaymentResult> {
  const descriptor = reservationDescriptor(input.raw);
  const tokenProvided = input.reservationToken !== undefined;
  const token =
    typeof input.reservationToken === 'string'
      ? input.reservationToken
      : '__invalid_reservation_token__';
  const result = await store.eval(
    CONSUME_RESERVATION,
    [reservationKey(input)],
    [descriptor?.resource ?? '', token, tokenProvided ? '1' : '0'],
  );
  if (!result.ok) {
    // 呼び出し側が補助 reservation の障害を既存 settle 経路から隔離できるよう明示する。
    return { status: 'unavailable' };
  }
  if (result.value === 1) return { status: 'consumed' };
  if (result.value === 2) return { status: 'replay' };
  if (result.value === 0) return { status: 'missing' };
  if (result.value === -1) return { status: 'invalid' };
  return { status: 'unavailable' };
}

// 同じ authorization (chainId / from / nonce) に前からある予約を、書き換えずに読む。
// この要求の resource は consume と同じ値 (reservationDescriptor の resource・空や欠落は '') で比べる。
export async function readFacilitatorReservation(
  input: ReservationIdentity & { raw: unknown },
  store: ReservationKv = DEFAULT_KV,
): Promise<ReadFacilitatorReservationResult> {
  const descriptor = reservationDescriptor(input.raw);
  const result = await store.eval(
    PEEK_RESERVATION_RESOURCE,
    [reservationKey(input)],
    [descriptor?.resource ?? ''],
  );
  if (!result.ok) {
    // 呼び出し側 (verify) が、補助 reservation の読み取りの障害を署名の検証結果から隔離できるよう明示する。
    return 'unavailable';
  }
  if (result.value === 1) return 'same_resource';
  if (result.value === -1) return 'other_resource';
  if (result.value === 0) return 'missing';
  return 'invalid_record';
}
