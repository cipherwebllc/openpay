import 'server-only';

// JPYC EIP-3009 relay の **provider 解決 + free モード deps 構築** を両 route で共有する層。
// 決済 relay (/api/relay/jpyc handleFree) と CSV パス購入 relay (/api/csv-pass/relay) は、同じ
// relayer ウォレット・同じ submit/poll・同じ chain client を使う。違うのは「何を検証して何宛に送るか」
// (route 固有) と「idempotency prefix」だけ。よって provider/IO/deps の組み立てをここに集約する。
//
// 送信 provider は **module load で1回確定** する (within-request の failover はしない — broadcast 後の
// 曖昧な状態で別経路に流すと二重送金しうるため・Codex #5):
//   RELAYER_PRIVATE_KEY あり → self-host (運営 EOA が直接 submit・POL 負担。既定)
//   なければ GELATO_SPONSOR_API_KEY あり → gelato (sponsoredCall。deploy 単位の rollback 用)
//   どちらも無し → null (client は standard へ fallback)
//
// 抽出元は app/api/relay/jpyc/route.ts の同名定義。**free 経路の挙動は完全に同一** (決済 route の
// 既存テストが無改変で green であることが受け入れ条件)。recover (forwarder) 経路は決済 route 固有の
// ため route 側に残す (本モジュールは free authorization の relay deps のみを提供する)。

import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  erc20Abi,
  keccak256,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  polygon,
  polygonAmoy,
  kaia,
  kairos,
  avalanche,
  avalancheFuji,
} from 'viem/chains';
import { logger } from '@/lib/logger';
import { env } from '@/lib/env';
import { resolveDeployment } from '@/lib/tokens';
import { isRecoverRequiredChain } from './forwarderConfig';
import { findAuthorizationUsedInWindow, type AuthorizationWindow } from './authorizationUsedLookup';
import {
  observeAuthorizationExpiry,
  type AuthorizationExpiryObserveClient,
  type AuthorizationExpiryObservation,
} from '@/lib/x402/authorizationExpiry';
import type { Eip3009Authorization } from '@/lib/jpycEip3009';
import { authorizationUsedAtRevert } from './revertRecheck';
import {
  relayJpycAuthorization,
  type RelayDeps,
  type RelayResult,
  type RelayTaskOutcome,
} from './jpycRelay';
import {
  submitSelfHost,
  pollSelfHost,
  RELAYER_RECEIPT_TIMEOUT_MS,
  type SelfHostIo,
} from './selfHostRelayer';
import {
  checkRateLimit,
  checkGasBudget,
  refundGasBudget,
  makeIdempotency,
} from './relayGuards';

const RELAYER_PRIVATE_KEY = process.env.RELAYER_PRIVATE_KEY as Hex | undefined;
const GELATO_API_KEY = process.env.GELATO_SPONSOR_API_KEY;
const GELATO_BASE =
  process.env.GELATO_RELAY_BASE_URL ?? 'https://api.gelato.digital';

// provider を起動時に1回確定 (within-request failover はしない)。
export const PROVIDER: 'self-host' | 'gelato' | null = RELAYER_PRIVATE_KEY
  ? 'self-host'
  : GELATO_API_KEY
    ? 'gelato'
    : null;
// 不正鍵は module load で fail-fast (全リクエスト 500 になり設定ミスが顕在化する)。
const RELAYER_ACCOUNT: Account | null = RELAYER_PRIVATE_KEY
  ? privateKeyToAccount(RELAYER_PRIVATE_KEY)
  : null;
// self-host relayer の EOA アドレス (公開情報・鍵ではない)。売上の移動 (/api/relay/jpyc/move) が送り先に relayer を
// 指定されたのを拒むためだけに読む (relayer は OpenPay のガス用の EOA で、お店のウォレットではない)。
export const RELAYER_ADDRESS: Address | null = RELAYER_ACCOUNT?.address ?? null;

