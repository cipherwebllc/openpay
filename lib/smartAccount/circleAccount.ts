// Circle Paymaster v0.8 (USDC ガスレス) の SmartAccount client builder + 送信
// orchestration。spike (scripts/spike-circle-paymaster.mjs、Arbitrum Sepolia 実機 GO)
// のレシピを本番コードに関数化したもの。
//
// 設計方針:
// - account は viem `toSimple7702SmartAccount` (EntryPoint v0.8)。委任先 impl は
//   viem 既定 = `0xe6Cae83…` = 現行 Pimlico Simple7702 impl と同一 (spike 実証)。
//   → 既に Pimlico 経路で委任済の EOA はそのまま使え、再委任 (= 7702 authorization)
//   不要。pristine EOA は useSmartAccount が手前で errorPristineNoBootstrap に倒すため
//   Circle 経路には到達しない (injected wallet は signAuthorization 非対応)。
// - bundler は Pimlico を共有 (v0.8 対応・spike 確認)。paymaster は Circle (USDC で
//   gas を顧客が支払う・当社徴収0)。
// - **provider/entryPointVersion を discriminant** に持つ CircleSmartAccountBundle を
//   返し、Pimlico (v0.7) bundle との discriminated union (AnySmartAccountBundle) を成す。
//   useBatchPayment は provider で exhaustive 分岐する (計画 C6)。
// - 署名は wagmi walletClient 経由 (permit=popup1、UserOp=popup2 の 2 署名)。
//
// ⚠️ 二重決済対策 (計画 C1) の durable pending store / 冪等 rebroadcast は本 module
//    では扱わない。本 module は「permit 署名」「UserOp の署名と broadcast」の素の building
//    block を提供し、FSM/idempotency は lib/smartAccount/circleSend.ts (useBatchPayment から
//    呼ぶ) が prepare→persist→broadcast に分解して使う。

import {
  createClient,
  http,
  type Address,
  type Hex,
  type HttpTransportConfig,
  type PublicClient,
} from 'viem';
import {
  createBundlerClient,
  entryPoint08Address,
  formatUserOperationRequest,
  getUserOperationHash,
} from 'viem/account-abstraction';
import { to7702SimpleSmartAccount } from 'permissionless/accounts';
import {
  CIRCLE_MIN_POSTOP_GAS,
  requireCirclePaymasterAddress,
} from '@/lib/circlePaymaster';
import {
  assertCirclePaymasterDeployed,
  assertPermitDomain,
  buildPermitTypedData,
  encodeCirclePaymasterData,
  normalizePermitSignature,
  readPermitDomain,
  readPermitNonce,
} from '@/lib/circlePermit';
import { pimlicoUrl } from '@/lib/pimlico';
import { assertGasCeiling } from '@/lib/gasCeiling';
import {
  bundlerErrorText,
  classifyBroadcastError,
  findRpcRequestError,
  mentionsNonceOrMempool,
  readBundlerOpStatus,
  type BroadcastFailureKind,
  type BundlerOpStatus,
} from '@/lib/smartAccount/pimlicoSend';
import type { SmartAccountBundle } from '@/lib/smartAccount/simpleAccount';
import type { ConnectedWalletClient } from '@/lib/smartAccount/simpleAccount';
import type { TokenDeployment } from '@/lib/tokens';
import { assertBuiltFor } from '@/lib/accountDetection';

// permissionless の 7702 SimpleAccount (EntryPoint v0.8 固定・walletClient owner 可、
// 委任先 impl は viem 既定の 0xe6Cae83 = 現行 Pimlico simple-7702 と同一)。viem の
// toSimple7702SmartAccount は LocalAccount 専用で injected wallet を受けられないため、
// 既存 simpleAccount.ts と同じ permissionless 経路を使う。
export type CircleSmartAccount = Awaited<
  ReturnType<typeof to7702SimpleSmartAccount>
>;
export type CircleBundlerClient = ReturnType<typeof createBundlerClient>;

export type CircleSmartAccountBundle = {
  provider: 'circle';
  entryPointVersion: '0.8';
  account: CircleSmartAccount;
  bundlerClient: CircleBundlerClient;
  chainId: number;
  deployment: TokenDeployment;
  // Circle Paymaster v0.8 アドレス (allowlist SoT 由来・permit spender)。
  paymasterAddress: Address;
};

