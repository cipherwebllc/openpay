import 'server-only';

// 受け渡し (lib/storeHandoff.ts) の本番の依存: Upstash KV と、中継と同じ forwarder 設定・RPC 読み取り。

import { createHmac, randomBytes } from 'node:crypto';
import {
  TransactionReceiptNotFoundError,
  createPublicClient,
  parseAbi,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import { chainObjectForId, transportForChain } from '@/lib/chains';
import { hasMatchingForwarderSettlement } from '@/lib/relay/settlementReceipt';
import {
  authorizationExpiredUnused,
  type AuthorizationExpiryClient,
} from '@/lib/x402/authorizationExpiry';
import type { StoreHandoffResolveDeps } from '@/lib/storeHandoffResolve';
import { kvMget, kvSet, kvSetNxGet } from '@/lib/kv';
import { jpycForwarderFor } from '@/lib/relay/forwarderConfig';
import { feeReceiverFor } from '@/lib/relay/forwarderSettleService';
import { claimNonceLookupNarrowSearch } from '@/lib/relay/statusLookupBudget';
import {
  MAX_VALUE,
  findAuthorizationUsedTransactionHash,
  getBalance,
  jpycAddressFor,
  readAuthorizationUsed,
} from '@/lib/relay/relayProvider';
import { isStoreDeviceChain, storeDeviceChainConfig } from '@/lib/storeDevicePayment';
import {
  handoffAuthKey,
  handoffSessionKey,
  handoffTxKey,
  type HandoffAuth,
  type HandoffDeps,
  type HandoffClosedMark,
  type HandoffSession,
  type HandoffStore,
} from '@/lib/storeHandoff';

function parseJson<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// 署名の枠の中身: 署名・締め切りの印・壊れた値 (読めない)。
type AuthSlot = { auth: HandoffAuth } | { closed: true } | null;
function parseAuthSlot(raw: string): AuthSlot {
  const v = parseJson<Record<string, unknown>>(raw);
  if (!v || typeof v !== 'object') return null;
  if (v.closed === true) return { closed: true };
  return typeof v.nonce === 'string' ? { auth: v as unknown as HandoffAuth } : null;
}

export const kvHandoffStore: HandoffStore = {
  async putSession(id: string, session: HandoffSession, ttlSec: number) {
    const r = await kvSet(handoffSessionKey(id), JSON.stringify(session), { nx: true, ttlSec });
    if (!r.ok) return null;
    return r.value === 'OK';
  },
  async read(id: string) {
    const r = await kvMget([handoffSessionKey(id), handoffAuthKey(id), handoffTxKey(id)]);
    if (!r.ok) return null;
    const [session, auth, tx] = r.value;
    const slot = typeof auth === 'string' ? parseAuthSlot(auth) : null;
    return {
      session: parseJson<HandoffSession>(session ?? null),
      auth: slot && 'auth' in slot ? slot.auth : null,
      txHash: typeof tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(tx) ? (tx as Hex) : null,
      closed: !!slot && 'closed' in slot,
    };
  },
  async claimAuth(id: string, auth: HandoffAuth, ttlSec: number) {
    const r = await kvSetNxGet(handoffAuthKey(id), JSON.stringify(auth), ttlSec);
    if (!r.ok) return null;
    // 生の null だけが「新しく置けた」。既存値が読めない (壊れている) ときは置けていないので、
    // 成功とは言わず KV 障害として止める (偽の成功を出さない)。
    if (r.value === null) return { existing: null };
    const slot = parseAuthSlot(r.value);
    if (!slot) return null;
    return 'closed' in slot ? { existing: null, closed: true } : { existing: slot.auth };
  },
  async closeSlot(id: string, mark: HandoffClosedMark, ttlSec: number) {
    const r = await kvSetNxGet(handoffAuthKey(id), JSON.stringify(mark), ttlSec);
    if (!r.ok) return null;
    if (r.value === null) return { closed: true };
    // 既存が読めない値なら締め切れたとは言わない (止める)。
    const slot = parseAuthSlot(r.value);
    if (!slot) return null;
    return 'closed' in slot ? { closed: true } : { closed: false, existing: slot.auth };
  },
  async putTx(id: string, txHash: Hex, ttlSec: number) {
    const r = await kvSetNxGet(handoffTxKey(id), txHash, ttlSec);
    if (!r.ok) return null;
    // 既に記録済みならその hash (端末の再送・別の送信)。読めない値なら記録できたとは言わない。
    if (r.value === null) return txHash;
    return /^0x[0-9a-fA-F]{64}$/.test(r.value) ? (r.value as Hex) : null;
  },
  async bindNonce(key: string, id: string, ttlSec: number) {
    const r = await kvSetNxGet(key, id, ttlSec);
    if (!r.ok) return null;
    // 生の null だけが「新しく結び付けた」。既にあればその受け渡しの id (同じ id なら再送)。
    return r.value === null ? id : r.value;
  },
};

// IP_HASH_SECRET を用途 (store-handoff) で分けた HMAC。新しい秘密値 (env) を増やさない。秘密値が無い・短い
// 環境では null を返し、受け渡し自体を止める (lib/net/ipHash の最小長と同じ基準)。
const MIN_SECRET_BYTES = 32;
export function handoffMac(message: string): string | null {
  const secret = process.env.IP_HASH_SECRET;
  if (!secret || Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) return null;
  return createHmac('sha256', secret).update(`store-handoff:${message}`).digest('hex');
}

// 検証に効く値の出所: 上限 (maxValue) は中継と同じ MAX_VALUE・受取口は中継と同じ feeReceiverFor (checksum 済み・
// 未設定なら null)。手数料 (1 wei) と有効窓の上限 (180 秒) は lib/storeDevicePayment.ts の定数を submitHandoffAuth が
// 渡す (ここには置かない)。
export function handoffDeps(): HandoffDeps {
  return {
    store: kvHandoffStore,
    isAllowedChain: isStoreDeviceChain,
    nowSec: () => Math.floor(Date.now() / 1000),
    maxValue: MAX_VALUE,
    jpycAddressFor,
    forwarderFor: jpycForwarderFor,
    feeReceiverFor,
    getBalance,
    readAuthorizationUsed,
    mac: handoffMac,
    randomBytes,
  };
}

const AUTHORIZATION_STATE_ABI = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
]);

