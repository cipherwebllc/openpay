// 運営からの一斉告知 (お知らせ) の単一 source of truth (SOT)。
//
// 設計方針は lib/explore.ts と同型: コンテンツ (本ファイルの配列) と UI シャーシ
// (components/NewsList 等) / i18n namespace (messages の News) を分離する。
// 各 item の title/body は ja/en を本ファイルに同梱し、i18n namespace には入れない
// (explore.ts の description と同方針)。
//
// 未読状態 (どこまで既読か) は lib/newsRead.ts + hooks/useNewsRead.ts が localStorage
// で持つ。サーバ DB / ログインは不要。
//
// 文面の誠実性: pricing 項目は lib/legal.ts の開示 (施行日 2026-06-13・JPYC ガスレスは
// 決済1件ごとの利用料 = 当面 約2 JPYC・2026 年 7 月利用分から決済額の 1%・最低 2 JPYC・
// 決済は店舗負担固定でお客様は表示額のみ／チップはガス相当額をお客様(チッパー)負担で 1% 非適用・
// モバイル注文を除く通常決済 (2026-10-07 からレジを含む)/受け取り自体/USDC 経路は無料) と矛盾させない。確定でないことを断定で書かない。
// 過去のお知らせは黙って書き換えず「置き換え済み」注記で更新する。
//
// 書き方 (2026-11-05 user 確定): 本文は 3 文以内にし、細かいことは link 先 (ガイド等) に任せる。
// 2026-11-06 以降の日付の item は tests/lib/news.test.ts が ja の文の数を検査する (それより前は書き換えない)。
// 利用者に見える機能を merge したら「お知らせ：要／不要」を決め、要ならここと lib/newsIndex.ts に文案を足す (CLAUDE.md)。

import { OPENPAY_LINE_URL } from '@/lib/officialLinks';

export type NewsCategory = 'feature' | 'pricing' | 'notice'; // 新機能 / 料金 / お知らせ

export type NewsItem = {
  /** 安定 ID (kebab-case)。未読判定キーに使う。重複禁止。 */
  id: string;
  /** 公開日 'YYYY-MM-DD' (表示 & ソートに使う)。 */
  date: string;
  category: NewsCategory;
  /** 見出し (locale で出し分け)。 */
  title: { ja: string; en: string };
  /** 本文 3 文以内 (プレーンテキスト・改行は \n)。2026-11-06 以降の item はテストで検査する。 */
  body: { ja: string; en: string };
  /** 任意: 詳細への内部/外部リンク。href が '/' 始まりなら内部 (locale prefix 補完)。 */
  link?: { href: string; labelJa: string; labelEn: string };
};