/** Pimlico(v0.7) と Circle(v0.8) を provider で判別する discriminated union。
 * useSmartAccount の戻り値型 (chunk 3 で wiring)。 */
export type AnySmartAccountBundle = SmartAccountBundle | CircleSmartAccountBundle;

export type BatchCall = { to: Address; data: Hex; value?: bigint };

/** Circle Paymaster v0.8 経路の bundle を構築。allowlist のアドレスに contract code
 * が在ることを検証してから返す (C3 runtime guard)。 */
export async function buildCircleSmartAccountClient(args: {
  walletClient: ConnectedWalletClient;
  publicClient: PublicClient;
  chainId: number;
  // 支払う口座 (useAccount の address)。組み立てた account がこの口座のものかを確かめる。
  account: Address;
  deployment: TokenDeployment;
}): Promise<CircleSmartAccountBundle> {
  const { walletClient, publicClient, chainId, deployment } = args;
  if (deployment.symbol !== 'usdc') {
    throw new Error(
      `buildCircleSmartAccountClient: Circle Paymaster は USDC 専用 (got ${deployment.symbol})`,
    );
  }
  const paymasterAddress = requireCirclePaymasterAddress(chainId);
  // permit spender になる前に allowlist アドレスが実コントラクトであることを確認。
  await assertCirclePaymasterDeployed(publicClient, chainId);

  const account = await to7702SimpleSmartAccount({
    client: publicClient,
    owner: walletClient,
  });
  assertBuiltFor(account.address, args.account);

  const bundlerClient = createBundlerClient({
    account,
    client: publicClient,
    transport: http(pimlicoUrl(chainId)),
  });

  return {
    provider: 'circle',
    entryPointVersion: '0.8',
    account,
    bundlerClient,
    chainId,
    deployment,
    paymasterAddress,
  };
}

/** USDC permit に署名し (popup1)、paymasterData を組む。domain drift を事前検証して
 * permit revert を切り分ける (spike finding)。deadline=MAX 固定。 */
export async function signUsdcPermit(args: {
  publicClient: PublicClient;
  walletClient: ConnectedWalletClient;
  bundle: CircleSmartAccountBundle;
  owner: Address;
  permitAmount: bigint;
  // RPC の読み取り (domain・permit の nonce) が済み、ウォレットへ署名を求める直前に呼ぶ (任意)。投げると、署名を求めずに
  // その error で終わる。呼び出し側 (circleSend.ts の executeCirclePayment) が、画面を離れた試みの署名の要求を出さないために使う。
  beforeSign?: () => void;
}): Promise<{ permitSignature: Hex; paymasterData: Hex }> {
  const { publicClient, walletClient, bundle, owner, permitAmount } = args;
  const token = bundle.deployment.address;

  const domain = await readPermitDomain(publicClient, token);
  assertPermitDomain(domain, { chainId: bundle.chainId, token });
  const nonce = await readPermitNonce(publicClient, token, owner);

  const typedData = buildPermitTypedData({
    domain,
    owner,
    spender: bundle.paymasterAddress,
    value: permitAmount,
    nonce,
  });

  args.beforeSign?.();
  const raw = await walletClient.signTypedData({
    account: owner,
    domain: typedData.domain,
    types: typedData.types,
    primaryType: typedData.primaryType,
    message: typedData.message,
  });
  const permitSignature = normalizePermitSignature(raw);
  const paymasterData = encodeCirclePaymasterData({
    token,
    permitAmount,
    permitSignature,
  });
  return { permitSignature, paymasterData };
}

/** Pimlico の standard tier fee。Arbitrum 等は maxPriorityFeePerGas に下限が在るため
 * viem 既定の fee 推定では弾かれる (spike)。bundler の pimlico_getUserOperationGasPrice
 * を使う (本番 simpleAccount.ts も同 tier)。 */