function publicClientFor(chainId: number) {
  const chain = chainObjectForId(chainId);
  if (!chain) throw new Error('unsupported_chain');
  return createPublicClient({ chain, transport: transportForChain(chainId) });
}

export function resolveDeps(): StoreHandoffResolveDeps {
  return {
    isConfiguredChain: (chainId: number) => storeDeviceChainConfig(chainId) !== null,
    nowSec: () => Math.floor(Date.now() / 1000),
    jpycAddressFor,
    forwarderFor: jpycForwarderFor,
    feeReceiverFor,
    async successfulReceipt(chainId: number, txHash: Hex) {
      try {
        const receipt = await publicClientFor(chainId).getTransactionReceipt({ hash: txHash });
        return receipt.status === 'success'
          ? { logs: receipt.logs as Log[], blockNumber: receipt.blockNumber, blockHash: receipt.blockHash }
          : null;
      } catch (error) {
        // 「見つからない」だけを null にする。RPC 障害は throw のまま (判定は結論を出さない)。
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
    },
    async usedAtFinalized(chainId: number, token: Address, from: Address, nonce: Hex) {
      // 確定ブロックで使用済みか。読んだ後で同じ番号の正規ブロックの hash を確かめる (reorg 中は false)。
      const client = publicClientFor(chainId);
      const block = await client.getBlock({ blockTag: 'finalized' });
      if (typeof block.number !== 'bigint' || typeof block.hash !== 'string') return false;
      const used = await client.readContract({
        address: token,
        abi: AUTHORIZATION_STATE_ABI,
        functionName: 'authorizationState',
        args: [from, nonce],
        blockNumber: block.number,
      });
      const canonical = await client.getBlock({ blockNumber: block.number });
      return used === true && canonical.hash === block.hash;
    },
    async isFinalizedCanonical(chainId: number, blockNumber: bigint, blockHash: Hex) {
      // 確定ブロックがそのブロック以降まで進み、いまの正規チェーンの同じ番号のブロックが同じ hash か
      // (reorg で消えた成功を「支払い済み」にしない)。
      const client = publicClientFor(chainId);
      const finalized = await client.getBlock({ blockTag: 'finalized' });
      if (typeof finalized.number !== 'bigint' || finalized.number < blockNumber) return false;
      const canonical = await client.getBlock({ blockNumber });
      return canonical.hash === blockHash;
    },
    hasMatchingSettlement: hasMatchingForwarderSettlement,
    readAuthorizationUsed,
    // 結論の照会は署名が要らない (オンチェーンで公開の値と nonce を送れば誰でも起こせる)。直近 10,000 ブロックの 1 回の
    // 検索が失敗したあと (RPC の範囲制限など) の小分けの探索 (1 回で最大 60 回の RPC) は、relay status の署名なしの照会
    // (app/api/relay/jpyc/status/route.ts) と同じ関門を通す: チェーン単位の共有の予算 (1 分 5 回) と同じ nonce の重複の
    // 抑止 (30 秒) で、この経路の RPC 費用が IP の数によらず増える波及を断つ。予算・重複で断られたら finder は元の
    // エラーを投げ、resolveStoreHandoff は RPC 障害と同じ「確認中」(pending・覚えない) を返す。KV が無い・失敗・遅い
    // ときは探す (fail-open・lib/relay/statusLookupBudget.ts): 決済済みの会計の結論を、付帯の予算の障害で止めない。
    findAuthorizationUsedTransactionHash: (chainId, token, from, nonce, window) =>
      findAuthorizationUsedTransactionHash(
        chainId,
        token,
        from,
        nonce,
        window && { ...window, allowNarrowSearch: () => claimNonceLookupNarrowSearch(chainId, from, nonce) },
      ),
    expiredUnused: ({ chainId, ...input }) =>
      authorizationExpiredUnused({
        ...input,
        client: publicClientFor(chainId) as unknown as AuthorizationExpiryClient,
      }),
  };
}
