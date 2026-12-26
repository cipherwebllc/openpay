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

/** 親フォーム (PaymentForm / TipForm) が、遅延ロードの CrossChainHint より先に、この請求の宛先・受取人への中断した別チェーン払い
 *  (CCTP・Gateway) の記録があるかを同期で判定する。あれば、子が走査して報告するまで直接払いを閉じる。種類・送金元・額・中身は
 *  見ない (広めに当てても、子の報告までの数フレームを待つだけで済む)。 */
export function hasSavedResume(args: { account: string; destChainId: number; recipient: string }): boolean {
  if (typeof window === 'undefined') return false;
  const scope = `${args.destChainId}:${args.account}:${args.recipient}`.toLowerCase();
  try {
    return Object.keys(window.localStorage).some(
      (name) => name.startsWith(PREFIX) && name.slice(PREFIX.length).split(':').slice(2, 5).join(':') === scope,
    );
  } catch {
    // storage を読めない環境で「記録なし」と決めつけると、送金済みの請求を直接払いで二重に払える窓が
    // 開く。判定できないときは子の走査報告を待つ側に倒す (待つのは子のロードと 1 回の走査だけ)。
    return true;
  }
}