export async function getCircleUserOpGasPrice(
  bundle: CircleSmartAccountBundle,
): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
  // pimlico_getUserOperationGasPrice は viem の RPC 型に無い Pimlico 拡張なので
  // request を緩く cast して呼ぶ。
  const request = bundle.bundlerClient.request as unknown as (args: {
    method: string;
    params: unknown[];
  }) => Promise<{ standard: { maxFeePerGas: Hex; maxPriorityFeePerGas: Hex } }>;
  const gp = await request({
    method: 'pimlico_getUserOperationGasPrice',
    params: [],
  });
  const maxFeePerGas = BigInt(gp.standard.maxFeePerGas);
  // P2 (Codex): 署名/送信に実際に使う gas price に ceiling を適用する。useBatchPayment の
  // Pimlico 分岐は assertGasCeiling するが circle 分岐はその手前で return するため、Circle の
  // 送信経路 (prepareAndSignCircleUserOp) が通る本関数で一元ガードする。送信時に gas がスパイクすると
  // 署名 op の maxFeePerGas を介して顧客 USDC が permit 上限 (実費×10) まで過大に pull されうるため、
  // ceiling 超過は GasCongestedError で送信前に弾く (ceiling 未設定 chain は pass-through)。
  assertGasCeiling(bundle.chainId, maxFeePerGas);
  return {
    maxFeePerGas,
    maxPriorityFeePerGas: BigInt(gp.standard.maxPriorityFeePerGas),
  };
}

// ===========================================================================
// 二重決済耐性 FSM 用の低レベル primitive (chunk 3c orchestrator が組合せる)
// ===========================================================================
//
// 送信を **prepare+sign** と **broadcast** に分解する。永続 (pending store) を両者の
// 間に挟み、broadcast は *常に* raw `eth_sendUserOperation` で「保存済の署名済 op」を
// そのまま送る。これにより:
//   - broadcast の前に署名済 op を耐久化できる (応答ロスト時に同一 op を rebroadcast)。
//   - viem の sendUserOperation は account 有りだと毎回 prepareUserOperation を再実行
//     (= gas 再見積→別 op→別 hash) してしまい冪等にならないため、broadcast には使わない。

/** RPC 形式 (hex) の署名済 UserOp。formatUserOperationRequest の出力で、そのまま
 * localStorage に保存でき、eth_sendUserOperation に渡せる。 */
export type SignedCircleUserOp = Record<string, unknown>;

/** prepare → sign(popup2) → hash。**broadcast はしない**。署名済 op (RPC hex 形式) と
 * userOpHash を返す。paymasterPostOpGasLimit は Circle 下限 (15000) を署名前に強制する
 * (prepareUserOperation の内部見積が下限割れしても、署名は floor 適用後の op に対して
 * 行うので AA33 revert を防げる)。 */
export async function prepareAndSignCircleUserOp(args: {
  bundle: CircleSmartAccountBundle;
  calls: BatchCall[];
  paymasterData: Hex;
  // 準備 (ガス価格・prepareUserOperation = ここで UserOperation の nonce が決まる) が済み、ウォレットへ署名を求める直前に呼ぶ
  // (任意)。投げると、署名を求めずにその error で終わる。使い方は signUsdcPermit の beforeSign と同じ。
  beforeSign?: () => void;
}): Promise<{ signedUserOp: SignedCircleUserOp; userOpHash: Hex }> {
  const { bundle, calls, paymasterData } = args;
  const { maxFeePerGas, maxPriorityFeePerGas } =
    await getCircleUserOpGasPrice(bundle);

  const prepared = await bundle.bundlerClient.prepareUserOperation({
    account: bundle.account,
    calls,
    paymaster: bundle.paymasterAddress,
    paymasterData,
    paymasterPostOpGasLimit: CIRCLE_MIN_POSTOP_GAS,
    maxFeePerGas,
    maxPriorityFeePerGas,
  });

  // prepareUserOperation 内部の gas 見積が postOp を下限割れさせても floor を強制。
  // 署名前に確定させるので signature は floor 適用後の op をカバーする。
  const postOp =
    (prepared.paymasterPostOpGasLimit ?? 0n) > CIRCLE_MIN_POSTOP_GAS
      ? prepared.paymasterPostOpGasLimit
      : CIRCLE_MIN_POSTOP_GAS;
  const floored = { ...prepared, paymasterPostOpGasLimit: postOp };

  args.beforeSign?.();
  const signature = await bundle.account.signUserOperation(floored);
  const signed = { ...floored, signature };

  const userOpHash = getUserOperationHash({
    chainId: bundle.chainId,
    entryPointAddress: entryPoint08Address,
    entryPointVersion: '0.8',
    userOperation: signed,
  });

  const signedUserOp = formatUserOperationRequest(signed) as SignedCircleUserOp;
  return { signedUserOp, userOpHash };
}