// date 降順 (新しい順) で宣言する。sortedNews() が降順を保証するため宣言順自体は
// 表示順を強制しないが、可読性のため宣言時点でも新しい順に並べる。
export const NEWS_ITEMS: readonly NewsItem[] = [
  {
    // 2026-12-30 user 承認の文案。#1376 (openpay-x402-sdk 0.16.0 と貼り付け用コード) のお知らせ。npm の公開を確かめてから出す。
    id: 'x402-sdk-settle-outcome-2026-12-30',
    date: '2026-12-30',
    category: 'notice',
    title: {
      ja: 'API の販売に使う SDK と貼り付け用コードを、新しくしました',
      en: 'We updated the SDK and the paste-in code for selling APIs',
    },
    body: {
      ja: 'AI ストアで API を売っている方へのお知らせです。決済の結果がすぐに分からなかったとき、買い手に払い直しを求めず、先に支払いを確かめるよう伝える形に変えました。openpay-x402-sdk は 0.16.0 に更新し、コードを貼り付けて使っている方は、AI ストアの自分の出品にある「スニペット」からコピーし直してください。',
      en: 'This is for sellers who offer an API in the AI store. When the outcome of a payment is not known right away, the buyer is now told to check the payment first instead of being asked to pay again. Update openpay-x402-sdk to 0.16.0, or, if you pasted our code, copy it again from “Snippet” on your listing in the AI store.',
    },
    link: { href: '/discovery', labelJa: 'AI ストアを開く', labelEn: 'Open the AI store' },
  },
  {
    // 2026-12-06 user 承認の文案 (「文言 OK」)。「サイトに貼るカード」(出品の画面の商品一覧・販売中の商品ごと)。dwebxr.xyz/arts.html に貼り、
    // スマホと PC の表示と、押すと新しいタブで商品ページが開くことを確かめた範囲だけを書く。
    id: 'store-embed-card-2026-12-06',
    date: '2026-12-06',
    category: 'feature',
    title: {
      ja: 'Store の商品を、自分のサイトにカードで載せられるようになりました',
      en: 'You can now show your Store products on your own website as cards',
    },
    body: {
      ja: '出品の画面の商品一覧で、販売中の商品の「サイトに貼るカード」から、画像・商品名・価格の入ったカードの HTML をコピーできます。ご自分のサイトの HTML に貼ると、押した人に新しいタブで商品ページが開きます。カードの内容はコピーした時点のものなので、価格・商品名・画像を変えたら貼り替え、販売を止めたらカードも外してください。',
      en: 'In the product list on the seller screen, “Card for your site” on a product on sale lets you copy the HTML of a card with the image, title and price. Paste it into your own website’s HTML, and the product page opens in a new tab when someone presses it. The card shows the product as it was when you copied it, so if you change the price, title or image, replace the card, and if you stop selling, remove it.',
    },
    link: { href: '/create?tab=profile', labelJa: '出品の画面を開く', labelEn: 'Open the seller screen' },
  },
  {
    id: 'saify-wallet-2026-12-04',
    date: '2026-12-04',
    category: 'feature',
    title: {
      ja: '「ウォレットを選ぶ」に Saify を加えました',
      en: 'Saify added to “Choosing a wallet”',
    },
    body: {
      ja: 'スマホのアプリのウォレット Saify を、ガイドの「ウォレットを選ぶ」に加えました。お店の QR は Saify のアプリでも読み取れ、Polygon の JPYC のガス代不要の支払いで使えることを確かめました。また、UPBOND Wallet から「売上をほかのウォレットへ移す」で売上を移せることも確かめたので、お店の受け取り用の案内に戻しました。',
      en: 'We added Saify, a wallet app for your phone, to “Choosing a wallet” in the guide. You can also scan the shop’s QR with the Saify app, and we have confirmed that it works for JPYC payments with no gas fee on Polygon. We have also confirmed that you can move sales out of UPBOND Wallet with “Move sales to another wallet”, so we have put that pointer back in the section on receiving payments at your shop.',
    },
    link: { href: '/guide/wallet', labelJa: 'ウォレットの選び方を見る', labelEn: 'See how to choose a wallet' },
  },
  {
    // 2026-12-04 user 承認の文案 (「文言とお知らせ OK」・販売者情報の「氏名・住所・電話番号は表示せず、請求があれば開示する」)。
    id: 'store-seller-identity-on-request-2026-12-04',
    date: '2026-12-04',
    category: 'feature',
    title: {
      ja: 'デジタル商品の販売者情報で、氏名・住所・電話番号を請求があれば開示する形を選べるようにしました',
      en: 'Digital product sellers can now choose to disclose their name, address and phone number on request',
    },
    body: {
      ja: 'デジタル商品の販売者情報で「氏名・住所・電話番号は表示せず、請求があれば開示する」を選べるようにしました。選ぶと、販売者情報のページには表示名と、購入前でも請求でき、販売者が遅滞なく提供する旨が表示されます。この形では実名を登録する必要はなく、請求には出品者が直接お応えします。',
      en: 'In the seller information for digital products, you can now choose “Don\'t show my name, address and phone number; disclose them on request”. Your seller page then shows your display name and states that buyers can request these details, including before they buy, and that the seller will provide them without delay. In this form you do not need to register your real name, and sellers answer requests directly.',
    },
    link: { href: '/guide/store', labelJa: '販売ガイドを見る', labelEn: 'Read the selling guide' },
  },
  {
    // 2026-12-02 user 承認の文案 (「お知らせも OK」・施行日 12/2 のプライバシーポリシーの改定・計測に送る URL と店舗側の計測)。
    id: 'privacy-analytics-2026-12-02',
    date: '2026-12-02',
    category: 'notice',
    title: {
      ja: 'アクセス解析について、プライバシーポリシーを改定しました',
      en: 'We have updated our Privacy Policy on analytics',
    },
    body: {
      ja: 'Vercel のアクセス解析に送るページの URL から、クエリと「#」以降 (支払いのリンクの受け取り先や金額など) を除くようにしました。あわせて、作成画面で QR を表示したことや入金を確認したことなどを、ウォレットアドレス・金額・取引ハッシュを含めずに、機能の利用状況として計測するようにしました。これらと AI エージェントのページでの操作の計測を、プライバシーポリシー 1 と 3-3 に書きました。',
      en: 'We now remove the query and the part after "#" (such as the recipient and amount of a payment link) from the page URL sent to Vercel’s analytics. We also now measure feature usage, such as showing a QR code or confirming a payment on the create page, without including wallet addresses, amounts or transaction hashes. We described these, together with the measurement of actions on the AI agent page, in Sections 1 and 3-3 of our Privacy Policy.',
    },
    link: { href: '/privacy', labelJa: 'プライバシーポリシーを見る', labelEn: 'See the Privacy Policy' },
  },
  {
    // 2026-12-01 user 承認の文案 (チップのリンクの handle= で、プロフのアバターを丸に出す)。
    id: 'tip-profile-avatar-2026-12-01',
    date: '2026-12-01',
    category: 'feature',
    title: {
      ja: 'チップのリンクに、プロフのアバターを出せるようになりました',
      en: 'Tip links can now show your profile avatar',
    },
    body: {
      ja: 'チップのリンクや埋め込みを作る画面で @handle を入れると、チップのページの丸に、そのプロフのアバターが出ます。プロフのチップの受取先が、リンクの受取先と同じときだけ出ます。これまでに作ったリンクと埋め込みは、そのまま変わりません。',
      en: 'Enter your @handle when you create a tip link or embed, and the tip page shows that profile’s avatar in the circle. It appears only when the profile’s tip recipient is the same as the link’s recipient. Links and embeds you have already created are unchanged.',
    },
    link: { href: '/create?tab=tip', labelJa: 'チップのリンクを作る', labelEn: 'Create a tip link' },
  },
  {
    // 2026-11-30 user 承認の文案 (施行日 12/1 のプライバシーポリシーの改定・外部の監査 M-05)。
    id: 'privacy-agent-listing-2026-12-01',
    date: '2026-12-01',
    category: 'notice',
    title: {
      ja: 'AI エージェント検索の掲載について、プライバシーポリシーを改定しました',
      en: 'We have updated our Privacy Policy on AI agent search listings',
    },
    body: {
      ja: '運営が AI エージェント検索からお店の掲載を外すことがあること、そのときに保持する記録と、それを消すときを、プライバシーポリシー 3-2 に書き足しました。あわせて、掲載をやめてから検索に表示されなくなるまでの目安を、実際に合わせて最大 90 秒ほどに直しました。',
      en: 'We added to Section 3-2 of our Privacy Policy that OpenPay may remove a shop’s listing from AI agent search, what records we keep when we do, and when we delete them. We also corrected the time it takes for a listing to disappear from search after a shop stops listing to about 90 seconds at most, to match how it actually works.',
    },
    link: { href: '/privacy', labelJa: 'プライバシーポリシーを見る', labelEn: 'See the Privacy Policy' },
  },
  {
    // 2026-11-25 user 承認の文案。3 文目は偽の「OpenPay」アカウントへの注意 (なりすまし対策)。
    id: 'line-official-account-2026-11-25',
    date: '2026-11-25',
    category: 'notice',
    title: {
      ja: 'LINE 公式アカウントで、お問い合わせと導入の相談を受け付けています',
      en: 'You can now contact us and ask about getting started on LINE',
    },
    body: {
      ja: 'OpenPay の LINE 公式アカウントを開設しました。お店で使えるかどうかや使い方など、友だち追加してトークでお気軽にご相談ください。OpenPay から秘密鍵や復元フレーズをお聞きすることはありません。',
      en: 'We have opened an OpenPay LINE Official Account. Add us as a friend and message us about anything, such as whether OpenPay fits your shop or how to use it. OpenPay will never ask for your private key or recovery phrase.',
    },
    link: { href: OPENPAY_LINE_URL, labelJa: 'LINE で友だち追加する', labelEn: 'Add us on LINE' },
  },
  {
    id: 'order-link-site-button-2026-11-20',
    date: '2026-11-20',
    category: 'feature',
    title: {
      ja: '注文リンクのボタンを、自分のサイトに置けるようになりました',
      en: 'You can now put an order link button on your own website',
    },
    body: {
      ja: '「何度でも使える」注文リンクを作ると、「サイトにボタンを設置」から、WordPress 用の URL や「JPYCで支払う」ボタンの HTML をコピーできます。お客様がボタンを押すと、商品と合計の入った支払いの画面が開きます。価格や送料を変えたら、リンクを作り直して、ボタンのリンク先も替えてください。',
      en: 'When you create a “Reusable” order link, “Add a button to your site” lets you copy a URL for WordPress or the HTML of a “Pay with JPYC” button. When a customer presses the button, the payment screen opens with the items and the total. If you change a price or the shipping fee, create the link again and update the button’s link too.',
    },
    link: { href: '/guide/order-link', labelJa: '注文リンクのガイドを見る', labelEn: 'See the order link guide' },
  },
  {
    id: 'image-upload-2026-11-20',
    date: '2026-11-20',
    category: 'feature',
    title: {
      ja: '画像を、ファイルからアップロードできるようになりました',
      en: 'You can now upload images from a file',
    },
    body: {
      ja: '商品・プロフィール・店舗・レジの画像の欄で「画像を選ぶ」を押すと、画像をそのままアップロードできます（ウォレットでのサインインが必要です）。アップロードした画像は、マイページの「アップロードした画像」で確かめて、使っていないものを消せます。これまでどおり、URL を貼って設定することもできます。',
      en: 'Press “Choose image” in an image field for a product, profile, shop or register item to upload the image directly (you need to sign in with your wallet). You can review the images you uploaded under “Uploaded images” on My Page and delete the ones you no longer use. You can still set an image by pasting its URL, as before.',
    },
    link: { href: '/guide/image-url', labelJa: '画像の設定のガイドを見る', labelEn: 'See the image setup guide' },
  },
  {
    id: 'shop-history-standard-2026-11-19',
    date: '2026-11-19',
    category: 'feature',
    title: {
      ja: 'お店の QR の通常決済も、取引履歴に出るようになりました',
      en: 'Standard payments to your shop’s QR now show up in your history',
    },
    body: {
      ja: 'お客様が決済QR・レジを、Polygon のガス代を自分で払う通常決済で払った入金も、QR を出していた端末の取引履歴に載るようになりました。ガス代不要の QR から通常決済に切り替えた支払いも対象です。くわしくは『取引履歴と会計 CSV』のガイドへ。',
      en: 'When a customer pays your Payment QR or Register with a standard payment on Polygon, paying the gas fee themselves, the payment now appears in the history of the device that showed the QR. This also covers payments switched to a standard payment from a no-gas-fee QR. See the “History & accounting CSV” guide for details.',
    },
    link: { href: '/guide/history', labelJa: '取引履歴のガイドを見る', labelEn: 'See the transaction history guide' },
  },
  {
    id: 'shop-history-sales-2026-11-18',
    date: '2026-11-18',
    category: 'feature',
    title: {
      ja: 'お客様が払った売上が、お店の取引履歴に残るようになりました',
      en: 'Sales your customers pay now stay in your shop’s transaction history',
    },
    body: {
      ja: 'お客様がお店の QR を JPYC のガス代不要の払い方で払ったとき、お店がガス代を肩代わりして送ったとき、モバイルオーダーの受注が、お店の取引履歴・集計・会計 CSV に残るようになりました。レジの QR では、会計の明細と税額も入ります。履歴に出ない払い方もあるので、ガイドで確かめてください。',
      en: 'When a customer pays your shop’s QR in JPYC with the no-gas-fee method, when a payment is sent with the store paying gas, and for mobile orders you receive, the sale now stays in your shop’s transaction history, summary and accounting CSV. For Register QRs, the bill’s line items and tax are included too. Some payment methods do not show up in the history, so check the guide.',
    },
    link: { href: '/guide/history', labelJa: '取引履歴のガイドを見る', labelEn: 'See the transaction history guide' },
  },
  {
    id: 'accounting-accounts-2026-11-16',
    date: '2026-11-16',
    category: 'feature',
    title: {
      ja: '会計CSVの勘定科目を変えられるようになりました',
      en: 'You can now change the account titles in the accounting CSV',
    },
    body: {
      ja: '取引履歴の会計CSVで、勘定科目を、お使いの会計ソフトに登録している名前に変えられるようになりました (freee 形式は売上の科目・弥生とマネーフォワードの形式は借方と貸方)。履歴ページの「勘定科目」の欄で設定し、この端末に保存されます。変えなければ、今までと同じ「売掛金」「売上高」で書き出します。',
      en: 'In the accounting CSV on the History page, you can now change the account titles to the names registered in your accounting software (the sales account for the freee format; the debit and credit accounts for the Yayoi and Money Forward formats). Set them in the “Account titles” section on the History page; they are saved on this device. If you change nothing, the CSV is exported with the same 売掛金 and 売上高 as before.',
    },
    link: { href: '/history', labelJa: '取引履歴を開く', labelEn: 'Open History' },
  },
  {
    id: 'sales-move-2026-11-07',
    date: '2026-11-07',
    category: 'feature',
    title: {
      ja: '「売上をほかのウォレットへ移す」ができるようになりました',
      en: 'You can now “Move sales to another wallet”',
    },
    body: {
      ja: 'ウォレットに POL (ガス代) が無くても、Polygon の JPYC を、ご自分の別のウォレットへ移せるようになりました (「受け取る」ページの「受け取った通貨を換金」の中)。利用料は送金 1 回につき 2 JPYC で、移す額に上乗せされ、送り先には指定した額がそのまま届きます。届く JPYC の送り元は OpenPay の中継のしくみになるため、JPYC EX の償還の送り先や取引所の入金アドレスへは直接送らず、いったんご自分のウォレットへ移してください。',
      en: 'Even with no POL (gas) in your wallet, you can now move JPYC on Polygon to another wallet of your own (under “Off-ramp received tokens” on the Receive page). The fee is 2 JPYC per transfer, added on top of the amount moved, and the destination receives the amount you specify in full. The JPYC arrives from OpenPay’s relay mechanism, so do not send it directly to a JPYC EX redemption address or an exchange deposit address; move it to your own wallet first.',
    },
    link: { href: '/create', labelJa: '受け取るページを開く', labelEn: 'Open the Receive page' },
  },
  {
    id: 'upbond-wallet-2026-11-06',
    date: '2026-11-06',
    category: 'feature',
    title: {
      ja: '「ウォレットを選ぶ」に UPBOND Wallet を加えました',
      en: 'UPBOND Wallet added to “Choosing a wallet”',
    },
    body: {
      ja: 'アプリを入れずにブラウザで使える UPBOND Wallet を、ガイドの「ウォレットを選ぶ」に加えました。お店の受け取り用に手軽で、Polygon の JPYC のガス代不要の支払いでも使えることを確かめました。決済QR とレジの受取欄が空のときは、「ウォレットをお持ちでない方へ」から案内を開けます。\n※ 2026-11-07 の確認では、UPBOND Wallet でガス代不要の支払いの署名が通らなくなっていましたが、2026-12-04 の確認では再び払えました。',
      en: 'We added UPBOND Wallet, which runs in your browser with no app to install, to “Choosing a wallet” in the guide. It is an easy option for receiving payments at your shop, and we have also confirmed that it works for JPYC payments with no gas fee on Polygon. When the receiving wallet field in Payment QR or Register is empty, “Don\'t have a wallet yet?” opens the guide.\n※ In our check on 2026-11-07, signing JPYC payments with no gas fee stopped going through in UPBOND Wallet, but in our check on 2026-12-04 it worked again.',
    },
    link: { href: '/guide/wallet#store-wallet', labelJa: 'ウォレットの選び方を見る', labelEn: 'See how to choose a wallet' },
  },
  {
    id: 'order-link-2026-11-04',
    date: '2026-11-04',
    category: 'feature',
    title: {
      ja: '「注文リンク」で、DM や SNS で受けた注文を JPYC で受け取れます',
      en: 'Take JPYC for orders you get by DM or on social media with “Order link”',
    },
    body: {
      ja: '「注文リンク」タブで、商品と合計の入った支払いリンクを作れます。LINE や DM、メールで送るか、SNS やサイトに置きます。お客様は自分のウォレットから JPYC で払い、売上は受取ウォレットへ直接届きます。氏名や住所は OpenPay に送られません。\n注文ごとに送る「この注文だけ」のリンクと、SNS に置ける「何度でも使える」リンクがあります。値引き、消費税とインボイス登録番号、2 つ以上の受取チェーンにも対応しています。お客様は払った後、完了画面から確認の署名つきでお店に知らせます (お金は動きません)。お店は「入金を確かめる」で確かめてから発送します。\n利用料は、ガス代不要の支払いで決済額の 1%・最低 2 JPYC です (お店の受取から引かれ、お客様が払う額は合計のまま)。通常決済には OpenPay の利用料はかかりません。',
      en: 'The “Order link” tab makes a payment link with the items and total. Send it by LINE, DM or email, or post it on social media or your site. Customers pay in JPYC from their own wallet, and sales go straight to your receiving wallet. Names and addresses are not sent to OpenPay.\nUse a “One order” link for each order, or a “Reusable” link you can post on social media. Discounts, consumption tax with an invoice registration number, and two or more receiving chains are supported. After paying, customers tell the shop from the completion screen with a confirmation signature (no money moves). The shop checks the payment in “Check a payment” before shipping.\nThe usage fee for no-gas-fee payments is 1% of the payment, at least 2 JPYC, taken from what the shop receives (the customer pays the total as shown). Standard payments carry no OpenPay fee.',
    },
    link: { href: '/guide/order-link', labelJa: '使い方と動画を見る', labelEn: 'See the guide and video' },
  },
  {
    id: 'store-product-page-2026-10-28',
    date: '2026-10-28',
    category: 'feature',
    title: {
      ja: 'Store の商品ごとのページができました',
      en: 'Each Store product now has its own page',
    },
    body: {
      ja: '商品のシェアリンクを開くと、その商品が先頭に大きく出て、画像・説明・仕様・利用条件をその場で読めます。スマホでは、購入ボタンが画面の外にある間、画面の下に購入ボタンが出ます。\nStore 一覧は PC で広く並ぶようになり、JPYC をお持ちでない方への「JPYC を手に入れる」「ウォレットを選ぶ」を置きました。価格には払えるチェーンのロゴ (JPYC は Polygon、USDC は Base) を添えます。商品が 2 つ以上あるプロフィールは、PC で左にプロフィールと応援、右に商品の 2 列になります。',
      en: 'Opening a product’s share link now shows that product first and large, with its images, description, specs and terms of use on the page. On phones, a purchase button appears at the bottom of the screen while the one on the page is out of view.\nThe Store list now spreads wider on PCs, with “Get JPYC” and “Choose a wallet” for people who don’t have JPYC yet. Prices carry the logo of the chain you can pay on (Polygon for JPYC, Base for USDC). Profiles with two or more products show two columns on PCs: the profile and support on the left, products on the right.',
    },
    link: { href: '/store', labelJa: 'Store を見る', labelEn: 'Open the Store' },
  },
  {
    id: 'agent-skill-2026-10-24',
    date: '2026-10-24',
    category: 'feature',
    title: {
      ja: 'Agent の接続手順を Agent Skill としても配っています',
      en: 'The agent setup instructions are also available as an Agent Skill',
    },
    body: {
      ja: 'AI エージェントを OpenPay につなぐ手順 (Agent ページの setup.md と同じ本文) を、Agent Skills の形でも入れられるようにしました。`npx skills add cipherwebllc/openpay` で入ります。中身は手順の文だけで、実行するコードは入っていません。',
      en: 'The instructions for connecting an AI agent to OpenPay (the same text as setup.md on the Agent page) can now also be installed as an Agent Skill with `npx skills add cipherwebllc/openpay`. It contains only the instructions, no code to run.',
    },
    link: { href: '/agent', labelJa: 'Agent ページを開く', labelEn: 'Open the Agent page' },
  },
  {
    id: 'arc-payout-2026-10-21',
    date: '2026-10-21',
    category: 'feature',
    title: { ja: 'Arc で売れた売上を OpenPay の画面で受け取れます', en: 'Receive your Arc proceeds from an OpenPay page' },
    body: {
      ja: 'AI ストアで Arc (Circle Gateway) での販売を有効にしている出品者は、「Arc の売上を受け取る」ページで受取アドレスのウォレットをつなぐと、Gateway 残高を全額 Arc の USDC として引き出せます。ウォレットで署名 1 回と受け取りの取引 1 回を行います。引き出すたびに Circle の手数料 (現在 0.0035 USDC) が残高から引かれ、受け取りの取引のネットワーク手数料 (Arc の USDC) はご自身のウォレットから払います。OpenPay の手数料はかかりません。受取アドレスがコントラクトウォレットの出品は、Arc での販売を有効にできなくなりました。',
      en: 'Sellers who sell on Arc (Circle Gateway) in the AI Store can connect the receiving wallet on the “Receive Arc proceeds” page and withdraw the whole Gateway balance as USDC on Arc, with one signature and one receiving transaction in the wallet. Circle’s fee (currently 0.0035 USDC) is deducted from the balance on every withdrawal, and the network fee of the receiving transaction (USDC on Arc) is paid from your own wallet. OpenPay charges no fee. Listings whose receiving address is a contract wallet can no longer enable selling on Arc.',
    },
    link: { href: '/discovery/arc-payout', labelJa: '売上を受け取る', labelEn: 'Receive proceeds' },
  },
  {
    id: 'x402-dual-rail-arc-2026-10-20',
    date: '2026-10-20',
    category: 'feature',
    title: { ja: '第三者の出品も Arc の USDC で販売できます', en: 'Third-party listings can now also sell in USDC on Arc' },
    body: {
      ja: 'AI ストアの出品を USDC (Base) でも販売している出品者は、出品フォームで「Arc (Circle Gateway) でも販売する」を有効にすると、Arc の USDC でも同じ価格で販売できます (コードを書かずに使えるゲートウェイ x402-jpyc-gateway で動かしている出品が対象です)。買い手は Circle Gateway に入金した残高からガス不要で払い、売上は受取アドレスの Gateway 残高に入るので、出品者が引き出して受け取ります。OpenPay の手数料はかかりません。Base での販売と x402 Bazaar への掲載は従来どおりです。',
      en: 'Sellers who already offer an AI Store listing in USDC (Base) can turn on “Also sell on Arc (Circle Gateway)” in the listing form to sell it for USDC on Arc at the same price (for listings served by x402-jpyc-gateway, the gateway you can use without writing code). Buyers pay gaslessly from a balance deposited in Circle Gateway, and revenue lands in the Gateway balance of your receiving address, which you withdraw yourself. OpenPay charges no fee. Selling on Base and the x402 Bazaar listing are unchanged.',
    },
    link: { href: '/guide/sell', labelJa: '販売ガイドを読む', labelEn: 'Read the selling guide' },
  },
  {
    id: 'discount-register-qr-mobile-order-2026-10-09',
    date: '2026-10-09',
    category: 'feature',
    title: {
      ja: 'レジ・決済QR・モバイル注文で、任意の値引きを付けられるようになりました',
      en: 'You can now add an optional discount at the register, on payment QR and for mobile orders',
    },
    body: {
      ja: 'レジと金額指定の決済QRでは会計ごとに金額か割引率で、モバイル注文ではお店の設定で全品の割引率か 1 注文あたりの割引額を決めて、値引きを付けられます。お客様の控え・インボイスの記載事項・履歴・CSV は値引き後の金額でそろい、OpenPay 利用料は値引き後の決済額にかかります。JPYC で払ってくれたお客様への還元などにお使いください（AI エージェントが自分で払う注文には付きません）。',
      en: 'At the register and with a fixed-amount payment QR you can discount each sale by an amount or a percentage, and for mobile orders you can set a store-wide percentage or a fixed amount per order in your shop settings. Customer receipts, invoice details, history and CSV all use the discounted amount, and the OpenPay usage fee is charged on the discounted payment. Use it to give back to customers who pay in JPYC (orders an AI agent pays for itself get no discount).',
    },
    link: { href: '/guide/mobile-order', labelJa: 'お客様の画面を見る', labelEn: 'See what customers see' },
  },
  {
    id: 'store-pays-gas-kaia-avalanche-2026-10-08',
    date: '2026-10-08',
    category: 'feature',
    title: {
      ja: '「お店がガス代を肩代わりして送る」が Kaia・Avalanche でも使えるようになりました',
      en: '“The shop pays the gas” now works on Kaia and Avalanche too',
    },
    body: {
      ja: '店頭レジと、画面に表示した金額指定の決済QRで選べる「お店がガス代を肩代わりして送る」が、Polygon に加えて Kaia・Avalanche の JPYC でも使えるようになりました（JPYC・Polygon・Kaia・Avalanche）。OpenPay 利用料は 0 円のままです（お店の負担はガス代の実費。仕組み上、送金 1 回につき 1 wei がお客様の支払いに上乗せされ OpenPay へ送られます）。ガス用ウォレットは同じアドレスのまま、使うチェーンのガス代のトークン（KAIA・AVAX）を少額入れてください。印刷・保存した QR は対象外です。',
      en: '“The shop pays the gas”, available at the in-store register and with a fixed-amount payment QR shown on screen (not printed or saved QR codes), now works with JPYC on Kaia and Avalanche as well as Polygon (JPYC on Polygon, Kaia and Avalanche). The OpenPay usage fee is 0, as before (you pay only the actual gas; by design, 1 wei is added to the customer’s payment per transfer and sent to OpenPay). Your gas wallet keeps the same address; add a little of the gas token for the chain you use (KAIA or AVAX).',
    },
    link: { href: '/guide/qr', labelJa: '使い方を見る', labelEn: 'See how it works' },
  },
  {
    id: 'store-pays-gas-2026-10-08',
    date: '2026-10-08',
    category: 'feature',
    title: {
      ja: 'レジと決済QRで「お店がガス代を肩代わりして送る」を選べるようになりました',
      en: '“The shop pays the gas” is now available at the register and with payment QR',
    },
    body: {
      ja: '決済QRの決済モードで「お店がガス代を肩代わり」を選ぶと、店頭レジや画面に表示した金額指定の決済QRで、お店の端末のガス用ウォレット（少額の POL）がガス代を払って送るようになりました（印刷・保存した QR は対象外）。お客様は署名するだけで、OpenPay 利用料は 0 円です（お店の負担はガス代の実費。仕組み上、送金 1 回につき 1 wei がお客様の支払いに上乗せされ OpenPay へ送られます）。JPYC・Polygon の会計で使えます。これまでのガスレス決済（決済額の 1%・最低 2 JPYC・店舗負担）もそのまま選べます。',
      en: 'Choose “The shop pays the gas” as the payment mode, and at the in-store register or with a fixed-amount payment QR shown on screen (not printed or saved QR codes), your device’s gas wallet (a little POL) now pays the gas and sends the payment. Customers only sign, and the OpenPay usage fee is 0 (you pay only the actual gas; by design, 1 wei is added to the customer’s payment per transfer and sent to OpenPay). Available for JPYC on Polygon. The existing gasless payment (1% of the payment, minimum 2 JPYC, merchant-paid) remains available.',
    },
    link: { href: '/guide/qr', labelJa: '使い方を見る', labelEn: 'See how it works' },
  },
  {
    id: 'invoice-receipt-2026-10-07',
    date: '2026-10-07',
    category: 'feature',
    title: {
      ja: 'お客様の控えに、インボイスの記載事項を出せるようにしました',
      en: 'Customer receipts can now show simplified invoice details',
    },
    body: {
      ja: '決済 QR・レジ・モバイル注文の設定でインボイス登録番号 (T + 13 桁) を入れると、JPYC で支払ったお客様の控えに、店名・登録番号・税率ごとの金額と消費税 (円)・軽減税率の対象を示す ※ が出ます。追加料金はかかりません。登録番号は店舗が設定した値をそのまま出し、OpenPay は登録状況を確かめていません。税務上の扱いは税理士等にご確認ください。',
      en: 'Enter your invoice registration number (T + 13 digits) in the payment QR, register or mobile order settings, and the receipts of customers who pay in JPYC show your shop name, registration number, the amount and consumption tax (in yen) for each tax rate, and a ※ mark on reduced-rate items. There is no extra charge. The number is shown as the shop set it; OpenPay does not check the registration. Ask a tax professional how to treat it for tax purposes.',
    },
    link: { href: '/guide/start', labelJa: '導入前チェックリストを見る', labelEn: 'Read the setup checklist' },
  },
  {
    id: 'register-standard-fee-free-2026-10-07',
    date: '2026-10-07',
    category: 'pricing',
    title: {
      ja: 'レジの通常決済の利用料を無料にしました',
      en: 'Standard register payments no longer carry a usage fee',
    },
    body: {
      ja: 'レジ (店頭POS) でお会計した JPYC の通常決済 (お客様がガス代を払う決済) について、2026 年 7 月から申し受けていた OpenPay 利用料 (決済額の 1%) を、2026 年 10 月 7 日のご利用分から廃止しました。お客様は 1 回の送金で支払えます。OpenPay がガス代を負担するガスレス決済は、これまでどおり決済額の 1%・最低 2 JPYC (店舗負担) です。',
      en: 'From October 7, 2026, JPYC standard payments checked out at the register (in-store POS), where the customer pays the gas, no longer carry the OpenPay usage fee (1% of the payment) charged since July 2026. Customers now pay in a single transfer. Gasless payments, where OpenPay covers the gas, stay at 1% of the payment, minimum 2 JPYC, merchant-paid.',
    },
    link: { href: '/terms', labelJa: '利用規約を見る', labelEn: 'Read the Terms' },
  },
  {
    id: 'agent-metamask-2026-09-26',
    date: '2026-09-26',
    category: 'feature',
    title: {
      ja: 'Agent の支払いに MetaMask Agent Wallet を選べるようになりました（MCP 0.19）',
      en: 'Agents can now pay through MetaMask Agent Wallet (MCP 0.19)',
    },
    body: {
      ja: 'openpay-x402-mcp 0.19 に SIGNER_MODE=metamask を追加しました。MetaMask Agent Wallet (CLI `mm`) の server wallet に署名だけを頼み、OpenPay は MetaMask の鍵やログイン情報を受け取りません。Agent ページの設定生成で「Agent が支払う (MetaMask Agent Wallet)」を選ぶと登録用の設定が作れ、購入履歴の紐づけ (wallet_prove) も使えます。7.0.0 の実測では、この署名に 2FA は要求されず、MetaMask 側の allowed_chains と outflow 上限も適用されませんでした。金額の上限は MCP の設定だけが効きます。失ってもよい少額だけを入れてください。',
      en: 'openpay-x402-mcp 0.19 adds SIGNER_MODE=metamask. The MCP asks a MetaMask Agent Wallet server wallet (CLI `mm`) only for signatures; OpenPay never receives MetaMask keys or login credentials. Choose "Agent pays (MetaMask Agent Wallet)" in the Agent page config generator to get the registration config; purchase-history binding (wallet_prove) works too. In our test with 7.0.0, this signature required no 2FA and MetaMask\'s allowed_chains and outflow limits did not apply, so only the MCP settings cap amounts — fund the wallet with a small amount you can afford to lose.',
    },
    link: { href: '/agent', labelJa: 'Agent ページを開く', labelEn: 'Open the Agent page' },
  },
  {
    id: 'agent-kova-2026-09-25',
    date: '2026-09-25',
    category: 'feature',
    title: {
      ja: 'Agent の支払いに Kova (第三者の Agent Wallet) を選べるようになりました（MCP 0.18）',
      en: 'Agents can now pay through Kova, a third-party agent wallet (MCP 0.18)',
    },
    body: {
      ja: 'openpay-x402-mcp 0.18 に SIGNER_MODE=kova を追加しました。Komlock lab の Kova で管理するウォレットに署名だけを頼み、OpenPay は Kova の鍵や資格情報を受け取りません。Agent ページの設定生成で「Agent が支払う (Kova・第三者)」を選ぶと登録用の設定が作れ、購入履歴の紐づけ (wallet_prove) も使えます。Kova 0.1.2 の policy はこの支払い経路の金額を制限しないことを実測で確認しているため、金額の上限は MCP の設定だけが効きます。失ってもよい少額だけを入れてください。\nCircle Agent Wallet からは、USDC 建ての商品 (Base / Arc) を Circle CLI で購入できることを確認しました。JPYC 建ては JPYC の契約仕様上、Circle Agent Wallet では支払えません。',
      en: 'openpay-x402-mcp 0.18 adds SIGNER_MODE=kova. The MCP asks a wallet managed in Kova (by Komlock lab) only for signatures; OpenPay never receives Kova keys or credentials. Choose “Agent pays (Kova, third party)” in the Agent page config generator to get the registration config; purchase-history binding (wallet_prove) works too. In our test, Kova 0.1.2 policy did not limit amounts on this payment path, so only the MCP settings cap amounts — fund the wallet with a small amount you can afford to lose.\nCircle Agent Wallets can buy USDC-priced items (Base / Arc) through the Circle CLI; JPYC items cannot be paid from a Circle Agent Wallet because of the JPYC contract.',
    },
    link: { href: '/agent', labelJa: 'Agent ページを開く', labelEn: 'Open the Agent page' },
  },
  {
    id: 'agent-wallet-history-try-prompts-2026-09-22',
    date: '2026-09-22',
    category: 'feature',
    title: {
      ja: 'Agent が何を買ったかを手元で確認できます（MCP 0.16）・Agent に頼める依頼文を用意しました',
      en: 'See what your agent bought, kept on your machine (MCP 0.16) — plus ready-to-paste prompts',
    },
    body: {
      ja: 'openpay-x402-mcp 0.16 に wallet_history を追加しました。Agent が x402 で買ったもの（何を・いつ・検証済みの領収書があれば金額と取引ハッシュ）を、あなたのマシン上の記録から返します。OpenPay のサーバーが持つ x402 の決済記録とは別に、Agent の手元で読めます。記録は欠損することがあり、金額と着金の確認はオンチェーン（Agent ページのアクティビティ）が基準です。\nあわせて Agent ページに「Agent に頼めること」を追加しました。セットアップ後にそのまま貼れる依頼文 5 本（買えるものの一覧、3 JPYC のお試し購入、店の注文、購入履歴、上限の確認）を、コピーボタンつきで並べています。アクティビティは入金・送金の確定後、最長 2 分まで自動で更新されます。',
      en: 'openpay-x402-mcp 0.16 adds wallet_history: what your agent bought over x402 — which resource, when, and the amount and transaction hash when a verified receipt exists — read from a log kept on your own machine. It is readable on the agent\'s own machine, separately from the x402 payment records OpenPay keeps. The log can be incomplete; amounts and settlement are confirmed on-chain in the Agent page\'s activity.\nThe Agent page also gained “What you can ask your agent”: five ready-to-paste prompts (list what it can buy, a 3 JPYC trial purchase, order from a shop, purchase history, current limits), each with a copy button. Activity now refreshes for up to two minutes after a deposit or transfer confirms.',
    },
    link: { href: '/agent', labelJa: 'Agent ページを開く', labelEn: 'Open the Agent page' },
  },
  {
    id: 'agent-page-local-wallet-2026-09-21',
    date: '2026-09-21',
    category: 'feature',
    title: {
      ja: 'Agent ページを公開しました（秘密鍵を貼らずに AI の支払いを始められます）',
      en: 'The Agent page is live (let your AI pay without pasting a private key)',
    },
    body: {
      ja: 'Claude や Codex などの AI エージェントを OpenPay につなぐ「Agent」ページを追加しました。接続用のプロンプトをコピーするか、Claude / Codex のデスクトップアプリをそのまま開いて設定できます。支払い用のウォレットは MCP (openpay-x402-mcp 0.15) があなたのマシン上に作って保管し、鍵は会話にも OpenPay にも出ません。ただし、あなたとしてコマンドを実行できるものはこの鍵を読めるので、入れるのは少額だけにしてください。OpenPay は鍵を預からず、復元もできません。ページでは Agent のアドレスの JPYC 残高を確認でき、接続中のウォレットから入金できます（通常の送金・ガス代はあなたのウォレットから・OpenPay の徴収なし）。1 回・累計・1 日の支払い上限は Agent 側の MCP が強制する値で、OpenPay のサーバーが強制するものではありません。AI が支払うときの利用料は従来どおりです。',
      en: 'A new Agent page connects AI agents such as Claude and Codex to OpenPay. Copy a setup prompt, or open the Claude / Codex desktop app directly. The paying wallet is created and kept on your own machine by the MCP (openpay-x402-mcp 0.15); the key never enters the chat or reaches OpenPay. Anything that can run commands as you can still read it, so fund it only with a small amount. OpenPay never holds the key and cannot recover it. The page shows the agent address\'s JPYC balance and lets you fund it from your connected wallet (a plain transfer; gas is paid from your wallet and OpenPay collects nothing). Per-call, cumulative and daily spending caps are enforced by the MCP on the agent\'s side, not by OpenPay\'s servers. Usage fees for AI payments are unchanged.',
    },
    link: { href: '/agent', labelJa: 'Agent ページを開く', labelEn: 'Open the Agent page' },
  },
  {
    id: 'store-product-details-2026-09-18',
    date: '2026-09-18',
    category: 'feature',
    title: {
      ja: 'Store の商品に「詳しい説明・仕様表・実際に試す」を載せられます',
      en: 'Store products can now show a full description, a spec table and a “try it” link',
    },
    body: {
      ja: '出品フォームの「見せ方 (任意)」に 3 欄を追加しました。詳しい説明（2,000 字まで）、仕様表（8 行まで・「ラベル: 値」）、実際に試せるページへのリンク（https のみ）です。商品を開いたときに表示され、購入内容や価格・利用料には影響しません。既存の商品はそのままで、あとから追記できます。',
      en: 'The listing form\'s “Presentation (optional)” block has three new fields: a full description (up to 2,000 characters), a spec table (up to 8 rows of “label: value”) and a link to a page where buyers can try the item (https only). They appear when a product is opened and do not affect what is purchased, the price or fees. Existing products are unchanged and can be updated later.',
    },
    link: { href: '/store', labelJa: 'Store を見る', labelEn: 'Open the Store' },
  },
  {
    id: 'x402-arc-gateway-2026-09-17',
    date: '2026-09-17',
    category: 'feature',
    title: { ja: 'AI 向け有料 API が Arc の USDC でも支払えます', en: 'Paid APIs for AI agents now accept USDC on Arc' },
    body: {
      ja: 'OpenPay 自身の USDC 版有料 API (x402) に、Base に加えて Arc の支払い方法を追加しました。Arc は Circle Gateway の x402 facilitator で精算し、AI エージェントは Gateway 残高からガス不要で支払えます。価格は Base と同額で、OpenPay の手数料上乗せはありません。Base (標準 x402) は従来どおりです。Store の USDC 購入と第三者出品の USDC 面は引き続き Base のみです。\n※ 2026-10-20 の更新により、第三者出品の USDC 面は「Base のみ」から「出品者が有効にすれば Arc でも支払える」へ置き換えられました。Store の USDC 購入は引き続き Base のみです。',
      en: 'OpenPay\'s own USDC-priced paid APIs (x402) now offer Arc alongside Base. Arc payments settle through the Circle Gateway x402 facilitator, so agents pay gaslessly from a Gateway balance. Prices match Base and OpenPay adds no fee. Base (standard x402) is unchanged. Store USDC purchases and third-party USDC listings remain Base-only.\nNote: superseded by the 2026-10-20 update — third-party USDC listings can now also be paid on Arc when the seller enables it. Store USDC purchases remain Base-only.',
    },
    link: { href: '/discovery', labelJa: 'AI ストアを見る', labelEn: 'Open the AI store' },
  },
  {
    id: 'usdc-arc-crosschain-2026-09-17',
    date: '2026-09-17',
    category: 'feature',
    title: { ja: 'Arc 宛てに他チェーンの USDC から支払えるようになりました', en: 'Pay into Arc from USDC on other chains' },
    body: {
      ja: 'Arc を受取チェーンに選んだお店へ、Base など他チェーンの USDC からも支払えます。買い手が支払元チェーンを選ぶと Circle が Arc へ転送し、転送手数料 (Circle が徴収・ガス連動で変動) は買い手が上乗せ負担、OpenPay の徴収はありません。お店には表示額がそのまま届きます。Arc から他チェーンへの支払いは非対応です。',
      en: 'Shops that receive on Arc can now be paid from USDC on other chains such as Base. The buyer picks the source chain, Circle forwards the funds to Arc, and the buyer pays Circle\'s forwarding fee (variable, gas-linked) on top; OpenPay collects nothing and the shop receives the displayed amount. Paying out of Arc to other chains is not supported.',
    },
    link: { href: '/create', labelJa: '受取 QR を作る', labelEn: 'Build a receiving QR' },
  },
  {
    id: 'usdc-arc-tip-2026-09-17',
    date: '2026-09-17',
    category: 'feature',
    title: { ja: 'Arc で USDC チップを受け取れます', en: 'Receive USDC tips on Arc' },
    body: {
      ja: 'チップリンクと @handle に USDC (Arc) を追加しました。標準モードで送り手がガスも USDC で負担し、OpenPay の徴収はありません。Arc チップはクロスチェーンとメッセージに対応しません。',
      en: 'USDC on Arc is now available for tip links and @handle. Senders pay gas in USDC in standard mode; OpenPay collects nothing. Arc tips do not support cross-chain payments or messages.',
    },
    link: { href: '/create', labelJa: 'チップリンクを作る', labelEn: 'Create a tip link' },
  },
  {
    id: 'usdc-arc-2026-09-17',
    date: '2026-09-17',
    category: 'feature',
    title: {
      ja: 'USDC の受取チェーンに Arc を追加しました（通常決済のみ・ガスも USDC）',
      en: 'Arc added as a USDC receiving chain (standard payments only, gas paid in USDC)',
    },
    body: {
      ja: 'Circle のブロックチェーン「Arc」で USDC を受け取れるようになりました。Arc ではネットワーク手数料 (ガス) も USDC で支払われるため、お客様は POL や ETH などの別トークンを用意する必要がありません。対応は通常決済のみで、ガスレス決済と別チェーンからのクロスチェーン支払いは対象外です。受取チェーンは QR 作成時に選べます。',
      en: 'You can now receive USDC on Arc, Circle\'s blockchain. On Arc, network fees (gas) are also paid in USDC, so customers do not need a separate token such as POL or ETH. Arc supports standard payments only; gasless and cross-chain payments from other chains are not available on Arc. Pick the receiving chain when you build a QR.',
    },
    link: { href: '/create', labelJa: '受取 QR を作る', labelEn: 'Build a receiving QR' },
  },
  {
    id: 'license-nft-protected-delivery-2026-09-14',
    date: '2026-09-14',
    category: 'feature',
    title: {
      ja: '利用ライセンス NFT と保護配布を追加しました（ウォレットに残る利用権・販売者サーバーからの限定配布）',
      en: 'License NFTs and protected delivery — rights that live in the buyer wallet, files served from your own server',
    },
    body: {
      ja: 'デジタル商品の新しいタイプとして「利用ライセンス NFT」を追加しました。購入すると Polygon 上の NFT (ERC-1155) が購入者のウォレットへ発行され、ソフトウェアやサービスの利用権の証明として持ち運べます。譲渡の可否は商品ごとに選べ、利用条件は OpenPay の標準ライセンス条件テンプレートを選ぶだけで設定できます。ウォレットや OpenSea では商品名と画像つきで表示されます (2026-09-14 対応)。販売数は 10,000 まで、価格は 1,000 JPYC 以上の整数で、JPYC 決済のみです。まず OpenPay 公式の商品から提供を始めています。\nあわせて「保護配布」を追加しました。ファイル本体は販売者ご自身のサーバー (Cloudflare R2 など) に置いたまま、OpenPay が購入者のウォレット署名と購入記録を確認して 60 秒だけ有効な配布チケットを発行します。当社はファイルを保管しません。連携用の SDK (openpay-x402-sdk 0.8) にテンプレートを同梱しています。\nNFT は投資対象ではなく利用権の証明です。詳しくは利用規約第 13 条をご確認ください。',
      en: 'A new digital-goods type, the "License NFT", is here. Buying one mints an ERC-1155 token on Polygon to the buyer wallet — a portable proof of the right to use your software or service. Transferability is chosen per product, and you can adopt the OpenPay standard license terms template with one click. Wallets and OpenSea now show the product name and image (as of 2026-09-14). Up to 10,000 units per product, integer prices of 1,000 JPYC or more, JPYC only. We are starting with OpenPay\'s own products.\nWe also added "protected delivery": keep files on your own server (e.g. Cloudflare R2) while OpenPay verifies the buyer\'s wallet signature and purchase record and issues a delivery ticket valid for 60 seconds. We never store your files. Templates ship in openpay-x402-sdk 0.8.\nLicense NFTs are proofs of usage rights, not investments. See Article 13 of the Terms.',
    },
    link: { href: '/guide/store', labelJa: '販売ガイドを見る', labelEn: 'Read the selling guide' },
  },
  {
    id: 'profile-branding-2026-09-12',
    date: '2026-09-12',
    category: 'feature',
    title: {
      ja: 'プロフィールと出品画面を刷新しました（カバー画像・フォント・2 列リンク・迷わない出品フォーム）',
      en: 'Profile and listing overhaul — cover image, fonts, two-column links, and a simpler listing form',
    },
    body: {
      ja: '@handle プロフィールにカバー画像 (横長の画像 URL)、フォント (標準・明朝・丸ゴシック)、リンクの並び (リスト・2 列) を追加しました。フォントは端末に依存せず表示され、SNS 共有時のカードにもカバー画像が反映されます。スマホでは編集中の見た目を画面上部のミニプレビューで確認できます。\n出品画面も整理しました。ウォレット未接続のときは接続ボタンをその場に表示し、手順を「受取先 → 恒久リンク → プロフィール」の順に。商品の種別と表示ラベルは 1 つの「配布形式」にまとめ、販売者情報は登録後に折りたたみ、任意項目は「見せ方」にまとめました。',
      en: '@handle profiles gain a cover image (wide image URL), font choice (standard, serif, rounded), and link layout (list or two columns). Fonts render the same on every device, and the cover image now appears on social share cards. On mobile, a sticky mini preview shows your changes as you edit.\nThe listing flow is simpler too: a connect button appears in place when no wallet is connected, steps run receiver → permanent link → profile, product kind and label merged into a single "delivery format", seller info collapses once saved, and optional fields live under "Presentation".',
    },
    link: { href: '/create?tab=profile', labelJa: 'プロフィールを編集する', labelEn: 'Edit your profile' },
  },
  {
    id: 'transparency-external-purchases-2026-09-11',
    date: '2026-09-11',
    category: 'notice',
    title: {
      ja: '運用透明性ページに「外部からの実購入 (オンチェーン記録)」を追加しました',
      en: 'Transparency page now lists verified third-party purchases (on-chain)',
    },
    body: {
      ja: '自社ウォレットを除いた第三者による x402 購入を、日付・チェーン・金額・買い手アドレス・トランザクションの一覧で公開しました。すべて Basescan で検証できます。週次で追記します。',
      en: 'We now publish third-party x402 purchases (our own wallets excluded) with date, chain, amount, buyer address and transaction — all verifiable on Basescan. Updated weekly.',
    },
    link: { href: '/transparency', labelJa: '運用透明性を見る', labelEn: 'View the transparency page' },
  },
  {
    id: 'ai-data-products-2026-09-01',
    date: '2026-09-01',
    category: 'feature',
    title: {
      ja: 'AI エージェント向けデータ商品を拡充しました（JPYC ライブデータ API・週次モニター・JPYC+USDC の併売）',
      en: 'More data products for AI agents — live JPYC APIs, weekly monitors, and dual JPYC/USDC listings',
    },
    body: {
      ja: 'JPYC の発行量・残高・送金履歴を返すライブデータ API、日本のステーブルコイン決済の対応状況を週次で追う「JPYC Service Monitor」「Japan Stablecoin Payment Monitor」、24 時間のネットワーク活動集計 (0.01 USDC) を AI ストアに追加しました。差分だけを安く取り直せるカーソル対応と、無料で試せるティーザーも用意しています。\n出品者向けには、1 つのリソースを JPYC と USDC (Base) の両方で販売できる「併売」を追加しました。USDC の商品は Coinbase の x402 Bazaar (agentic.market) にも掲載されます。',
      en: 'The AI store now offers live JPYC data APIs (supply, balances, transfers), two weekly change-log products — the JPYC Service Monitor and the Japan Stablecoin Payment Monitor — and a 24-hour network activity summary (0.01 USDC). Cursor-based deltas keep repeat fetches cheap, and free teasers let agents try before buying.\nSellers can now list one resource for both JPYC and USDC (Base); USDC resources are also listed on Coinbase\'s x402 Bazaar (agentic.market).',
    },
    link: { href: '/discovery', labelJa: 'AI ストアを見る', labelEn: 'Browse the AI store' },
  },
  {
    id: 'store-usdc-2026-08-17',
    date: '2026-08-17',
    category: 'pricing',
    title: {
      ja: 'デジタル商品を USDC (Base) でも購入できるようになりました（チップも USDC 対応）',
      en: 'Digital goods can now be bought with USDC on Base — tips too',
    },
    body: {
      ja: '出品者が許可した商品は、JPYC に加えて Base チェーンの USDC でも購入できます。価格は JPYC 建てのまま、当社サーバーが取得したレートで USDC 額を一定時間固定します。USDC 決済の x402 利用料は 0% (無料) で、代金は出品者のウォレットへ直接着金します。レート固定中の変動により買い手・出品者のどちらにも得または損が生じる場合があり、受取後の USDC の価格変動は出品者の負担です。\n@handle プロフィールのチップも USDC (Base) で受け取れるようになりました。詳しくは利用規約第 13 条 (9) をご確認ください。',
      en: 'Products the seller opts in can be bought with USDC on Base as well as JPYC. Prices stay in JPYC; our server converts to USDC at a fetched rate and locks it for a short window. The x402 fee for USDC payments is 0%, and funds settle directly to the seller wallet. Rate movement during the lock can favor either side, and the seller bears USDC price risk after receipt.\nTips on @handle profiles can also be received in USDC (Base). See Article 13 (9) of the Terms.',
    },
    link: { href: '/store', labelJa: 'Store を見る', labelEn: 'Browse the Store' },
  },
  {
    id: 'store-marketplace-guides-2026-08-09',
    date: '2026-08-09',
    category: 'feature',
    title: {
      ja: 'Store 一覧ページと用途別ガイドを公開しました（導入前チェックリスト・決済 QR・レジ/モバイルオーダー）',
      en: 'Store marketplace and use-case guides — pre-launch checklist, payment QR, register & mobile ordering',
    },
    body: {
      ja: 'すべてのクリエイターのデジタル商品を検索・カテゴリで探せる Store 一覧ページ (open-pay.jp/store) と、ナビゲーションの 4 区分 (決済・販売・Store・マイページ) を導入しました。商品はコピー・X・端末の共有メニューからシェアできます。\nガイドを拡充しました: 導入前チェックリスト (/guide/start)、決済 QR (/guide/qr)、レジ・モバイルオーダー (/guide/shop)、画像 URL の用意のしかた (/guide/image-url)。マイページに応援メッセージの受信箱と、商品が売れたときの通知を追加しました。デジタル商品の価格は税込総額で表示する運用に統一しています。',
      en: 'A Store marketplace (open-pay.jp/store) lets anyone search and browse every creator\'s digital goods, and the navigation is now four sections: Pay, Sell, Store, My page. Products can be shared via copy, X, or the device share sheet.\nNew guides: the pre-launch checklist (/guide/start), payment QR (/guide/qr), register & mobile ordering (/guide/shop), and how to prepare an image URL (/guide/image-url). My page gained an inbox for support messages and a notification when a product sells. Digital goods prices are shown tax-inclusive.',
    },
    link: { href: '/guide/start', labelJa: '導入前チェックリストを見る', labelEn: 'Open the pre-launch checklist' },
  },
  {
    id: 'handle-embeds-2026-08-01',
    date: '2026-08-01',
    category: 'feature',
    title: {
      ja: '@handle プロフに動画・音楽の埋め込みとリンク画像を追加しました',
      en: '@handle profiles now support media embeds and link images',
    },
    body: {
      ja: 'クリエイターページ (open-pay.jp/@あなた) のリンクに、YouTube・Spotify・Audius・ニコニコ動画・Vimeo・Apple Music・TikTok・Suno・SoundCloud の 9 サービスの埋め込み表示 (リンクごとに ON/OFF・最大 3 件) と、絵文字の代わりの画像表示を追加しました。プロフがそのままメディアハブになります。\nあわせて、デジタル商品の商品ごとのシェアリンク (X などに貼ると商品カードが表示され、開くと購入画面が自動で開きます) と、無料サービスを活用した販売手順ガイドも公開しました。\n※ 2026-10-28 の更新により、商品ごとのシェアリンクは購入画面を自動で開かず、その商品のページを開くようになりました。',
      en: 'Links on creator pages (open-pay.jp/@you) can now render embedded players for nine services — YouTube, Spotify, Audius, Niconico, Vimeo, Apple Music, TikTok, Suno, and SoundCloud (opt-in per link, up to 3) — and show an image instead of an emoji.\nWe also added per-product share links for digital goods (pasting one on X shows a product card and opens the purchase dialog directly) and a step-by-step selling guide using free hosting services.\nNote: since the 2026-10-28 update, a per-product share link opens that product’s page instead of opening the purchase dialog directly.',
    },
    link: { href: '/guide/store', labelJa: '販売ガイドを見る', labelEn: 'Read the selling guide' },
  },
  {
    id: 'creator-store-launch-2026-07-30',
    date: '2026-07-30',
    category: 'pricing',
    title: {
      ja: 'デジタル商品ストアを公開しました（@handle プロフでデジタル商品を JPYC 販売）',
      en: 'Digital goods store is live — sell digital items for JPYC on your @handle profile',
    },
    body: {
      ja: 'クリエイターが @handle プロフィールで、URL (PDF・ZIP・動画などの共有リンク) やテキスト (プロンプト・テンプレートなど) のデジタル商品を JPYC で販売できるようになりました。購入者はウォレットだけで購入でき、購入品はライブラリからいつでも再取得できます。\n売り手手数料はありません。買い手は表示価格に x402 ファシリテーター利用料 (価格の 1%・最低 1 JPYC) を上乗せしてお支払いになります。商品代金は出品者のウォレットへ直接着金し、当社は売上を預かりません (ノンカストディ)。商品本文は購入者への引き渡しのために当社が保管します。技術的なコピー防止 (DRM) はありません。オンチェーン送金は取消できませんが、商品が提供されない場合等の出品者に対する契約上の救済を妨げません。出品には販売者情報 (氏名または名称・連絡先) の登録が必要です。\n詳しくは利用規約第 13 条・特定商取引法に基づく表記をご確認ください。',
      en: 'Creators can now sell digital goods — URLs (share links to PDFs, ZIPs, videos) and text (prompts, templates) — for JPYC on their @handle profile. Buyers pay with just a wallet and can re-download purchases anytime from their library.\nThere is no seller fee; the buyer pays the listed price plus the x402 facilitator fee (1% of price, minimum 1 JPYC). Sales settle directly to the seller wallet (non-custodial); we store the product content solely to deliver it to buyers. There is no DRM. On-chain transfers are irreversible, but this does not affect contractual remedies against the seller when an item is not delivered. Sellers must register seller information (name and contact).\nSee Article 13 of the Terms and the Specified Commercial Transactions Act notice for details.',
    },
    link: { href: '/terms', labelJa: '利用規約を読む', labelEn: 'Read the Terms' },
  },
  {
    id: 'tip-question-box-2026-07-29',
    date: '2026-07-29',
    category: 'feature',
    title: {
      ja: 'チップに非公開の応援メッセージを添えられるようになりました',
      en: 'Tips can now carry a private message of support',
    },
    body: {
      ja: 'チップを送るとき、非公開の応援メッセージを添えられるようになりました。読めるのは受け取った本人だけで、ウォレットでログインした受信箱で確認できます (保存は 180 日間)。受け取り手数料は従来どおりかかりません。',
      en: 'You can now attach a private message of support when sending a tip. Only the recipient can read it, in an inbox unlocked by wallet sign-in (messages are kept for 180 days). Receiving tips remains fee-free.',
    },
  },
  {
    id: 'x402-fee-floor-2026-07-05',
    date: '2026-07-05',
    category: 'pricing',
    title: {
      ja: 'x402 ファシリテーター利用料の下限を 2 JPYC から 1 JPYC に引き下げました',
      en: 'x402 facilitator fee minimum lowered from 2 JPYC to 1 JPYC',
    },
    body: {
      ja: 'x402 ファシリテーター利用料 (決済額の 1%・下限あり) の下限を、2 JPYC から 1 JPYC に引き下げました。2026-07-05 以降の決済に適用します (お客様有利の改定のため即日適用)。料率 1% と、買い手が表示価格に上乗せしてお支払いになる方式は変わりません。\n下限は、当社がオンチェーン精算のガス代を実費負担するために設けているもので、実測コストに基づいて見直しました。\n詳しくは利用規約・特定商取引法に基づく表記をご確認ください。',
      en: 'The minimum of the x402 facilitator fee (1% of the payment, with a floor) has been lowered from 2 JPYC to 1 JPYC, effective for payments on and after 2026-07-05 (applied immediately as the revision favors payers). The 1% rate and the buyer-side surcharge model are unchanged.\nThe floor exists because we bear the actual on-chain settlement gas; it has been revised based on measured cost.\nSee the Terms of Service and the Specified Commercial Transactions Act notice for details.',
    },
    link: { href: '/terms', labelJa: '利用規約を読む', labelEn: 'Read the Terms' },
  },
  {
    id: 'x402-facilitator-launch-2026-06-28',
    date: '2026-06-28',
    category: 'pricing',
    title: {
      ja: 'x402 ファシリテーター（AI エージェント向け JPYC 都度課金）を公開しました',
      en: 'x402 facilitator (JPYC per-request billing for AI agents) is live',
    },
    body: {
      ja: 'AI エージェントや開発者が、有料 API・コンテンツに JPYC 建てで都度課金できる x402 ファシリテーターを公開しました。登録したリソースは公開カタログ（/discovery・/api/discovery）から発見でき、エージェントはそのまま JPYC で支払えます。\nx402 ファシリテーター利用料は決済額の 1%・最低 2 JPYC で、お支払いになる側（買い手）が表示価格に上乗せします（出品者は表示額をそのまま受け取ります）。商品代金本体は出品者のウォレットへ直接着金し、当社は売上を預かりません（ノンカストディ）。当社が肩代わりするガス代も本利用料に含まれ、各決済には OpenPay 署名の受領証明を発行します。本利用料は既存の OpenPay 利用料・モバイル注文システム利用料とは別個で、x402 経由の決済にのみ適用します。\n※ 2026-07-05 の改定により、下限は 2 JPYC から 1 JPYC に引き下げられました。最新のお知らせ・利用規約をご確認ください。\n詳しくは利用規約・特定商取引法に基づく表記をご確認ください。',
      en: 'The x402 facilitator — letting AI agents and developers pay paid APIs and content per request in JPYC — is now live. Registered resources are discoverable from the public catalog (/discovery, /api/discovery), and agents can pay directly in JPYC.\nThe x402 facilitator fee is 1% of the payment (2 JPYC minimum), added on the buyer side (the seller receives the listed amount in full). The principal settles directly to the seller wallet; we do not custody sales (non-custodial). Gas we sponsor is included in this fee, and each settlement is issued an OpenPay-signed receipt. This fee is separate from the existing OpenPay usage fee and the mobile-ordering system fee, and applies only to x402 payments.\nNote: the minimum was lowered from 2 JPYC to 1 JPYC in the 2026-07-05 revision — see the latest news and Terms.\nSee the Terms of Service and the Specified Commercial Transactions Act notice for details.',
    },
    link: { href: '/terms', labelJa: '利用規約を読む', labelEn: 'Read the Terms' },
  },
  {
    id: 'x402-facilitator-2026-06-24',
    date: '2026-06-24',
    category: 'notice',
    title: {
      ja: '【予告】AI エージェント向け JPYC 都度課金（x402 ファシリテーター）を準備中',
      en: '[Heads-up] Preparing a JPYC per-request facilitator for AI agents (x402)',
    },
    body: {
      ja: 'AI エージェントや開発者が、日本の有料 API・コンテンツに JPYC 建てで都度課金できる「x402 ファシリテーター」を準備しています（提供開始時に改めて告知します）。提供時は、決済額の 1%（最低 2 JPYC）を OpenPay 利用料として申し受けます。この利用料はお支払いになる側（買い手）の上乗せで、出品者は表示額をそのまま受け取ります（ノンカストディ・当社は売上を預かりません）。各決済には OpenPay 署名の受領証明を発行します。\n本機能は現在は既定で無効（準備中）で、決済QR・レジ・チップ・モバイル注文などの既存機能には影響しません。提供開始の時期・条件は本サービス内で改めてお知らせします。\n※ 2026-06-28 に提供を開始しました（最新のお知らせ・利用規約をご覧ください）。',
      en: 'We are preparing an "x402 facilitator" that lets AI agents and developers pay Japanese paid APIs and content per request in JPYC (we will announce again when it launches). At launch, OpenPay will charge a 1% facilitator fee (2 JPYC minimum), added on the buyer\'s side — the seller receives the listed amount in full, non-custodially (we do not custody sales). Each settlement is issued an OpenPay-signed receipt.\nThis feature is disabled by default for now (in preparation) and does not affect existing features (payment QR, register, tips, mobile ordering). We will announce the launch timing and terms within the service.\nNote: launched on 2026-06-28 — see the latest announcement and the Terms of Service.',
    },
  },
  {
    id: 'mobile-order-fee-2026-06-18',
    date: '2026-06-18',
    category: 'pricing',
    title: {
      ja: 'モバイル注文を公開しました（システム利用料: 店頭 1%／事前 3%）',
      en: 'Mobile ordering is live (system fee: 1% in-store / 3% pre-order)',
    },
    body: {
      ja: 'スマホから注文できるモバイル注文機能を公開しました。モバイル注文の OpenPay 利用料は、店頭・券売機が決済額の 1%、事前モバイルオーダーが 3%（当社が肩代わりする gas 込み）です。決済経路を問わず、決済 1 件につきこの料率のみを申し受けます（通常の JPYC ガスレス決済の利用料と重複・加算はしません）。事前モバイルオーダーは店舗の選択で店舗負担（受取から差し引き）またはお客様上乗せ。商品代金本体は店舗のウォレットへ直接着金し（当社は売上を預かりません）、利用料分のみ同じ取引内で当社指定ウォレットへ分割します。\n決済QR（/pay）・チップ・通常の決済リンクは対象外です。\n詳しくは利用規約・特定商取引法に基づく表記をご確認ください。',
      en: 'Mobile ordering (order from your phone) is now live. The OpenPay usage fee for mobile ordering is 1% of the payment for in-store / kiosk and 3% for pre-order (gas the Company sponsors is included). Regardless of the payment path, only this rate applies per payment — it is not charged on top of the JPYC gasless per-payment fee. For pre-order, the store chooses store-borne (deducted from the receipt) or customer-added. The principal price settles directly to the store wallet (we do not custody sales); only the fee portion is split to the OpenPay wallet within the same transaction.\nPayment QR (/pay), tips, and ordinary checkout links are not subject to this fee.\nSee the Terms of Service and the Specified Commercial Transactions Act notice for details.',
    },
    link: { href: '/terms', labelJa: '利用規約を読む', labelEn: 'Read the Terms' },
  },
  {
    id: 'per-tx-fee-2026-06-12',
    date: '2026-06-12',
    category: 'pricing',
    title: {
      ja: 'JPYC ガスレス決済の料金を改定しました（決済ごとの利用料へ）',
      en: 'JPYC gasless pricing revised: per-payment fee',
    },
    body: {
      ja: 'JPYC のガスレス決済では、決済 1 件ごとに OpenPay 利用料（当面 約 2 JPYC・2026 年 7 月のご利用分からは決済額の 1%・最低 2 JPYC）を決済時に申し受けます。この利用料は店舗が負担し、お客様は表示額のみをお支払いになります。なお、クリエイターへのチップ送付では、ガス相当額（約 2 JPYC・決済額の 1% は適用しません）を、チップをお送りになるお客様にご負担いただきます。\n本改定により、月次後払いの利用料（6/9 のお知らせ）および JPYC ガス全額負担（6/5 のお知らせ）の内容は置き換えられます。決済の受け取りそのもの・通常決済（ガスあり）・USDC 経路は引き続き無料です。\n【無料範囲の補足（2026-09-24）】現在は、レジの JPYC 決済とモバイル注文は通常決済でも OpenPay 利用料の対象です。上記の通常決済の無料表記は、これらを除く通常決済に限ります。\n詳しくは利用規約をご確認ください。',
      en: 'For JPYC gasless payments, a per-payment OpenPay fee applies at settlement (about 2 JPYC for now; from the July 2026 usage period, 1% of the payment with a 2 JPYC minimum). The store bears this fee, and the customer pays only the displayed amount. For tips to creators, the gas-equivalent amount (about 2 JPYC; the 1% does not apply) is borne by the customer sending the tip.\nThis supersedes the monthly billed-in-arrears fee (announced 6/9) and the full gas sponsorship (announced 6/5). Receiving payments itself, standard (gas-on) payments, and the USDC route remain free.\n[Free-scope clarification, 2026-09-24] Register JPYC payments and mobile orders now incur an OpenPay usage fee even in standard mode. The standard-payment exemption above applies only outside those uses.\nSee the Terms of Service for details.',
    },
    link: { href: '/terms', labelJa: '利用規約を読む', labelEn: 'Read the Terms' },
  },
  {
    id: 'jpyc-map-added',
    date: '2026-06-10',
    category: 'feature',
    title: {
      ja: '「探す」に JPYC-MAP.com を追加しました',
      en: 'Added JPYC-MAP.com to Explore',
    },
    body: {
      ja: 'JPYC が使える店舗・サービスを地図から探せる JPYC-MAP.com を「探す」のリンク集に追加しました。',
      en: 'We added JPYC-MAP.com — a map for finding stores and services that accept JPYC — to the Explore directory.',
    },
    link: { href: '/explore', labelJa: '「探す」を開く', labelEn: 'Open Explore' },
  },
  {
    id: 'usage-fee-2026-07',
    date: '2026-06-09',
    category: 'pricing',
    title: {
      ja: '2026 年 7 月のご利用分から OpenPay 利用料を申し受けます',
      en: 'OpenPay usage fee starts with July 2026 usage',
    },
    body: {
      ja: 'ガスレス決済モードをご利用の店主向けに、当月のガスレス受領額の 1% を基準とした月額の利用料を、2026 年 7 月のご利用分から翌月以降にまとめて後払いで申し受けるとお知らせしていました。\n※ 2026-06-12 の料金改定により、本お知らせの内容は「決済 1 件ごとの利用料」へ置き換えられました。最新のお知らせ・利用規約をご確認ください。',
      en: 'We previously announced a monthly usage fee based on 1% of gasless receipts, billed in arrears starting with July 2026 usage.\nNote: superseded by the 2026-06-12 pricing revision, which replaces this with a per-payment fee. See the latest announcement and the Terms of Service.',
    },
    link: { href: '/terms', labelJa: '利用規約を読む', labelEn: 'Read the Terms' },
  },
  {
    id: 'jpyc-gasless-free',
    date: '2026-06-05',
    category: 'feature',
    title: {
      ja: 'JPYC のガス代を OpenPay が全額負担します（ガスレス決済）',
      en: 'OpenPay covers all JPYC gas (gasless payments)',
    },
    body: {
      ja: 'JPYC のガスレス決済で、ネットワーク手数料 (gas) を OpenPay が全額負担する運用を開始したとお知らせしていました。お客様が gas 用のネイティブトークンを用意せずに JPYC で支払える点は変わりません。\n※ 2026-06-12 の料金改定により、ガスの負担方式は「決済 1 件ごとの利用料」へ置き換えられました。最新のお知らせ・利用規約をご確認ください。',
      en: 'We previously announced that OpenPay covers JPYC gasless network fees in full. Customers can still pay in JPYC without holding a native gas token.\nNote: superseded by the 2026-06-12 pricing revision, which replaces this with a per-payment fee. See the latest announcement and the Terms of Service.',
    },
  },
];

