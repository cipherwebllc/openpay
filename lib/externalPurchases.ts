// /transparency 「9. 外部からの実購入 (オンチェーン記録)」の単一情報源。
// 出典 = 受取ウォレット宛の ERC-20 着金 (Base: 2026-12-01 までは Alchemy asset transfers・12-02 以降は公開 RPC の
// eth_getLogs・最終集計は EXTERNAL_PURCHASES_AS_OF)。
// 掟: 自社・関係者ウォレット (FIRST_PARTY_WALLETS) の動作確認決済は載せない (8. 実績の数え方と同じ)。
// 週次更新で末尾に追記する (日付昇順)。金額は表示価格の実払い額。商品名は精算記録 (KV) が要るので載せない。
// 一部はインデクサー (x402scan / x402 List 等) の検証購入の可能性があるが、第三者が実 USDC を払い
// 精算された事実に変わりはないので区別しない (推測を書かない)。

import firstPartyWallets from './firstPartyWallets.json';

export type ExternalPurchase = {
  readonly chain: 'base';
  /** UTC 日付 (ブロックタイムスタンプ)。 */
  readonly date: string;
  /** 表示価格どおりの実払い額 (USDC)。 */
  readonly amount: string;
  readonly asset: 'USDC';
  /** 買い手ウォレット (checksum)。表示は先頭 6 桁 + 末尾 4 桁に短縮する。 */
  readonly payer: string;
  /** settle tx hash (Basescan で検証可能)。 */
  readonly tx: string;
};

/** 自社・関係者ウォレット (小文字)。本体は lib/firstPartyWallets.json (ops script と共有)。ここに載る payer は EXTERNAL_PURCHASES に入れてはいけない (テストで固定)。 */
export const FIRST_PARTY_WALLETS: readonly string[] = firstPartyWallets.map(({ address }) => address);

/** 集計時点 (週次更新で進める)。 */
export const EXTERNAL_PURCHASES_AS_OF = '2026-12-26';