// relay 単発の上限 (濫用ガード + 立替を少額に限定して資金移動的に見えにくくする)。
// RELAY_MAX_JPYC は human JPYC (アルファ既定 5 万)。旧 GELATO_RELAY_MAX_JPYC からリネーム
// (provider 非依存の上限なので Gelato 名は外す)。旧名も後方互換で読む。
export const MAX_VALUE = (() => {
  const raw = process.env.RELAY_MAX_JPYC ?? process.env.GELATO_RELAY_MAX_JPYC;
  const human = raw && /^[0-9]+$/.test(raw) ? BigInt(raw) : 50_000n;
  return human * 10n ** 18n;
})();
// B5: 1 tx の native (POL) gas コスト上限 (wei)。これを超える高騰時は relay せず standard へ倒す
// (赤字防止)。未設定 (0) はスキップ — testnet 既定。mainnet は回収 fee 相当に合わせて設定。
export const RELAY_MAX_GAS_COST_WEI = (() => {
  const raw = process.env.RELAY_MAX_GAS_COST_WEI;
  return raw && /^[0-9]+$/.test(raw) ? BigInt(raw) : 0n;
})();
// per-chain の native gas 上限 (wei)。native の価値が桁違い (AVAX ~$15-40 vs POL/KAIA ~$0.1-0.5) なため、
// 全 chain で同じ wei 上限を共有すると AVAX では USD 換算 ~100倍 緩くなり高騰時に赤字を素通しする
// → Avalanche は専用上限を必須にする (server 専用 env なので静的テーブルで列挙)。
const PER_CHAIN_MAX_GAS_COST_WEI_ENV: Record<number, string | undefined> = {
  [avalanche.id]: process.env.RELAY_MAX_GAS_COST_WEI_AVALANCHE,
  [avalancheFuji.id]: process.env.RELAY_MAX_GAS_COST_WEI_FUJI,
};
// 解決順: per-chain env → (recover-required は上記の理由でグローバル fallback を使わず 0n) → グローバル。
// 0n = 上限なし (testnet 既定)。mainnet self-host は route が 0n を 503 gas_ceiling_required で弾く
// (B5 hardening) ため、本番 Avalanche は必ず RELAY_MAX_GAS_COST_WEI_AVALANCHE を設定 (.env.local.example)。
export function relayMaxGasCostWei(chainId: number): bigint {
  const perChain = PER_CHAIN_MAX_GAS_COST_WEI_ENV[chainId];
  if (perChain && /^[0-9]+$/.test(perChain)) return BigInt(perChain);
  if (isRecoverRequiredChain(chainId)) return 0n; // global fallback は AVAX に過大 (Codex P1)
  return RELAY_MAX_GAS_COST_WEI;
}
// relayer の native 残高がこれ未満で submit 前に事前警告 (枯渇=relayer_unfunded の手前で Sentry 通知し
// operator が補充できるように)。env RELAY_LOW_BALANCE_ALERT_WEI を設定すると全 chain 共通の値で上書き
// (0 で無効)。空/不正なら下の chain 別既定。
const RELAY_LOW_BALANCE_ALERT_WEI_OVERRIDE: bigint | null = (() => {
  const raw = process.env.RELAY_LOW_BALANCE_ALERT_WEI;
  return raw && /^[0-9]+$/.test(raw) ? BigInt(raw) : null;
})();
// chain 別の既定 = /api/relay/jpyc/health が客に「通常決済へ切替」を案内する degraded フロアの 2 倍。
// 客に見える前に operator へ届くようにする。旧既定の一律 0.1 native は、Polygon では forwarder.settle
// (~250–300k gas) の数回分しかなく、degraded (5 native) より後に鳴っていた。Avalanche は native が高価で
// 実 gas が極小なため health フロア 0.1 AVAX の 2 倍。それ以外 (testnet) は従来の 0.1 native。
const PER_CHAIN_LOW_BALANCE_ALERT_WEI: Record<number, bigint> = {
  [polygon.id]: 10n * 10n ** 18n,
  [kaia.id]: 10n * 10n ** 18n,
  [avalanche.id]: 2n * 10n ** 17n,
};
export function relayLowBalanceAlertWei(chainId: number): bigint {
  if (RELAY_LOW_BALANCE_ALERT_WEI_OVERRIDE !== null) {
    return RELAY_LOW_BALANCE_ALERT_WEI_OVERRIDE;
  }
  return PER_CHAIN_LOW_BALANCE_ALERT_WEI[chainId] ?? 10n ** 17n;
}

