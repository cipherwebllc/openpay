// Pimlico 残高チェック (scripts/check-pimlico-balance.mjs) の出力の見出し。
// 本番設定の検証 (scripts/verify-production-config.mjs) は Actions のログにこの見出しがあるかで「実際に残高を読んだ」と
// 判定する。以前は両方に文字列を書いていたため、見出しを変えた #599 以降、検証が毎回 fail し続けた (2026-09-28 発覚)。
// 依存ゼロ: 検証の workflow は npm ci をしない (viem を読む check-pimlico-balance.mjs は import できない)。
export const PIMLICO_BALANCE_HEADER = 'Pimlico EntryPoint deposit 残高:';

// 文の中の URL (http / https で始まり、次の空白の手前まで) を伏せる。RPC の失敗の文 (viem の error.message) には
// 呼び先の URL がそのまま入り (`URL: https://…/v2/<API キー>`)、RPC の URL は path・query・ホスト名に API キーを持つことがある。
// 出力の行き先は Actions のログ (公開リポでは誰でも読める) と通知の webhook (Slack / Discord) なので、どの部分が鍵かを
// 見分けずに URL ごと伏せる (どのチェーンの失敗かは行の見出しで分かる)。
// 引用符や括弧では止めない: URL の path・query にはそれらの文字も入れられるので、止めると後ろの鍵が残る。URL に続く
// 閉じの引用符・句読点も一緒に伏せられるが、伏せすぎは害が無い。
// 仕様: 鍵を残さないことを優先して、空白までを伏せる (URL の後ろに空白なしで続く文も `[URL]` に含まれる)。
export function redactUrls(text) {
  return String(text).replace(/https?:\/\/\S+/gi, '[URL]');
}