export const EXTERNAL_PURCHASES: readonly ExternalPurchase[] = [
  { chain: 'base', date: '2026-07-19', amount: '0.01', asset: 'USDC', payer: '0x7e571e959cc7c75ccdd2eac24f8775ea2eaa2f09', tx: '0xdea66bfcd77d7c439774b344b64b5750b111b71a3fb23eaee6c24a6947eeed53' },
  { chain: 'base', date: '2026-07-20', amount: '0.01', asset: 'USDC', payer: '0x7e571e959cc7c75ccdd2eac24f8775ea2eaa2f09', tx: '0x5deb902b5a0687731156f8af96589d9d5942d1b90237910c55761b02add50e70' },
  { chain: 'base', date: '2026-07-21', amount: '0.01', asset: 'USDC', payer: '0x7e571e959cc7c75ccdd2eac24f8775ea2eaa2f09', tx: '0x99368e59f491e4e715578a693cefdc2b61235604c506b692bad008e561b17d3e' },
  { chain: 'base', date: '2026-07-22', amount: '0.01', asset: 'USDC', payer: '0x7e571e959cc7c75ccdd2eac24f8775ea2eaa2f09', tx: '0xe19618bd3a4ac7371ffa911276b5459f1bd8adf982dc0ac53ba1c6fa728a74e7' },
  { chain: 'base', date: '2026-07-23', amount: '0.01', asset: 'USDC', payer: '0x7e571e959cc7c75ccdd2eac24f8775ea2eaa2f09', tx: '0xa016f5310bf3d85711ff92de3c9ab68e12f8a9bc1bd902ef301fcb6a5db0d1d6' },
  { chain: 'base', date: '2026-07-25', amount: '0.01', asset: 'USDC', payer: '0x7e571e959cc7c75ccdd2eac24f8775ea2eaa2f09', tx: '0x8205d19b163c45cbad88906eb7fa53175b08934ee181ef0b55d72f355ea53f4c' },
  { chain: 'base', date: '2026-07-26', amount: '0.01', asset: 'USDC', payer: '0x7e571e959cc7c75ccdd2eac24f8775ea2eaa2f09', tx: '0x6c2a958cb690acbe8d26672916d29ca29e433a887cf62a8b2577f11b71523f1d' },
  { chain: 'base', date: '2026-07-29', amount: '0.01', asset: 'USDC', payer: '0xb83e6924ff53d2a7ef33a3e6906617f9f03f3808', tx: '0x4d9591f58899a88c99ae8576344a59d21dcf08d7e3ec52a12165e401656d6e4f' },
  { chain: 'base', date: '2026-07-30', amount: '0.01', asset: 'USDC', payer: '0xcd513d2e063177caa937d70b4d87603a9a4946a9', tx: '0x3fa561d63e65a9b63629a8062b7e201618e5096f783ace8e7e8e2f70768f5245' },
  { chain: 'base', date: '2026-08-02', amount: '0.01', asset: 'USDC', payer: '0x6292da4f70d194e0a857eb3772185ae4feaedef1', tx: '0x9447e1c521744c65a9368972dfaf318deb3687c8d805b79026742e46529e66f0' },
  { chain: 'base', date: '2026-08-03', amount: '0.01', asset: 'USDC', payer: '0x3d09e5b237a82bea77bdc01fbc2a28fec8cb7e00', tx: '0x2ceb989ae5405b26760e6496cb795d2c35d7859fab92c2dea301d6397dffea69' },
  { chain: 'base', date: '2026-08-17', amount: '0.01', asset: 'USDC', payer: '0x54e163e9b8edda194d83f46add921bfa5fc5f4e0', tx: '0xe117702d839f278f02c856586f5fa5445d4cb301e63799c2eaee085baaf9d38d' },
  { chain: 'base', date: '2026-08-18', amount: '0.01', asset: 'USDC', payer: '0x843b544bf5f0aa6cbf13e94563874878c98cc4a7', tx: '0x54581417c874f14a52cb8cd15366dd8fe6722c555859e59a38f4da8d5da796d0' },
  { chain: 'base', date: '2026-08-23', amount: '0.01', asset: 'USDC', payer: '0xc59e74ed6386b2a12d892fff2509a6965a0498dc', tx: '0xfd7b1d145d187ea1e9232e057da3d1000ecfa38171f5392c4f9b0c9f40cf68ac' },
  { chain: 'base', date: '2026-08-26', amount: '0.01', asset: 'USDC', payer: '0xc59e74ed6386b2a12d892fff2509a6965a0498dc', tx: '0xb931b201c088ebc7fafaa56b8f4c16d5c203f71e21db183ce5b76c7fa331e001' },
  { chain: 'base', date: '2026-08-26', amount: '0.006', asset: 'USDC', payer: '0xc59e74ed6386b2a12d892fff2509a6965a0498dc', tx: '0x3e1648447a886ff5a9de1cc5069374bc91c31a1d07dfc57e25ecc9eca32c073a' },
  { chain: 'base', date: '2026-08-30', amount: '0.01', asset: 'USDC', payer: '0xc533bf5268a2f64adde58dce380651f70aa92d7a', tx: '0xf479892bf4877038448afaf0230c7fa345fefb04dbe484c29c90d80fc37fefd3' },
  { chain: 'base', date: '2026-09-04', amount: '0.01', asset: 'USDC', payer: '0x6777e11fb0a7917b8110b7dab9188aa3f6d23986', tx: '0x30fd7ea5e743e820bf73fdf32543e2865162e498f78f1460c3ae97d4f189a8ba' },
  { chain: 'base', date: '2026-09-04', amount: '0.006', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0xc99eefefbe9f46fbcb5ebc8ea1bf371675c345cbfc08063110231d4aae92cf34' },
  { chain: 'base', date: '2026-09-08', amount: '0.01', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0x853992261cdb710da57510f7afe0d391d8f54d9e09c5faab41fbc24bbee0e526' },
  { chain: 'base', date: '2026-09-12', amount: '0.001', asset: 'USDC', payer: '0x902dcf34e53695bdea2ffb354b1a2e58bd598256', tx: '0x3e77f30ec69ed13161e81fd5691eab5d95a8e177b786eb945b87cb274d4b1aac' },
  { chain: 'base', date: '2026-09-14', amount: '0.01', asset: 'USDC', payer: '0xe3badbd4f38214b9eae528a1a5398f6678f63fb3', tx: '0x735592436cec0230f4834c5f686b64b760bb28c9551075601a20344b05cedf9b' },
  { chain: 'base', date: '2026-09-14', amount: '0.001', asset: 'USDC', payer: '0xe3badbd4f38214b9eae528a1a5398f6678f63fb3', tx: '0xa42f6a9f9b6280e743210f903c6f5bb25c8d9cf60d78187c4822473db9a79c95' },
  { chain: 'base', date: '2026-09-17', amount: '0.001', asset: 'USDC', payer: '0x7dd81398fac7de0bf843bfd874cbea68face17d2', tx: '0xb8f649f27b88c736971e02c43189f2dd85fcfeace648af697f0b677657b9adc3' },
  { chain: 'base', date: '2026-09-27', amount: '0.01', asset: 'USDC', payer: '0xec2abd3eda89bed90124736e317e847d5fb6d034', tx: '0x6b33f40f51725debeb914a74cdcd0cede4b1a930016fe6df6f95f991aa03a4f6' },
  { chain: 'base', date: '2026-09-28', amount: '0.001', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0xd8508a7abe83c93f1e09eeea3a5d2327d67afa27089df20f5c100a6ad32cdb7f' },
  { chain: 'base', date: '2026-09-28', amount: '0.006', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0xe3dd52f3cc24b70c0c754568a798b5a4b1a46bc8034db03d99982c27c4d11e49' },
  { chain: 'base', date: '2026-09-28', amount: '0.01', asset: 'USDC', payer: '0xec2abd3eda89bed90124736e317e847d5fb6d034', tx: '0x69a160d1a9fcf3c9ef6a80c79b674dfa5a6a8599e1855137ecc6c116012470b4' },
  { chain: 'base', date: '2026-09-28', amount: '0.01', asset: 'USDC', payer: '0xec2abd3eda89bed90124736e317e847d5fb6d034', tx: '0x471cd681c9d623f6d480ebe0c6cea559efdee358faf5394733fc6df7b434f7e0' },
  { chain: 'base', date: '2026-09-29', amount: '0.01', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0x5a1dc7fe2feae80b738a5599fe2863bfe933aa1612dbadd0854a0e8a56206e7f' },
  { chain: 'base', date: '2026-09-29', amount: '0.01', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0xd18f500c421064a9c1df7d06ee2f9e4faee3d5ad5c53370d38d83e91a9f84245' },
  { chain: 'base', date: '2026-09-30', amount: '0.01', asset: 'USDC', payer: '0xec2abd3eda89bed90124736e317e847d5fb6d034', tx: '0xa50068349f4beae13b7ec52213b9bac1a2b8257f7cef4036b84565445a0e64d9' },
  { chain: 'base', date: '2026-10-02', amount: '0.01', asset: 'USDC', payer: '0x4c29ec4f680ca88d0019edbfe3a8ff5c80499494', tx: '0xf4b2f7091d992d8e09053508873cc4bcdb92249711b235ea09d8cbb5023a460d' },
  { chain: 'base', date: '2026-10-03', amount: '0.01', asset: 'USDC', payer: '0xec2abd3eda89bed90124736e317e847d5fb6d034', tx: '0xc5b4c45e3348db51fabe6721e19bc78bb87f78bf6480758a686422b92a013673' },
  { chain: 'base', date: '2026-10-04', amount: '0.01', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0xc32aff70687abd99c1748837a6d0a634d118c2426cfcd2187ce658a461886745' },
  { chain: 'base', date: '2026-10-04', amount: '0.001', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0x4106356300ab1932d16e2f65360d439df97b0a4b8ad4f64f048f8a747d11a11a' },
  { chain: 'base', date: '2026-10-05', amount: '0.01', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0xf14dd68d5fe6c1c79f947a21b9c52218b5f0a9ef9f8d0cdd8db66923a968f61c' },
  { chain: 'base', date: '2026-10-05', amount: '0.01', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0x1a91a8a03c943b064a721e2fe7490cd65575ec33f8a99960e63e6e955a9f6285' },
  { chain: 'base', date: '2026-10-06', amount: '0.001', asset: 'USDC', payer: '0x54e163e9b8edda194d83f46add921bfa5fc5f4e0', tx: '0xe9f8f0dd5b988ead6d2103500907b16df7ee7c0ed81d79e297e1cfadfc8268e9' },
  { chain: 'base', date: '2026-10-08', amount: '0.01', asset: 'USDC', payer: '0x6a0b784cf4e3f79e0bca889e35a1b3aa1dc24518', tx: '0x06bb33601e7fb998a787f0ccdb70fd2f9ec89003f2637f56f83f9b012e932e25' },
  { chain: 'base', date: '2026-10-08', amount: '0.01', asset: 'USDC', payer: '0x6a0b784cf4e3f79e0bca889e35a1b3aa1dc24518', tx: '0xc68d704a4ef86ebe77eff8981e80d01a1c98f9eac5cea4cc419fae44ee168def' },
  { chain: 'base', date: '2026-10-08', amount: '0.001', asset: 'USDC', payer: '0x6a0b784cf4e3f79e0bca889e35a1b3aa1dc24518', tx: '0xb9ceff40a5be6cca051a9a74ce82d5487c060504e23723c1d0528aab148cf2c6' },
  { chain: 'base', date: '2026-10-08', amount: '0.01', asset: 'USDC', payer: '0x6a0b784cf4e3f79e0bca889e35a1b3aa1dc24518', tx: '0xaf8adbe6759d9ba69dd8f86411b9a68bd2719d78fe516167b5c372121a99eab8' },
  { chain: 'base', date: '2026-10-08', amount: '0.001', asset: 'USDC', payer: '0x0ffab3cea2221070abfb6deb76206946d5e0daaf', tx: '0xe8dd94e633714250788bf8bc82a7c40cf3af319e94b0bf49834718924330b9d7' },
  { chain: 'base', date: '2026-10-09', amount: '0.01', asset: 'USDC', payer: '0xec2abd3eda89bed90124736e317e847d5fb6d034', tx: '0xba4d27edd6d4ecd0c8d664083c13698a385173c7ea04cd8d26fb9a89493f48e7' },
  { chain: 'base', date: '2026-10-09', amount: '0.006', asset: 'USDC', payer: '0xec2abd3eda89bed90124736e317e847d5fb6d034', tx: '0xe70bba8a7c92f8ce1c692d8f5ffd8b597b4e3d2be9d50724813d5a0fd76a4ce6' },
  { chain: 'base', date: '2026-10-09', amount: '0.001', asset: 'USDC', payer: '0xec2abd3eda89bed90124736e317e847d5fb6d034', tx: '0xb77bd78a953b09c25725db651fcd178c8bdea5f9e5af533c849379c9b5a3fdce' },
  { chain: 'base', date: '2026-10-10', amount: '0.001', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0x41c58c9b8013387ae2d77ee5bf35f48dee146ec33bfd74e2aab093d176e79e10' },
  { chain: 'base', date: '2026-10-11', amount: '0.01', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0xe163ea32f324cc70036661d3130963cc30c893826e1877ac05430f3e3fd868b5' },
  { chain: 'base', date: '2026-10-11', amount: '0.01', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0x8475c1fa095f1954d50535ec802199080bd274c36736767e80f2936ba3b22fed' },
  { chain: 'base', date: '2026-10-12', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0x53909fbe44ba748be2e7b3623ef8df07e0449baaab126b9d3f1cc3cb7770854d' },
  { chain: 'base', date: '2026-10-14', amount: '0.001', asset: 'USDC', payer: '0xa1d1c0cf717402ff3651aa4873ccf96410b01978', tx: '0x1e8f652c2b954678b4063c1dcec01bb0f5ce949f7842d75b9bcabcc5aceac204' },
  { chain: 'base', date: '2026-10-16', amount: '0.001', asset: 'USDC', payer: '0x7e6abf81352b2115fd939b5dd2c568993339dc60', tx: '0x187c3385cfc7fec266c0a764c65388599589e6df37d3f9cecabf3021b9794488' },
  { chain: 'base', date: '2026-10-17', amount: '0.01', asset: 'USDC', payer: '0xcc09c1131c53013f386b0ceaf9319d94f8c540d8', tx: '0x1ef5608dee4939df123b4ce3afc10c0f9064530f380f63d37613d8a4d9228143' },
  { chain: 'base', date: '2026-10-19', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0x4a7f0d794e49bdd5a46a8796904be6f5a0e91215ca33fe34b4b48d32ff96b651' },
  { chain: 'base', date: '2026-10-19', amount: '0.006', asset: 'USDC', payer: '0x54e163e9b8edda194d83f46add921bfa5fc5f4e0', tx: '0x72d504ddb73d25c4ba13b24beed7cb2dc0d6c4becc57a1aeb3f604d7cda804f8' },
  { chain: 'base', date: '2026-10-19', amount: '0.01', asset: 'USDC', payer: '0x54e163e9b8edda194d83f46add921bfa5fc5f4e0', tx: '0x8e50fcd2f51f607f6d0ca71c634c9ddd2f06b98aa5dffcd8da7426c0e3648b9d' },
  { chain: 'base', date: '2026-10-19', amount: '0.01', asset: 'USDC', payer: '0x54e163e9b8edda194d83f46add921bfa5fc5f4e0', tx: '0x9ba4f1e1219695f9c330ad8fc6504f17e02f50ad596d29fe0b733f400657fbfc' },
  { chain: 'base', date: '2026-10-19', amount: '0.01', asset: 'USDC', payer: '0x54e163e9b8edda194d83f46add921bfa5fc5f4e0', tx: '0xe2ba67c4c3a668b1053c7903614222dfc83b2efc5ae3a99ab26af44fead81777' },
  { chain: 'base', date: '2026-10-19', amount: '0.01', asset: 'USDC', payer: '0xcb4cf336349504e167c26d5c8b9238e12d70bbb8', tx: '0x854488bbc2c19a2dc1d7d1d5388d85348d2f3670ddb14fd9476e4b4a36230fd6' },
  { chain: 'base', date: '2026-10-20', amount: '0.02', asset: 'USDC', payer: '0xc9c7b38c0942914fc8ea12063bc92dcd3b581670', tx: '0x331f6cbb608f4568d570feb4539e21dff2a382339080e4762d9d36f142b5a093' },
  { chain: 'base', date: '2026-10-21', amount: '0.01', asset: 'USDC', payer: '0x171d8021b98c53dcbb3c9c30cbbbeb1b01850fca', tx: '0x429df74c72f6353581039003df4360272c3da68b3e1d0de3142ab914db72ca8e' },
  { chain: 'base', date: '2026-10-22', amount: '0.001', asset: 'USDC', payer: '0x7722dfae6bbed2fd02dc07455c2f5bf14be25e4a', tx: '0xc9cd14c0dc09c3aa532db43ad957fa610abe391018dad3c6e740d42bb546a52a' },
  { chain: 'base', date: '2026-10-22', amount: '0.001', asset: 'USDC', payer: '0x3ed93a7b87832f04a91137cacb273d39295e430e', tx: '0xc1290bed788e144e429c455cf0d4f52142fd3662c2b0b5fc94f07aa5c295e48f' },
  { chain: 'base', date: '2026-10-23', amount: '0.006', asset: 'USDC', payer: '0x7722dfae6bbed2fd02dc07455c2f5bf14be25e4a', tx: '0x7b6a4e4591ac6458fa68e692f856d23120d051177ec1687d7b47ff147bdb79f5' },
  { chain: 'base', date: '2026-10-25', amount: '0.001', asset: 'USDC', payer: '0x2465a48f1e44ef60a986257e0b7c6f90e0a8a1b1', tx: '0x7fd88f4faca6ad7ec872a5db333e4edd4f3213e5f091c9b78862ae242b7f395f' },
  { chain: 'base', date: '2026-10-26', amount: '0.02', asset: 'USDC', payer: '0x7722dfae6bbed2fd02dc07455c2f5bf14be25e4a', tx: '0x4ac04f06c5aa5d6498f252b8613d48cdb648775c08a44f73c95e276f75cab697' },
  { chain: 'base', date: '2026-10-26', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xf79992f0b65552d509311880f0e13bdb8fa6111f905961c3b39cf95b4b1f630a' },
  { chain: 'base', date: '2026-10-26', amount: '0.001', asset: 'USDC', payer: '0xb83be19a6f16bb7643ecd015afbe14d8a35375cc', tx: '0x9fad2f739f2b2634572ac0e61ec05d5dc162a5169cdf43ed7a4e18ebcd165e37' },
  { chain: 'base', date: '2026-10-27', amount: '0.01', asset: 'USDC', payer: '0x6031551fc1fe26710fe4b20316d5dc91d9d6c2d1', tx: '0x18957f73b9a6870c11f48e339e777896858f78ce583ca75df1f20e9295c6604a' },
  { chain: 'base', date: '2026-10-29', amount: '0.001', asset: 'USDC', payer: '0xa1d1c0cf717402ff3651aa4873ccf96410b01978', tx: '0xeaa59f103396f5446ab6d31e0de4ec7bd6ae56d01a87702cd16027001cba2357' },
  { chain: 'base', date: '2026-11-01', amount: '0.01', asset: 'USDC', payer: '0x5a5329b7806de49cf584f499561767ee51baf357', tx: '0x5e93b256c963e2e7884b592a4b2a6e24da359def6831cb04f6f5c2b5164a635b' },
  { chain: 'base', date: '2026-11-02', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xf0f96b9c2fec3869d64875debb51555965cd79b434a63e8f4321dfd32acc169c' },
  { chain: 'base', date: '2026-11-02', amount: '0.002', asset: 'USDC', payer: '0x9a1066feec0822996875a28a3d4e058175af6c92', tx: '0xd58b4e3bd908760569e6ae762d55c5e5bb839a8a18db054771445dbf8f30ca6f' },
  { chain: 'base', date: '2026-11-02', amount: '0.006', asset: 'USDC', payer: '0x9a1066feec0822996875a28a3d4e058175af6c92', tx: '0xefccc98cdb9d06e6fcfd5d5897602e2d50bbb7af94b44fe73c284f8e677de7e6' },
  { chain: 'base', date: '2026-11-03', amount: '0.01', asset: 'USDC', payer: '0x3ed93a7b87832f04a91137cacb273d39295e430e', tx: '0x6dca5b76d0a8f4dd397a880bb3299126533ad5f3f6a0286007ea2c42521cfa38' },
  { chain: 'base', date: '2026-11-09', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xa863cd08953899e24526b8234b70cf24a8314044547b71248fc2e00ee6342c61' },
  { chain: 'base', date: '2026-11-11', amount: '0.001', asset: 'USDC', payer: '0x82cef1cdc34d65cf690235dc24e823a6585a6f86', tx: '0x91e9488aa9c43f387b137269c8ce090c6069d2fdf214b71676740fbb47269331' },
  { chain: 'base', date: '2026-11-11', amount: '0.001', asset: 'USDC', payer: '0x82cef1cdc34d65cf690235dc24e823a6585a6f86', tx: '0x32666985119b63d9f3f5074f48b7f6daf7736b1c671c4f28885cfae7475a0ce4' },
  { chain: 'base', date: '2026-11-11', amount: '0.001', asset: 'USDC', payer: '0x82cef1cdc34d65cf690235dc24e823a6585a6f86', tx: '0xa712aaf423bf16ae43c5a0e400c73388a77a72ed5c38d64975dbe3b7f7df2f94' },
  { chain: 'base', date: '2026-11-14', amount: '0.001', asset: 'USDC', payer: '0xa1d1c0cf717402ff3651aa4873ccf96410b01978', tx: '0xbc7c3d4da8f7f693a76855fdffa8a0dd5fc59b0c65aa57ec24c58abadd4c0729' },
  { chain: 'base', date: '2026-11-16', amount: '0.001', asset: 'USDC', payer: '0x82cef1cdc34d65cf690235dc24e823a6585a6f86', tx: '0xb22266bc7905eb47eda0cbb638c78242a240c40529ef62f597c453cf982bb29e' },
  { chain: 'base', date: '2026-11-16', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xe58a7cd8c8dcd50df9624984f511f619cb80e3f600dc0d480c40962fde0bab12' },
  { chain: 'base', date: '2026-11-16', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xec7f3e2da196c413afc5c2f9c164e982bf2dd9bdfb5fb4bb3fab8fad806a370b' },
  { chain: 'base', date: '2026-11-16', amount: '0.01', asset: 'USDC', payer: '0x82cef1cdc34d65cf690235dc24e823a6585a6f86', tx: '0xfe21fd474aed7fe575d7b9aaf4c9cb2ab91786dfa6403c297b0b5c188df8d731' },
  { chain: 'base', date: '2026-11-19', amount: '0.001', asset: 'USDC', payer: '0xfc8a53ccffb051afcb9c7aa8656894988b5b58b9', tx: '0x539cff3a9f3c49e1dcc9a86149d9d44146367c3760e35c5eaf9f9be260f093f6' },
  { chain: 'base', date: '2026-11-21', amount: '0.01', asset: 'USDC', payer: '0xaa34bd941511cc82a19878e2efbe0bd7077e1db3', tx: '0xea21c74469b53d54734daaccb535a1905093074be0cef5c4dc4fbe103e97262f' },
  { chain: 'base', date: '2026-11-21', amount: '0.01', asset: 'USDC', payer: '0xaa34bd941511cc82a19878e2efbe0bd7077e1db3', tx: '0x59506b9668282b8feb672c4899f0ede0e7c419407cef93afeba2242bcfa037be' },
  { chain: 'base', date: '2026-11-21', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0xf1c90e8bcbb46383baf13a283460138c53a8e0cb73c2915bc833f3ded367f229' },
  { chain: 'base', date: '2026-11-21', amount: '0.01', asset: 'USDC', payer: '0x73cc9400bd9f086d7427d3421d79195a68bb1ea4', tx: '0x840c00e82f8623e2fa7980bc047b8768b08a7358ede4951a2226c1fdf05b7a22' },
  { chain: 'base', date: '2026-11-22', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x4d0b6ce3da67ab38256d7076a88cef6f78ddf01e5d5fbe39ff0eb66db1b01d6e' },
  { chain: 'base', date: '2026-11-22', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0xccda2e4015aa5e9c7a2434ed278f270800cc79c6cd4f642a80723e120c01cd3d' },
  { chain: 'base', date: '2026-11-22', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0xa04701fe852c9c1ae7b2ea0100f0d7e68a00015b0fccc2e18b30ce3a8eb635b4' },
  { chain: 'base', date: '2026-11-22', amount: '0.01', asset: 'USDC', payer: '0x73cc9400bd9f086d7427d3421d79195a68bb1ea4', tx: '0xc88f3638840952cda5ddee936c892669ad97a7e5b6b7f896ab1a1cc742d611bb' },
  { chain: 'base', date: '2026-11-22', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x1f23041a0264b47ff6edc52cfb9d0fe3fc576d55bcb8e791e27dada780e0d937' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0xd47812957b9af2f3dc71b8cdf5e954f5f43b6d90499825ff525e5e09596437e1' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x73cc9400bd9f086d7427d3421d79195a68bb1ea4', tx: '0xd8c021403d9ad47ff44e9260a39bf1e8dd33c60028286726fdd2d0f531db10fd' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x9a63c8aa910d0e618648c08267864d4032f59a57795fdf788e879ef198f4d6ca' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x276177ac686ca02c4c702e3e91dd2d8030622d8d0749b0b102c57f949fc088bb' },
  { chain: 'base', date: '2026-11-23', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xa9b17ad88428316283f88e0a50d8bbe0f524b044c1f801fc97fdc4890ab27948' },
  { chain: 'base', date: '2026-11-23', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0x63ca067cf2f20db66b3efd77b0a9d824837ad842af7dd3f2fd561143b49b0ba9' },
  { chain: 'base', date: '2026-11-23', amount: '0.001', asset: 'USDC', payer: '0x82cef1cdc34d65cf690235dc24e823a6585a6f86', tx: '0xa6307c24f211a5f94320338e1e128ae2c9343bd2dc8b430fbf27d59718140ed3' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x1c73a6f7bc0d9d941c71514bc7c3194974f9bfe731fc75ee16c248449746bc9f' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x7bc498bd500bd98f576571be97930da0d62035815d88436bd52497dafb40e530' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x8361f9968d8d29e07a88f8610a60d50c08839562c37f82ae7facfadfb7a75b5b' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0xd270ea31c2fc4670fe45c51b1d733ad35c64717f0b66888ecca42bd4e1c88db4' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x262a9b4f5be1ac63d2d7e55e07158ecf471cab155efb6a008ea32aee39320ebd' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0xbe1e960a2b14754668ab0768840cf578cda10d7d494a4d9375a0ec66747e97e5' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0xf98b04efc5f826d9b383a26de5a6893793fdf35c94f2edaf1a0b1b438809ff30' },
  { chain: 'base', date: '2026-11-23', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x8be9d183ccb81a645d705b2026af1a7077db1e7d6fe20cb8b496e4ebb671b2cf' },
  { chain: 'base', date: '2026-11-24', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0xae98dcf6cac6bb353f6218414f5be091041228c901d1cddeb2a88f0864a202a5' },
  { chain: 'base', date: '2026-11-24', amount: '0.01', asset: 'USDC', payer: '0x73cc9400bd9f086d7427d3421d79195a68bb1ea4', tx: '0x619cd2690a98f4db575e6739d5f565ff7e5859bee30fe407755619f7ee55d2ae' },
  { chain: 'base', date: '2026-11-24', amount: '0.01', asset: 'USDC', payer: '0x35fe83e85f949b7235595a76782296c6c9c3c030', tx: '0x0dafdcebf723b4bcd238cd5ba9d305fc663f2ceea76e8882f2c18709013e6852' },
  { chain: 'base', date: '2026-11-24', amount: '0.01', asset: 'USDC', payer: '0xaa34bd941511cc82a19878e2efbe0bd7077e1db3', tx: '0xe665c9c657b039aae49fe753731c4847c57545b63cfe9ab1ad356af78e896d1f' },
  { chain: 'base', date: '2026-11-24', amount: '0.01', asset: 'USDC', payer: '0xaa34bd941511cc82a19878e2efbe0bd7077e1db3', tx: '0x9da2334dbb6a75cd9f26468ce1917a1461044696255e21244b78d1f58f2970c7' },
  { chain: 'base', date: '2026-11-24', amount: '0.01', asset: 'USDC', payer: '0x73cc9400bd9f086d7427d3421d79195a68bb1ea4', tx: '0x6f48301ecf2cc05e2681317501b8b00fa5d97d34271cfd8d23c7e1fac8422201' },
  { chain: 'base', date: '2026-11-24', amount: '0.01', asset: 'USDC', payer: '0x35fe83e85f949b7235595a76782296c6c9c3c030', tx: '0x61a738d644f8ca2369c33784f8b66b5ed294483386f07db9be1d7e5de73693ef' },
  { chain: 'base', date: '2026-11-27', amount: '0.01', asset: 'USDC', payer: '0x79f896ff38691931fc2494610c106ad755e6f758', tx: '0x50682909c9b3a466011c04f61e981c905e6a10bb1d787e5f88eae2cf58558c31' },
  { chain: 'base', date: '2026-11-30', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0x0daada0849c46ca314e142fd3e390851303055ba118082032859a507651ee643' },
  { chain: 'base', date: '2026-11-30', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xb7d61f1ffd7d89c3b51c2f0322624530249a691672c36e8a7617c4a4137953f0' },
  { chain: 'base', date: '2026-12-02', amount: '0.001', asset: 'USDC', payer: '0xeda6e1203f26d0e68a0d57c10317ae03a093d776', tx: '0x555e2430c78275e037875173f999308ba49d10f5ddf07ee6cbb55c3dda493c37' },
  { chain: 'base', date: '2026-12-02', amount: '0.001', asset: 'USDC', payer: '0x679ecda12e6a1f9fbe16dd91f73c43b86a1f54b2', tx: '0x02b77f39d10fc4d823a0273530b41a601e25cef1ed4b71394d2b86ee65430f85' },
  { chain: 'base', date: '2026-12-03', amount: '0.001', asset: 'USDC', payer: '0x7722dfae6bbed2fd02dc07455c2f5bf14be25e4a', tx: '0x82871825acbb61b5aa1d875829f8ba95c98c63ce00125e01fb5881e74b2b04da' },
  { chain: 'base', date: '2026-12-04', amount: '0.01', asset: 'USDC', payer: '0x3ed93a7b87832f04a91137cacb273d39295e430e', tx: '0x096641b813d9ff5fe35b861cb184aad535405b2719e8e176313676af02069f36' },
  { chain: 'base', date: '2026-12-07', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0x5f8b8ad726ff879811d8f7f96ed87595f94ac14279531477f4d262c068668b3b' },
  { chain: 'base', date: '2026-12-07', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xb780c7d583a4a64fbb2f0ea497fb116817381e1820ed2fe67aeee76f0f43c483' },
  { chain: 'base', date: '2026-12-08', amount: '0.001', asset: 'USDC', payer: '0xeda6e1203f26d0e68a0d57c10317ae03a093d776', tx: '0x6e3c615e34750abba03deb35231667119b54119d33599f4ade1fefc8dcb5ceee' },
  { chain: 'base', date: '2026-12-08', amount: '0.001', asset: 'USDC', payer: '0xa1d1c0cf717402ff3651aa4873ccf96410b01978', tx: '0x8540988856948dd9f1bbced41549758ba82edd15ed20d34bf932382985934b10' },
  { chain: 'base', date: '2026-12-11', amount: '0.001', asset: 'USDC', payer: '0x54e163e9b8edda194d83f46add921bfa5fc5f4e0', tx: '0xf5e8d7bf2fe9f6af9a9475af714fff5734b9c6bdc6f00f27858544244983cf74' },
  { chain: 'base', date: '2026-12-14', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0x249ae22508e960c2fd41673f4cf7605803ddd70cdd20bcfef7a0dfb79c6acd1c' },
  { chain: 'base', date: '2026-12-14', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xfdee2517026782e030d63285546e3b99b08a001a5b8c3a7a327d243d0be83e55' },
  { chain: 'base', date: '2026-12-15', amount: '0.01', asset: 'USDC', payer: '0x34f8878ae60edd48f0d6ce500654c407b7d6dd53', tx: '0x8863247f11589e83090beb59e430843bd5398bc05f0f8f720c95c09e15465bbd' },
  { chain: 'base', date: '2026-12-15', amount: '0.01', asset: 'USDC', payer: '0x8ec901f7e2710163387d70950f680f1ea2269d15', tx: '0x3bec3bd768f4712b86b47ca2f31612702b1a84925bb7dfcf1c64427e7d5dcd80' },
  { chain: 'base', date: '2026-12-17', amount: '0.01', asset: 'USDC', payer: '0x0db528ad7fb80b3fdbcf0a1a64a267dd7a99c0e0', tx: '0xcca574e104c68a38cf6b1ce9434d03d00088cc4010f89a415069ae091e2f9ecc' },
  { chain: 'base', date: '2026-12-18', amount: '0.01', asset: 'USDC', payer: '0xeda6e1203f26d0e68a0d57c10317ae03a093d776', tx: '0xe22e001d53fe7ac37244dbf1568c5ce011376cfd52fab1f9f975af7314e1f6c8' },
  { chain: 'base', date: '2026-12-18', amount: '0.01', asset: 'USDC', payer: '0xeda6e1203f26d0e68a0d57c10317ae03a093d776', tx: '0x6ebd9caaee2c2db9ee38bb2fc218e3a7876f3f3c59a1d72d28372c4c9ff8884c' },
  { chain: 'base', date: '2026-12-21', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0xad49f540a21ed98f19726634f0cae88df96922c46421fc47862bff6daafa8386' },
  { chain: 'base', date: '2026-12-21', amount: '0.001', asset: 'USDC', payer: '0x9d42eba8868cfd38a50ba615ee0cf903f1bbece9', tx: '0x7e2db36ceb69c23a7c2698338d8719af10a39f9e078189c400992818a4127c62' },
  { chain: 'base', date: '2026-12-22', amount: '0.01', asset: 'USDC', payer: '0xf2c957d8e2ae36f3f88eb5e0a347135535ef0f4b', tx: '0x1e8caa956ff327cdafd2aab3294270e6a0d9a9d8830c83a9c5e50b47be1dd81e' },
];

export function externalPurchaseSummary(rows: readonly ExternalPurchase[] = EXTERNAL_PURCHASES): {
  buyers: number; settlements: number; first: string | null; last: string | null;
} {
  const buyers = new Set(rows.map((r) => r.payer.toLowerCase())).size;
  const dates = rows.map((r) => r.date).sort();
  return { buyers, settlements: rows.length, first: dates[0] ?? null, last: dates[dates.length - 1] ?? null };
}

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function basescanTxUrl(tx: string): string {
  return `https://basescan.org/tx/${tx}`;
}