/** broadcast の失敗。kind が分類 (下の classifyCircleBroadcastError)。呼び出し側 (circleSend.ts) は name と kind で読む
 * (この class を持たない error = 分類の無い error は 'unknown' として扱う)。
 * message は元の error (viem) の文のまま。**送った request の本文 (署名済みの op) と URL を含む** ので、記録にも画面にも
 * 出さない。bundler の言い分は code と details で持つ。 */
export class CircleBroadcastError extends Error {
  readonly kind: BroadcastFailureKind;
  /** bundler が返した JSON-RPC の error の code (JSON-RPC の error でないときは undefined)。 */
  readonly code: number | undefined;
  /** bundler が返した JSON-RPC の error の message (JSON-RPC の error でないときは undefined)。 */
  readonly details: string | undefined;
  constructor(args: {
    kind: BroadcastFailureKind;
    code: number | undefined;
    details: string | undefined;
    cause: unknown;
  }) {
    super(args.cause instanceof Error ? args.cause.message : String(args.cause), {
      cause: args.cause,
    });
    this.name = 'CircleBroadcastError';
    this.kind = args.kind;
    this.code = args.code;
    this.details = args.details;
  }
}

/**
 * Circle の経路の送信の失敗を分ける。分類の定義 (HTTP 2xx + ERC-4337 の検証の code の allowlist = 検証による確定的な拒否・
 * already-known = bundler がその op を持っている・それ以外は unknown) は Pimlico の経路のもの (pimlicoSend.ts の
 * classifyBroadcastError) を 1 つのまま使う (bundler は同じ Pimlico の endpoint)。そのうえで、検証の拒否でも bundler の文が
 * nonce・mempool などに触れているときは unknown に倒す (第 10 回レビュー PR-39 の S1。語の定義と理由は pimlicoSend.ts の
 * mentionsNonceOrMempool・Pimlico の経路の c2 と同じ 1 つ)。この経路の UserOperation の nonce は key が時刻由来で、試みごとに
 * 新しい (上の prepareAndSignCircleUserOp は nonce を渡さない)。
 * 見るのは bundler が返した文 (JSON-RPC の error の message と data = pimlicoSend.ts の bundlerErrorText) だけ。viem の error の
 * message は、送った request の本文 (署名済みの op = "nonce" という欄を必ず含む) を載せるので見ない。
 */
export function classifyCircleBroadcastError(
  error: unknown,
  httpStatus: number | undefined,
): { kind: BroadcastFailureKind; code: number | undefined; details: string | undefined } {
  const rpc = findRpcRequestError(error);
  const code = typeof rpc?.code === 'number' ? rpc.code : undefined;
  const details = typeof rpc?.details === 'string' ? rpc.details : undefined;
  const kind = classifyBroadcastError(error, httpStatus);
  if (kind !== 'validation-rejected') return { kind, code, details };
  return {
    kind: mentionsNonceOrMempool(bundlerErrorText(rpc)) ? 'unknown' : 'validation-rejected',
    code,
    details,
  };
}

/**
 * 送信の用意。bundle の bundler の transport と同じ URL・timeout で、送信のための http transport (再送なし・HTTP の status を
 * 受け取る) を作り、「署名済みの op をそのまま送る関数」を返す。**ここでは何も送らない・同期** (await が無い)。
 *
 * 用意と送信を分ける理由: 呼び出し側 (circleSend.ts) が、記録を submitting にする **前** に用意を済ませるため。transport を
 * 作れない (bundle の transport が URL を持たない = 設定の誤り) ときは、ここで viem の UrlRequiredError が同期で投げられる。
 * submitting の後に作ると、何も送っていないのに「送ったかもしれない」確認待ちになる。
 *
 * 返す関数: raw の eth_sendUserOperation を 1 回だけ送り (prepareUserOperation を通さないので、保存した op と 1 字も違わない
 * ものが届く)、bundler の返した hash を返す。失敗は CircleBroadcastError (分類つき) で投げる。HTTP の status を見る理由は
 * pimlicoSend.ts の broadcastPimlicoUserOp のコメント (viem は HTTP 5xx に載った JSON-RPC の error を、HTTP 200 のときと
 * 同じ error にする)。
 */