/** date 降順 (新しい順) を保証して返す。同日は宣言順を保持 (stable sort)。 */
export function sortedNews(): readonly NewsItem[] {
  return [...NEWS_ITEMS].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** 1 つの言語に絞ったお知らせ (/news の一覧の部品に渡す形)。 */
export type NewsEntry = {
  id: string;
  date: string;
  category: NewsCategory;
  title: string;
  body: string;
  link?: { href: string; label: string };
};

/**
 * /news の server component (app/[locale]/news/page.tsx) が、新しい順・その言語の分だけにして一覧の部品へ渡す。
 * 何の波及を断つか: client の部品 (components/NewsList) が本ファイルを import すると、全件の ja/en の本文が /news の
 * First Load JS に入り、お知らせを足すたびに bundle 予算 (scripts/check-bundle-budget.mjs) を食う (2026-11-07 に
 * 258/259 kB)。server で絞って props で渡せば、本文は HTML (RSC の payload) に入るだけで JS には入らない。
 */
export function newsEntriesFor(locale: 'ja' | 'en'): readonly NewsEntry[] {
  return sortedNews().map((n) => ({
    id: n.id,
    date: n.date,
    category: n.category,
    title: n.title[locale],
    body: n.body[locale],
    ...(n.link ? { link: { href: n.link.href, label: locale === 'ja' ? n.link.labelJa : n.link.labelEn } } : {}),
  }));
}

// latestNewsId は lib/newsIndex.ts (本文を持たない索引) に移した。互換のため再 export。
export { latestNewsId } from './newsIndex';