// 対応 chain (Polygon mainnet/Amoy + Kaia mainnet/Kairos)。JPYC v3 は全 chain 同一アドレス。
// Kaia は Gelato 非対応だが自前 relayer (KAIA gas) で中継可能。RPC 未設定時は viem の default を使う。
export const SUPPORTED_CHAINS: Record<number, { chain: Chain; rpc?: string }> = {
  [polygon.id]: { chain: polygon, rpc: process.env.NEXT_PUBLIC_POLYGON_RPC_URL },
  [polygonAmoy.id]: {
    chain: polygonAmoy,
    rpc: process.env.NEXT_PUBLIC_POLYGON_AMOY_RPC_URL,
  },
  [kaia.id]: { chain: kaia, rpc: process.env.NEXT_PUBLIC_KAIA_RPC_URL },
  [kairos.id]: { chain: kairos, rpc: process.env.NEXT_PUBLIC_KAIROS_RPC_URL },
};
// Avalanche/Fuji は env.enableJpycAvalanche=ON のときだけ追加 (OFF=完全 inert・Codex P2: health/
// relay 列挙にも出さない)。条件付き object spread は optional-key 型になり Record に不適合のため
// 宣言後に代入する。
if (env.enableJpycAvalanche) {
  SUPPORTED_CHAINS[avalanche.id] = {
    chain: avalanche,
    rpc: process.env.NEXT_PUBLIC_AVALANCHE_RPC_URL,
  };
  SUPPORTED_CHAINS[avalancheFuji.id] = {
    chain: avalancheFuji,
    rpc: process.env.NEXT_PUBLIC_AVALANCHE_FUJI_RPC_URL,
  };
}

// mainnet chain (実マネー)。recover の self-host hardening (KV + gas-cost ceiling 必須) を強制する
// 判定に使う。testnet (Amoy/Kairos) は緩く運用可。新規 mainnet chain を SUPPORTED_CHAINS に
// 足したら、ここにも追加して silent な fail-open を防ぐこと。
export const MAINNET_CHAINS: ReadonlySet<number> = new Set([
  polygon.id,
  kaia.id,
  // Avalanche mainnet のみ (Fuji=testnet=緩和)。flag ON のときだけ (OFF=完全 inert)。
  ...(env.enableJpycAvalanche ? [avalanche.id] : []),
]);

// JPYC (FiatToken) の EIP-3009 使用済フラグ。submit 前に読み guaranteed-revert を避ける。
const AUTHORIZATION_STATE_ABI = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
]);
const AUTHORIZATION_USED_EVENT = parseAbi([
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
])[0];
const STATUS_LOG_LOOKBACK_BLOCKS = 10_000n;

export function transportFor(chainId: number) {
  const cfg = SUPPORTED_CHAINS[chainId];
  return http(cfg.rpc ?? cfg.chain.rpcUrls.default.http[0]);
}

// per-chain の PublicClient を module-level で memo 化する。getBalance / readAuthorizationUsed /
// selfHostIoFor が呼ばれるたびに同一 config の client を作り直していた 3 箇所を 1 度に集約する
// (viem の PublicClient は request に対して stateless ゆえ、キャッシュしても挙動不変)。key は chainId で、
// **別 chain の client を絶対に返さない** ことが唯一の不変条件 (money-path)。build する config は 3 箇所と
// 完全に同一 ({ chain: SUPPORTED_CHAINS[chainId].chain, transport: transportFor(chainId) })。
const publicClientCache = new Map<number, PublicClient>();
function publicClientFor(chainId: number): PublicClient {
  const cached = publicClientCache.get(chainId);
  if (cached) return cached;
  const client = createPublicClient({
    chain: SUPPORTED_CHAINS[chainId].chain,
    transport: transportFor(chainId),
  });
  publicClientCache.set(chainId, client);
  return client;
}

