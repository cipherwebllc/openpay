// ガスレスの 1 回の上限 (JPYC の整数)。サーバーの relay の上限 (lib/relay/relayProvider.ts の MAX_VALUE = env RELAY_MAX_JPYC・
// 空なら 5 万) の既定値の固定コピーで、既定値どうしの一致は tests/lib/orderLinkRelayLimit.test.ts が照合する。
// RELAY_MAX_JPYC はサーバーだけの値で画面は読まないので、env で上限を下げてもこの値は追随しない
// (下げる運用は想定しない・下げるならこの値も同時に直す・docs/ENV.md)。
// 依存の無いモジュールに置く: 決済QR の会計のカード (components/qr/QrAmountSection.tsx) が /create の初回の JS で読むので、
// 注文リンクの生成 (lib/orderLink.ts・遅延読み込み) を巻き込まない (2026-12-02・bundle の予算)。
// 使い先: 注文リンクの作成 (lib/orderLink.ts の ORDER_LINK_GASLESS_MAX_JPYC)・売上をほかのウォレットへ移す (lib/salesMoveForm.ts)・
// 決済QR の手数料の下の「0 円にする道」の 1 行 (受け付けられる額のときだけ出す)。
export const GASLESS_RELAY_MAX_JPYC = 50_000n;
