import type { Address } from 'viem';

// key の形 (resumeStore の keyString: `種類:送金元:宛先:account:受取人:額:利用料` を小文字化) だけを読む。resumeStore を import すると
// cross-chain の実装まで載るため。形のずれは tests/lib/resumePresence.test.ts が実物の保存で検出する。
const PREFIX = 'openpay.xchain.resume.';

/** この口座の、中断した別チェーン払い (CCTP・Gateway) の記録があるか。宛先・受取人・額は問わない。localStorage を読めなければ throw。 */
export function hasAnyResumeState(account: Address): boolean {
  return Object.keys(window.localStorage).some(
    (name) => name.startsWith(PREFIX) && name.slice(PREFIX.length).split(':')[3] === account.toLowerCase(),
  );
}
