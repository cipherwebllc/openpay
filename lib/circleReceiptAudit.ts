// Circle Paymaster (USDC ガスレス) で確定した支払いの監査。hooks/useBatchPayment が、決済の実行時にだけ動的 import する
// (初回の JS に入れない)。receipt の照合の規則は lib/circleReceiptVerifier、ここはその結果の分類と記録だけ。
import type { Address, Hex, PublicClient } from 'viem';
import { entryPoint08Address } from '@/lib/smartAccount/circleAccount';
import { verifyCircleReceiptOnChain } from '@/lib/circleReceiptVerifier';
import type { CircleVerificationStatus } from '@/lib/paymentLog';
import { logger } from '@/lib/logger';

/** receipt から net USDC を再計算 (client-reported)。送った支払いの userOpHash・払った人の
 * アドレス・使っている paymaster を expected binding に使う。
 * best-effort: 何の波及を断つか: 照合の失敗 (RPC flake・binding 不一致) を、確定済みの決済に波及させない (throw しない・net は
 * undefined のまま)。サーバ側の再検証 writer は無く、ログには client 申告としてのみ記録する。 */
export async function auditCircleReceipt({
  publicClient,
  txHash,
  userOpHash,
  sender,
  paymaster,
  token,
}: {
  publicClient: PublicClient;
  txHash: Hex;
  userOpHash: Hex;
  sender: Address;
  paymaster: Address;
  token: Address;
}): Promise<{ circlePaymasterNetUsdc?: string; circleVerification: CircleVerificationStatus }> {
  try {
    const v = await verifyCircleReceiptOnChain({
      publicClient,
      txHash,
      expected: { userOpHash, sender, paymaster, token, entryPoint: entryPoint08Address },
    });
    if (v.status === 'verified') {
      return { circlePaymasterNetUsdc: v.netUsdc.toString(), circleVerification: 'client-reported' };
    }
    // 構造化 kind で分類 (reason 文字列の regex マッチに依存しない)。binding 不一致
    // (paymaster/sender) は permit spender = 信頼境界の破れ (想定外/悪意 paymaster が
    // 顧客 USDC を pull した RED FLAG) なので error、それ以外 (revert/no-charge/absent) は warn。
    const entry = { kind: v.kind, reason: v.reason, userOpHash, sender, paymaster };
    if (v.kind === 'binding-paymaster' || v.kind === 'binding-sender') {
      logger.error('circle.receipt.binding-violation', entry);
    } else {
      logger.warn('circle.receipt.unreconciled', entry);
    }
  } catch (error) {
    // receipt 取得失敗 (RPC flake) = binding 違反ではない。別 key で記録。
    logger.warn('circle.receipt.verify-failed', {
      userOpHash,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { circleVerification: 'unreconciled' };
}