export function prepareCircleBroadcast(
  bundle: CircleSmartAccountBundle,
): (signedUserOp: SignedCircleUserOp) => Promise<Hex> {
  const { url, timeout, fetchOptions } = bundle.bundlerClient.transport as {
    url?: string;
    timeout?: number;
    fetchOptions?: HttpTransportConfig['fetchOptions'];
  };
  let httpStatus: number | undefined;
  const sender = createClient({
    transport: http(url, {
      retryCount: 0,
      timeout,
      fetchOptions,
      onFetchResponse: (response) => {
        httpStatus = response.status;
      },
    }),
  });
  const request = sender.request as unknown as (
    a: { method: string; params: unknown[] },
    o: { retryCount: number },
  ) => Promise<Hex>;
  return async (signedUserOp) => {
    try {
      return await request(
        {
          method: 'eth_sendUserOperation',
          params: [signedUserOp, entryPoint08Address],
        },
        { retryCount: 0 },
      );
    } catch (error) {
      throw new CircleBroadcastError({
        ...classifyCircleBroadcastError(error, httpStatus),
        cause: error,
      });
    }
  };
}

/**
 * bundler に、その op (userOpHash) の状態を 1 回聞く (`pimlico_getUserOperationStatus`・再送なし)。送信と同じ bundler の URL・
 * timeout (bundle の transport の既定 = 10 秒)。定義は Pimlico の経路と同じ 1 つ (pimlicoSend.ts の readBundlerOpStatus・
 * なぜ要るかと限界は pimlicoIntent.ts の冒頭の「閉じる前に bundler へ聞く」):
 * unknownToBundler が true になるのは bundler が not_found と答えたときだけで、読めなかったときは投げずに false で返す。
 * 呼ぶのは circleSend.ts の closeRejectedFirstSend だけ (最初の送信の検証拒否で記録を閉じる前)。
 */
export function readCircleUserOpStatus(
  bundle: CircleSmartAccountBundle,
  userOpHash: Hex,
): Promise<BundlerOpStatus> {
  return readBundlerOpStatus({
    transport: bundle.bundlerClient.transport as {
      url?: string;
      timeout?: number;
      fetchOptions?: HttpTransportConfig['fetchOptions'];
    },
    userOpHash,
  });
}

/** 保存済の署名済 op を **そのまま** broadcast する (raw eth_sendUserOperation・
 * retryCount 0)。prepareUserOperation を経由しないので同一 op が保証され、
 * ERC-4337 nonce により二重実行されない = **冪等 rebroadcast** に使える。
 * 用意 (prepareCircleBroadcast) と送信を続けて行う。失敗は CircleBroadcastError (分類つき)。 */
export async function broadcastCircleUserOp(args: {
  bundle: CircleSmartAccountBundle;
  signedUserOp: SignedCircleUserOp;
}): Promise<Hex> {
  return prepareCircleBroadcast(args.bundle)(args.signedUserOp);
}

/** receipt の待ち (waitForCircleReceipt) の timeout (ms)。viem の waitForUserOperationReceipt の既定 (120_000) と同じ値を、
 * 明示して渡す。circleSend.ts の時間の柵 (REJECTION_CLOSE_WINDOW_MS) は「ほかの試みは、この待ちが timeout するまで同じ op を
 * 送り直さない」ことを根拠にしていて、その上限がこの値の半分以下であることをテストで固定している。この値を縮めるときは、
 * 柵の上限も見直す。 */
export const CIRCLE_RECEIPT_TIMEOUT_MS = 120_000;

/** UserOp receipt を待つ。entryPoint=v0.8 / paymaster=Circle の確認は呼出側 (verifier)。 */
export async function waitForCircleReceipt(args: {
  bundle: CircleSmartAccountBundle;
  hash: Hex;
}) {
  return args.bundle.bundlerClient.waitForUserOperationReceipt({
    hash: args.hash,
    timeout: CIRCLE_RECEIPT_TIMEOUT_MS,
  });
}

export { entryPoint08Address };
