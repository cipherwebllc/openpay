// SIWE セッションの読み取り共通ヘルパ (実体)。
// cookie (sessionCookieName()) → KV セッションレコード → checksum アドレスを引く。protected route
// (freee / entitlement) はすべて requireSession を最初に呼ぶ。
//
// 入口は 2 つで、どちらも eslint.config.mjs の規則が強制する (F-4):
// - app/ は facade の `app/api/auth/siwe/_session.ts` (再エクスポートだけ) から import する。
// - lib/ は app/ を import できないので、このファイル `@/lib/siweSession` を直接 import する。
// tests が vi.mock するのはこのファイル (`@/lib/siweSession`) だけ。facade を mock しても、
// ここを直接 import する lib/* (net/screenWallet・entitlementStatusRoute・agent/purchasesHttp) には
// 届かず、本物の cookies()/kvGet に当たる。
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import type { Address } from 'viem';
import { kvGet } from '@/lib/kv';
import { sessionCookieName, sessionKey, parseSessionRecord, isSessionToken, type SessionSigner } from '@/lib/siwe';

export type SessionReadResult =
  | { status: 'authenticated'; address: Address; signer?: SessionSigner }
  | { status: 'missing' }
  | { status: 'storage-error' };

/** cookie と KV record を読み、未認証とストレージ障害を区別する。 */
export async function readSession(): Promise<SessionReadResult> {
  const store = await cookies();
  const token = store.get(sessionCookieName())?.value;
  // newSessionToken() が出すのは小文字 64 hex だけなので、それ以外の形の cookie は KV を読まずに未ログインとする
  // (発行し得ない値で KV の読み取りを使わない)。形の合う値は誰でも作れ、ランダムな 64 hex は 1 回ずつ KV を読む。
  // ここで止まるのは形の合わない値だけで、匿名の連打が決済と共有の KV の予算を使うこと自体はこの関数では止めない。
  if (!token || !isSessionToken(token)) {
    return { status: 'missing' };
  }
  const res = await kvGet(sessionKey(token));
  if (!res.ok) return { status: 'storage-error' };
  const record = parseSessionRecord(res.value);
  if (!record) return { status: 'missing' };
  return record.signer
    ? { status: 'authenticated', address: record.address, signer: record.signer }
    : { status: 'authenticated', address: record.address };
}

export type RequireSessionResult =
  | { ok: true; address: Address; signer?: SessionSigner }
  | { ok: false; response: NextResponse };

/** 未ログインなら 401、KV 読取障害なら 503 の NextResponse を返す。caller は
 *  `const s = await requireSession(); if (!s.ok) return s.response;` で使う。 */
export async function requireSession(): Promise<RequireSessionResult> {
  const session = await readSession();
  if (session.status === 'storage-error') {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: 'session_storage_unavailable' },
        { status: 503 },
      ),
    };
  }
  if (session.status === 'missing') {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: 'unauthenticated' },
        { status: 401 },
      ),
    };
  }
  return session.signer
    ? { ok: true, address: session.address, signer: session.signer }
    : { ok: true, address: session.address };
}