export function jpycAddressFor(chainId: number): Address | null {
  if (!(chainId in SUPPORTED_CHAINS)) return null;
  const d = resolveDeployment('jpyc', chainId);
  return d ? d.address : null;
}

export async function getBalance(
  chainId: number,
  token: Address,
  owner: Address,
): Promise<bigint> {
  const client = publicClientFor(chainId);
  return client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [owner],
  });
}

export async function readAuthorizationUsed(
  chainId: number,
  token: Address,
  from: Address,
  nonce: Hex,
): Promise<boolean> {
  const client = publicClientFor(chainId);
  return client.readContract({
    address: token,
    abi: AUTHORIZATION_STATE_ABI,
    functionName: 'authorizationState',
    args: [from, nonce],
  });
}

/**
 * relay の tx が revert した後の authorizationState (第 8 回レビュー A-01)。revert の receipt が載ったブロックの hash に
 * 固定して読む (EIP-1898 blockHash + requireCanonical・readAuthorizationExpiry と同じ型・lib/relay/revertRecheck.ts)。
 * 固定して読めないときは throw (呼び元は pending に倒す)。店 (受取人) へ払う経路の deps にだけ渡す。
 */
export async function readAuthorizationUsedAtRevert(
  chainId: number,
  token: Address,
  from: Address,
  nonce: Hex,
  revertTxHash: Hex,
): Promise<boolean> {
  return authorizationUsedAtRevert({
    client: publicClientFor(chainId) as unknown as Parameters<typeof authorizationUsedAtRevert>[0]['client'],
    token,
    from,
    nonce,
    revertTxHash,
  });
}

/**
 * 署名の「期限切れ未使用」をチェーンで観測する (relay status 用・第 7 回レビュー A6)。finalized ブロックの時刻と、
 * その hash に固定した authorizationState (EIP-1898)・canonical hash で判定する (lib/x402/authorizationExpiry.ts)。
 */
export async function readAuthorizationExpiry(
  chainId: number,
  token: Address,
  from: Address,
  nonce: Hex,
  validBefore: bigint,
): Promise<AuthorizationExpiryObservation> {
  return observeAuthorizationExpiry({
    client: publicClientFor(chainId) as unknown as AuthorizationExpiryObserveClient,
    token,
    payer: from,
    nonce,
    validBefore,
  });
}

// authorizationState=true だが KV に hash が残っていない場合の read-only recovery。
// EIP-3009 の AuthorizationUsed(authorizer,nonce) は両値 indexed なので、対象 intent のログだけを
// RPC 側で絞る。走査は署名の通常有効窓を十分上回る直近 10,000 block に限定する。
// window (署名の有効期限と受け付けた有効窓の上限) を渡すと、1 回の検索が RPC の範囲制限 (無料枠: drpc 100・
// Alchemy 10 ブロック) で拒まれたときだけ、署名が使われうる時刻のブロックに絞って小分けに探す
// (lib/relay/authorizationUsedLookup.ts)。渡さない呼び出し・1 回で検索できる RPC は従来どおり。
// window.allowNarrowSearch を渡すと、小分けの探索を始める前にだけ呼び、false なら窓が無いときと同じく失敗を上げる
// (照会の RPC 費用をチェーンと scope ごとの予算で抑える・lib/relay/statusLookupBudget.ts・第 9 回レビュー A-3・
// 署名つきの照会は 2026-12 の監査 R2-H-05)。
export async function findAuthorizationUsedTransactionHash(
  chainId: number,
  token: Address,
  from: Address,
  nonce: Hex,
  window?: AuthorizationWindow & { allowNarrowSearch?: () => Promise<boolean> },
): Promise<Hex | null> {
  const client = publicClientFor(chainId);
  const latest = await client.getBlockNumber();
  const fromBlock =
    latest > STATUS_LOG_LOOKBACK_BLOCKS
      ? latest - STATUS_LOG_LOOKBACK_BLOCKS
      : 0n;
  try {
    const logs = await client.getLogs({
      address: token,
      event: AUTHORIZATION_USED_EVENT,
      args: { authorizer: from, nonce },
      fromBlock,
      toBlock: latest,
    });
    return logs.at(-1)?.transactionHash ?? null;
  } catch (error) {
    if (!window) throw error;
    if (window.allowNarrowSearch && !(await window.allowNarrowSearch())) throw error;
    return findAuthorizationUsedInWindow(
      {
        latestBlock: async () => {
          const b = await client.getBlock({ blockTag: 'latest' });
          return { number: b.number, timestamp: b.timestamp };
        },
        blockTimestamp: async (blockNumber) => (await client.getBlock({ blockNumber })).timestamp,
        logs: async (fromBlock, toBlock) =>
          (
            await client.getLogs({
              address: token,
              event: AUTHORIZATION_USED_EVENT,
              args: { authorizer: from, nonce },
              fromBlock,
              toBlock,
            })
          ).map((l) => l.transactionHash),
      },
      window,
      { lookbackBlocks: STATUS_LOG_LOOKBACK_BLOCKS },
    );
  }
}

