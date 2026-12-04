// 「残りを戻す」(ガス用ウォレットからの引き出し) で送った取引の記録 (この端末の localStorage・タブをまたいで共有)。
//
// 目的: 引き出しが確定する前に、ガス用ウォレットの鍵を消させない。引き出しの状態は画面の state にしか無かったので、
// 確定待ちの間にリロードする・別のタブを開くと「消す」が押せた。引き出しが落ちる (取引がチェーンに載らない・revert)
// と残高は鍵と一緒に失われる (2026-12 の監査 R2-M-10)。
//
// 補充の記録 (lib/storeGasTopUp.ts) とは別にする: 補充の欄は、途中の記録を「この宛先への補充」として表示し、次の補充を
// 止めるので、同じ記録に引き出しを混ぜると補充の表示と排他が変わる。
//
// 記録の約束:
//   - 置くのは hash が返った後だけ (送れたか分からない引き出しは、今までどおり画面の state が残高の読み直しで解く)。
//   - 鍵の削除を止めるのは WITHDRAW_BLOCK_TTL_MS まで。取引が落ちて receipt が永久に出ないとき、鍵を永久に消せなくしない
//     (その後は、残高が残っていれば削除の確認が「先に戻して」と出す = 今までの守り)。
//   - 片付けるのは: 自分の hash の receipt が取れた・同じ nonce の別の取引が確定した (= この引き出しはもう載らない)・
//     期限が切れた・鍵を消した、だけ。
// 読み書きは鍵の Web Lock の中で呼ぶこと (lib/storeGasWallet.ts の withStoreGasWalletLock)。同じタブの変化は
// onStoreGasWithdrawChange で購読する (storage イベントは自タブに届かない)。

import { isAddress, isHex, type Address, type Hex } from 'viem';

export const STORE_GAS_WITHDRAW_KEY = 'openpay:store-gas-wallet:withdraw:v1';
export const WITHDRAW_BLOCK_TTL_MS = 30 * 60 * 1000;
// 端末の時計の小さなずれは許し、それより先の時刻の記録は捨てる (先の時刻で切れずに残り続けない)。
const FUTURE_SKEW_MS = 5 * 60 * 1000;

export type StoreGasWithdrawRecord = {
  /** 引き出し元 (ガス用ウォレット)。 */
  address: Address;
  chainId: number;
  hash: Hex;
  /** 送った時刻 (ミリ秒)。 */
  at: number;
};

const recordKey = (address: string, chainId: number) => `${address.toLowerCase()}:${chainId}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function isLiveRecord(v: unknown, now: number): v is StoreGasWithdrawRecord {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.address === 'string' &&
    isAddress(r.address, { strict: false }) &&
    typeof r.chainId === 'number' &&
    Number.isInteger(r.chainId) &&
    typeof r.hash === 'string' &&
    isHex(r.hash) &&
    r.hash.length === 66 &&
    typeof r.at === 'number' &&
    Number.isFinite(r.at) &&
    r.at <= now + FUTURE_SKEW_MS &&
    now - r.at < WITHDRAW_BLOCK_TTL_MS
  );
}

const listeners = new Set<() => void>();

/** 記録の変化 (このタブの書き込み) を購読する。戻り値で解除。別のタブの変化は storage イベントで読む。 */
export function onStoreGasWithdrawChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 生きている記録だけを読む。壊れた値・形の違う記録・期限の切れた記録・先の時刻の記録は捨てる。
 * 保存を読めないときは記録なしとして読む: 鍵も同じ保存先なので、片方だけ読めない状態は扱わない (読めない保存のせいで
 * 鍵の削除と引き出しを止めない)。
 */
function readAll(now: number): Record<string, StoreGasWithdrawRecord> {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(STORE_GAS_WITHDRAW_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => isLiveRecord(v, now))) as Record<
      string,
      StoreGasWithdrawRecord
    >;
  } catch {
    return {};
  }
}

function writeAll(records: Record<string, StoreGasWithdrawRecord>): boolean {
  try {
    if (Object.keys(records).length === 0) window.localStorage.removeItem(STORE_GAS_WITHDRAW_KEY);
    else window.localStorage.setItem(STORE_GAS_WITHDRAW_KEY, JSON.stringify(records));
  } catch {
    return false;
  }
  for (const l of listeners) l();
  return true;
}

/** このガス用ウォレットからの、確定を確かめられていない引き出し (鍵の削除を止める)。 */
export function pendingStoreGasWithdraws(address: Address, now: number = Date.now()): StoreGasWithdrawRecord[] {
  return Object.values(readAll(now)).filter((r) => same(r.address, address));
}

/**
 * 送った引き出しを記録に残す (チェーンごとに 1 件・同じチェーンの新しい引き出しは前の記録を置き換える)。
 * 保存できなかったら false (呼ぶ側は引き出しを止めない = 記録は鍵の削除を止めるための付帯で、残りを戻す本体を巻き込まない)。
 */
export function noteStoreGasWithdraw(record: StoreGasWithdrawRecord, now: number = Date.now()): boolean {
  const records = readAll(now);
  records[recordKey(record.address, record.chainId)] = {
    address: record.address,
    chainId: record.chainId,
    hash: record.hash,
    at: record.at,
  };
  return writeAll(records);
}

/** 結果 (receipt) が出た引き出しの記録を片付ける。hash が同じときだけ (後から送った別の引き出しの記録を消さない)。 */
export function finishStoreGasWithdraw(address: Address, chainId: number, hash: Hex, now: number = Date.now()): void {
  const records = readAll(now);
  const key = recordKey(address, chainId);
  if (records[key]?.hash.toLowerCase() !== hash.toLowerCase()) return;
  delete records[key];
  writeAll(records);
}

/**
 * このガス用ウォレットの記録をすべて片付ける (鍵を消した後)。生きている記録が無くても書き直す = 期限の切れた記録も
 * 保存から落とす (保存の掃除。消した鍵の記録を残し続けない)。
 */
export function clearStoreGasWithdraws(address: Address, now: number = Date.now()): void {
  const records = readAll(now);
  for (const [k, r] of Object.entries(records)) if (same(r.address, address)) delete records[k];
  writeAll(records);
}
