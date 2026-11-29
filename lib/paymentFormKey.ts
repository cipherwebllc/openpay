import type { NativeTipParams, PayParams, TipParams } from '@/lib/url';

// /pay の PaymentDetails・チップの TipForm・NativeTipForm を作り直す key。考え方は /checkout の lib/checkoutFormKey.ts と同じで、
// URL から parse した支払いの中身から作る。同じ URL は必ず同じ key (parse は決定的) で、同じ URL のまま描き直すときは
// 作り直さない。中身が違えば違う key で、同じ画面のまま別の支払いの URL へ移ると画面ごと作り直す。
// 何の波及を断つか: mount が続いたまま URL の中身だけが変わると、前の支払いの memory の状態 (入力した金額・IP 制限で
// 保持した署名・署名の途中の試み・完了の表示) が次の支払いの画面に残り、前の支払いの payload を次の画面で送る・前の
// 支払いの成功を次の画面に出す道ができる。今は同じ画面のまま別の支払いへ移る導線 (Link・router) は無く、その導線が
// できたときに穴にしないための key。断つのは memory の持ち越しだけで、作り直した画面は読み直しと同じく storage の復旧の
// 記録を読む。
// /checkout の key と違い、object の key を並べ替えない (値を決まった順に並べるか、parse が返す決まった順の object を
// そのまま文字列にする)。params の値は文字列・数・真偽・配列・object だけで bigint を持たない。URL の会計の印 (`bk`) は
// parse した params に入らないので、key にも入らない。

// /pay: 送金の中身を決める値だけで作る (受取先・token・chain・額・ガス代の負担・経路・分配・cross-chain の可否・期限)。
// 記録と表示だけの値 (店名・商品名・メモ・値引きの表示・税・管理番号・為替の表示) は入れない: 送金の中身を変えず、
// 支払いの途中でこれらが変わっても試みた時点の値で履歴・控えを書く、という今の動きを保つ (作り直すと、途中の試みの
// 控えが書かれない)。そのため、受取先・額などが同じで記録の値だけが違う 2 つの支払いは見分けない。
// client で作るので、First Load JS に足す code を小さくしている (並べ替えの関数を持ち込まない)。
export function payFormKey(params: PayParams): string {
  return JSON.stringify([
    params.to,
    params.token,
    params.chain,
    params.amount,
    params.gas,
    params.mode,
    params.split,
    params.crossChain,
    params.expiresAt,
  ]);
}

// チップ (/tip/[address]): parse した params 全体で作る。TipForm は金額の候補 (presets) などを mount のときの params から
// 初期化するので、表示の値だけが違う URL でも作り直す (@handle のページの ReceiveMethodPicker が token と chain で
// 作り直しているのと同じ理由)。
export function tipFormKey(params: TipParams | NativeTipParams): string {
  return JSON.stringify(params);
}