// self-host: relayer EOA / chain client から SelfHostIo を組む (chainId は対応済前提)。
export function selfHostIoFor(chainId: number): SelfHostIo {
  const cfg = SUPPORTED_CHAINS[chainId];
  const transport = transportFor(chainId);
  const account = RELAYER_ACCOUNT as Account;
  const publicClient = publicClientFor(chainId);
  const walletClient = createWalletClient({ account, chain: cfg.chain, transport });
  return {
    getBalance: () => publicClient.getBalance({ address: account.address }),
    estimateGas: (target, data) =>
      publicClient.estimateGas({ account, to: target, data }),
    getPendingNonce: () =>
      publicClient.getTransactionCount({
        address: account.address,
        blockTag: 'pending',
      }),
    // pre-sign: prepare (fees/type を RPC で補完) → sign → keccak256 で txHash 確定。
    // maxFeePerGas は B5 ceiling 判定用に「実際に署名された fee」を返す (legacy chain は gasPrice)。
    signTx: async (target, data, gas, nonce) => {
      const request = await walletClient.prepareTransactionRequest({
        account,
        chain: cfg.chain,
        to: target,
        data,
        gas,
        nonce,
      });
      const raw = await walletClient.signTransaction(request);
      const maxFeePerGas =
        request.maxFeePerGas ?? request.gasPrice ?? 0n;
      return { raw, hash: keccak256(raw), maxFeePerGas };
    },
    sendRawTransaction: (raw) =>
      publicClient.sendRawTransaction({ serializedTransaction: raw }),
    waitForReceipt: async (hash) => {
      const r = await publicClient.waitForTransactionReceipt({
        hash,
        confirmations: 1,
        timeout: RELAYER_RECEIPT_TIMEOUT_MS,
      });
      // transactionHash は replacement 検出用 (pollSelfHost が待った hash と照合)。
      return { status: r.status, transactionHash: r.transactionHash };
    },
  };
}

