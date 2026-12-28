/**
 * 押したボタンが処理の後に消える (再試行の成功・探して見つかった・最後のページ) とき、focus を body に落とさない。
 * 処理 (done) が終わって画面が替わった後に focus が落ちていたら、押したボタンが残っていればそこへ、無ければ target へ
 * 移す。利用者が待つ間に別の場所へ移していたら奪わない。
 */
export function keepFocus(done: Promise<unknown>, target: () => HTMLElement | null | undefined): void {
  const origin = document.activeElement;
  // query の結果は次の task でまとめて画面に出る。その後に見る。
  void done.finally(() => setTimeout(() => {
    if (document.activeElement && document.activeElement !== document.body) return;
    const button = origin instanceof HTMLButtonElement && origin.isConnected && !origin.disabled ? origin : null;
    (button ?? target())?.focus({ preventScroll: true });
  }, 0));
}
