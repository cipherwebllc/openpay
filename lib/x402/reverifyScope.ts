// 毎時の再検証 (app/api/cron/reverify) が、本番 (mainnet) にしか無いものを見に行くか。
// - 自社商品: URL は OpenPay の本番の origin (https://open-pay.jp) に固定 (lib/x402/canonicalOrigin.ts)。
// - Japan Web3 Directory の掲載元: 第三者のサイト (日に 1 回)。
// テストネットのデプロイ (testnet.open-pay.jp のステージング・2026-12-11) の再検証が、本番の /api/paid/* と第三者のサイトへ
// 要求を出す波及を断つ。テストネットでは自社商品はカタログに出ず (X402_PAY_TO_ADDRESS を入れない)、本番の 402 は
// テストネットの facilitator と条件が合わないので、確かめる意味も無い。出品者の掲載の再検証は、どのネットワークでも今までどおり。
import { isMainnet } from '@/lib/env';

export const REVERIFY_MAINNET_TARGETS: boolean = isMainnet;