async function gelatoSubmit(
  chainId: number,
  target: Address,
  data: Hex,
): Promise<{ taskId: string }> {
  const res = await fetch(`${GELATO_BASE}/relays/v2/sponsored-call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chainId,
      target,
      data,
      sponsorApiKey: GELATO_API_KEY,
    }),
  });
  if (!res.ok) throw new Error(`gelato_http_${res.status}`);
  const j = (await res.json()) as { taskId?: string };
  if (!j.taskId) throw new Error('gelato_no_task_id');
  return { taskId: j.taskId };
}

async function gelatoPoll(taskId: string): Promise<RelayTaskOutcome> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${GELATO_BASE}/tasks/status/${taskId}`);
    if (res.ok) {
      const { task } = (await res.json()) as {
        task?: { taskState?: string; transactionHash?: Hex };
      };
      const state = task?.taskState;
      if (state === 'ExecSuccess' && task?.transactionHash) {
        return { state: 'success', txHash: task.transactionHash };
      }
      if (state === 'ExecReverted') {
        return { state: 'reverted', txHash: task?.transactionHash };
      }
      if (state === 'Cancelled' || state === 'Blacklisted' || state === 'NotFound') {
        // これらは Gelato が broadcast しなかったことが確実 → error (fallback 可)。
        return { state: 'error', detail: state };
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  // timeout は broadcast 済か不確定 (Gelato は遅延後に submit しうる)。error にすると client が
  // standard へ fallback し二重送金しうるため pending に倒す (Codex)。txHash は不明なので省略。
  return { state: 'pending' };
}

// free モード (直接 transferWithAuthorization) の relay を実行する共有エントリ。decision (chain 対応・
// PROVIDER 種別・gas ceiling・低残高警告・idempotency prefix) を一箇所に集約し、決済 route の
// handleFree と CSV パス購入 route の双方から呼ぶ。idemPrefix で route ごとの冪等名前空間を分ける
// (rate-limit / 日次予算は relayGuards 内で両 route 共有キー)。
export function relayFreeAuthorization(
  chainId: number,
  auth: Eip3009Authorization,
  signature: Hex,
  rateLimitKeys: string[],
  // recheckRevertedAuthorization: relay の tx が revert した後に authorization を固定して読み直すか (A-01)。
  // 店 (受取人) へ払う決済の route だけが true を渡す。既定 (未指定) は従来どおり reverted を返す
  // (受取人が OpenPay 自身の利用料・CSV パスは前走りで得をする者がおらず、client も hash なし pending を解決できない)。
  opts: { idemPrefix: string; recheckRevertedAuthorization?: boolean },
): Promise<RelayResult> {
  const supported = chainId in SUPPORTED_CHAINS;
  const { claimIdempotency, recordRelayHash, releaseIdempotency } =
    makeIdempotency(opts.idemPrefix);
  const common = {
    ...(opts.recheckRevertedAuthorization ? { readAuthorizationUsedAtRevert } : {}),
    nowSec: () => Math.floor(Date.now() / 1000),
    maxValue: MAX_VALUE,
    jpycAddressFor,
    getBalance,
    // 既使用 authorization は submit せず pending を返す jpycRelay の guard (5.5)。両 provider
    // 経路 (self-host / gelato) で発火させるため common に置く。以前は self-host 分岐だけが持ち、
    // Gelato/null 経路ではガードが抜けて revert 確実な tx にスポンサー予算を浪費し "reverted"
    // 誤表示になっていた (P1-H)。
    checkAuthorizationUsed: readAuthorizationUsed,
    checkRateLimit,
    checkGasBudget,
    refundGasBudget,
    claimIdempotency,
    recordRelayHash,
    releaseIdempotency,
  };
  let deps: RelayDeps;
  if (PROVIDER === 'self-host') {
    const io = supported ? selfHostIoFor(chainId) : null;
    const jpyc = jpycAddressFor(chainId);
    // collision/fatal 時に「この authorization が執行済か」を再確認し pending/fallback を判断 (P0/P1)。
    const isAuthorizationUsed =
      jpyc ? () => readAuthorizationUsed(chainId, jpyc, auth.from, auth.nonce) : undefined;
    deps = {
      ...common,
      submitSponsoredCall: (_c, target, data) =>
        submitSelfHost(io!, target, data, {
          maxGasCostWei: relayMaxGasCostWei(chainId),
          isAuthorizationUsed,
          lowBalanceWei: relayLowBalanceAlertWei(chainId),
          onLowBalance: (b) =>
            logger.warn('relay.relayer.balance_low', {
              chainId,
              balanceWei: b.toString(),
            }),
        }),
      pollTask: (taskId) => pollSelfHost(io!, taskId),
    };
  } else {
    deps = { ...common, submitSponsoredCall: gelatoSubmit, pollTask: gelatoPoll };
  }
  return relayJpycAuthorization(
    { chainId, auth, signature, rateLimitKeys },
    deps,
  );
}
