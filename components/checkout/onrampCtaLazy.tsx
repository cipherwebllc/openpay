// 残高不足の案内に添える取引所のリンク。残高が足りないときだけ要るので First Load JS から外す。読めなくても支払いの可否と
// 「残高が不足しています」の案内は変わらないので、何も出さない。

import { safeDynamic } from '../safeDynamic';

export const OnrampCta = safeDynamic('OnrampCta', () => import('../OnrampCta').then((m) => m.OnrampCta));
