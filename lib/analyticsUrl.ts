// Vercel Web Analytics と Speed Insights に送るページの URL から、クエリと「#」以降を落とす。
// どちらの script も、ページの URL を location.href のまま (クエリと # 以降を含めて) 送る (2026-12-02 に本番の
// /_vercel/insights/script.js と /_vercel/speed-insights/script.js で確認)。/pay と /checkout のクエリには受け取り先の
// アドレス (to)・金額 (amount)・メモ (memo)・商品名 (pname) などが、/agent の # 以降には一回限りの署名 (#proof=) が入るので、
// 送る前にここで落とす (公表はプライバシーポリシー 3-3 の Vercel の行)。集計はパス (requestPath) と route で行うので、
// クエリを落としても数は変わらない (utm_* もこのサイトでは使っていない)。
// リファラ (document.referrer) は beforeSend を通らないが、Analytics の script が送るのは location.host を含まない
// (= 別のサイトの) リファラだけで、/pay などクエリ付きの同じサイトのページから来たときは送らない。
// 計測の送信 (/_vercel/insights・/_vercel/speed-insights) は同じサイト宛てなので、ブラウザが付ける HTTP の Referer に
// ページの URL が載る。これは next.config.mjs の Referrer-Policy (strict-origin) で origin だけにしている。

/** URL からクエリと # 以降を落とした文字列。URL として読めないときは null (その event を送らない)。 */
export function stripAnalyticsUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    // 読めない URL をそのまま送ると、落とすはずのクエリが残りうる。送らない方に倒す (統計が 1 件欠けるだけ)。
    return null;
  }
}

/** Analytics と Speed Insights の beforeSend に渡す。url だけを差し替え、ほかの項目 (type・route 等) は変えない。 */
export function analyticsBeforeSend<E extends { url: string }>(event: E): E | null {
  const url = stripAnalyticsUrl(event.url);
  return url === null ? null : { ...event, url };
}
