# KV の鍵の一覧

アプリが Upstash Redis (`UPSTASH_REDIS_REST_URL`、無ければ `KV_REST_API_URL`) に書く鍵の種類。`tests/lib/kvKeyDocs.test.ts` が、コードの中の鍵の形がこの表に
あることと、「backup」の列が `scripts/lib/kv-backup-core.mjs` の判定 (`isAllowedKey`) と同じことを検査する。

- 鍵を足したら、この表に 1 行足す。`<...>` は可変の部分。
- **backup** = 日次の archive に入るか (`docs/DEPLOY_CHECKLIST.md` §16.6)。`×` の鍵は、復元した DB には無い。
  利用者の記録を持つ鍵を足すときは、`PREFIXES` に入れるか、§16.6.3 の「archive に入らない記録」に戻し方を足す。
- test が見つけられないのは、既にある鍵の後ろに文字を足す・先頭の区切りを変数や大文字入りの
  名前で書く・`join` で組み立てる・共通の関数に scope を渡す書き方と、`NOT_KEYS` にある形と同じ鍵。見るのは `app/` と `lib/` の、
  `use client` でないファイルだけ。
  形がコードの中に 1 つも見つからない行は、test の `NOT_SEEN` に並べてある。新しく書くときは review で確かめる。

| 鍵 | 型 | 期限 | 中身 | backup |
|---|---|---|---|---|
| `handle:<handle>` | string | 無期限 | @handle の持ち主と受取設定・プロフィール・お店の設定 | × |
| `wallet:handles:<owner>` | list | 無期限 | 持ち主ごとの handle 一覧 | × |
| `shop:live:<handle>` | string | 無期限 | お店の当日の状態 (受付停止・品切れ等) | × |
| `shops:agent-index` | list | 無期限 | AI 向けお店一覧に載せる handle | × |
| `shops:summary:<handle>` | string | 無期限 | 公開用のお店の要約 | × |
| `shops:agent-delisted` | hash | 無期限 | 運営が一覧から外した handle → その時の持ち主 | × |
| `shops:agent-delisted:meta` | hash | 無期限 | 除外の時刻・操作者・理由 | × |
| `shops:agent-delisted:summary:<handle>` | string | 無期限 | 除外時点の要約 (復帰用) | × |
| `csvpass:exp:<wallet>` | string | 可変 (利用期限まで) | 買った CSV パスの期限 (ms) | × |
| `pro:exp:<wallet>` | string | 可変 (利用期限まで) | 買った Pro の期限 (ms) | × |
| `fee:current:<wallet>` | string | 可変 (利用期限まで) | 利用料の支払い済み期限・最後の期間と tx | × |
| `billing:paid:<merchant>:<period>` | string | 800日 | その月の利用料を払った txHash | × |
| `billing:settled:<chainId>:<txHash>` | string | lock 120秒 → 結果 400日 | 利用料 tx の二重使用防止と結果 | ○ |
| `payment:claimed:<chainId>:<txHash>` | string | 無期限 | 1 つの支払い tx をどの用途が使ったか。処理中 (`p:`) と確定 (`r:`) がある | ○ |
| `pro:used:<chainId>:<txHash>` | string | lock 120秒 → 結果 400日 | 購入 tx の lock と付与結果 (再送への応答) | × |
| `csvpass:used:<chainId>:<txHash>` | string | lock 120秒 → 結果 400日 | 購入 tx の lock と付与結果 (再送への応答) | × |
| `billing:revenue` | list | 無期限 (件数上限 trim) | 運営の利用料の入金台帳 | × |
| `billing:revenue:recorded:<chainId>:<txHash>` | string | 400日 | 台帳の二重記録防止 | × |
| `csvpass:revenue` | list | 無期限 (件数上限 trim) | 販売の入金台帳 | × |
| `csvpass:revenue:recorded:<chainId>:<txHash>` | string | 400日 | 台帳の二重記録防止 | × |
| `pro:revenue` | list | 無期限 (件数上限 trim) | 販売の入金台帳 | × |
| `pro:revenue:recorded:<chainId>:<txHash>` | string | 400日 | 台帳の二重記録防止 | × |
| `meter:<yyyy-mm>:<merchant>` | list | 400日 (上限 1万件 trim) | 利用料計算の元になる中継額 | × |
| `billing:merchants:<yyyy-mm>` | list | 400日 | その月に meter がある店の一覧 | × |
| `billing:midx:<yyyy-mm>:<merchant>` | string | 400日 | 一覧の重複防止 | × |
| `tipmsg:<to>` | list | 180日 (受信ごとに延長・200件)・180日を過ぎた行は日次の cron が落とす | 投げ銭に添えたメッセージ (受取人の受信箱) | × |
| `freee:tok:<wallet>` | string | 無期限 | freee の OAuth トークン (暗号化) | × |
| `freee:meta:<wallet>` | string | 無期限 | 連携した事業所 | × |
| `freee:map:<wallet>` | string | 無期限 | 勘定科目などの対応設定 | × |
| `freee:refresh:<wallet>` | string | 30秒 | トークン更新 lock | × |
| `freee:state:<state>` | string | 600秒 | OAuth state | × |
| `freee:synced:<wallet>:<txHash\|id>` | string | pending 300秒 → 取引ID は無期限 | freee へ計上済みの取引 (二重計上防止) | × |
| `siwe:sess:<token>` | string | 7日 | ログインセッション | × |
| `siwe:nonce:<nonce>` | string | 600秒 | SIWE nonce | × |
| `agent:bound:<address>` | string | 無期限 | agent ウォレット → 持ち主 | ○ |
| `agent:owner:<owner>` | string | 無期限 | 持ち主 → agent 一覧 | ○ |
| `agent:proof:nonce:<address>:<nonce>` | string | 300秒 | 署名用 nonce | × |
| `agent:activity:budget:m:<window>` | string | 120秒 | 外部 API 呼出しの全体予算 | × |
| `agent:activity:budget:d:<window>` | string | 2日 | 外部 API 呼出しの全体予算 | × |
| `order:list:<merchant>` | list | 72時間 (受注ごとに延長・200件) | お店の受注 (品目・受渡し状況) | × |
| `order:call:<merchant>` | list | 30分 (呼び出しごとに延長・30件) | 店員呼び出し | × |
| `order:call:cooldown:<handle>:<table>` | string | 30秒 | 呼び出し連打防止 | × |
| `order:call:count:order:<merchant>:<order>` | string | 2時間 | 注文ごとの呼び出し回数。order は URL エンコードした注文 ID と txHash の組 | × |
| `order:call:count:handle:<handle>` | string | 300秒 | お店ごとの呼び出し回数 | × |
| `order:used:<chainId>:<txHash>` | string | pending 120秒 → done 7日 | 受注の二重登録防止 | × |
| `order:used:auth:<chainId>:<token>:<authorizer>:<nonce>` | string | pending 120秒 → done 7日 | 署名単位の二重登録防止 | × |
| `order:sv:<statusToken>` | string | 72時間 | 客の注文状況ページ → 受注 | × |
| `order:optoken:<merchant>` | string | 無期限 | 厨房端末用の操作トークン | × |
| `order:optoken:rev:<token>` | string | 無期限 | トークン → 店の逆引き | × |
| `order:agentres:<chainId>:<token>:<authorizer>:<nonce>` | string | 24時間 | agent 注文の予約 (内容の snapshot) | × |
| `order:agentbinding:<identity>` | string | 24時間 | 支払いの識別子 (`x402:redelivery:<sha256>`) → 予約 | × |
| `order:agentattempt:<chainId>:<token>:<authorizer>:<nonce>` | string | 24時間 (予約の残り) | 支払い試行の担当者 | × |
| `order:agentsettlement:<chainId>:<token>:<authorizer>:<nonce>` | string | 予約の残り (≤24時間) | 決済結果の控え | × |
| `order:used:agent:<chainId>:<token>:<authorizer>:<nonce>` | string | pending 120秒 → 完了は無期限 | agent 注文の完了記録 (digest) | × |
| `order:agenttx:<chainId>:<txHash>` | string | 7日 | この tx は agent 注文という印 | × |
| `push:subs:<wallet>` | string | 90日 (利用で延長) | Web Push の購読 | × |
| `push:pending:<wallet>:<kind>` | string | 24時間 | 未通知の件数 | × |
| `push:coalesce:<wallet>:<kind>` | string | 60秒 | 通知のまとめ lock | × |
| `relay:idem:<chainId>:<from>:<nonce>` | string | 1800秒 | 中継の二重送信防止と txHash | × |
| `x402fac:idem:<chainId>:<from>:<nonce>` | string | 1800秒 | 中継の二重送信防止と txHash | × |
| `csvpassrelay:idem:<chainId>:<from>:<nonce>` | string | 1800秒 | 中継の二重送信防止と txHash | × |
| `relay:recover:idem:<chainId>:<from>:<nonce>` | string | 1800秒 | 中継の二重送信防止と txHash | × |
| `relay:txhint:<chainId>:<from>:<nonce>` | string | 7日 | 状況照会用の txHash 控え | × |
| `relay:rl:<key>` | list | 120秒 | sliding window の時刻列 | × |
| `rl:read:<key>:<bucket>` | string | 窓×2 | 固定窓の rate limit (key は呼び出し側が決める) | × |
| `iprl:v1:<scope>:<ipHash>` | string | 窓秒 | IP ごとの rate limit (scope は呼び出し側が決める) | × |
| `relay:budget:<chainId>:<yyyymmdd>` | string | 2日 | 日次の中継件数枠 | × |
| `relay:subfloor:budget:<chainId>:<yyyymmdd>` | string | 2日 | 低回収 settle の日次枠 | × |
| `relay:subfloor:payer:<chainId>:<payer>:<yyyymmdd>` | string | 2日 | 払い元の日次上限 | × |
| `relay:budget-alert:<chainId>:<day>:<level>` | string | 2日 | 警告の 1 回化 | × |
| `relay:fee-avoid:<month>:<chainId>:<receiver>:count` | string | 100日 | 手数料回避の監視 | × |
| `relay:fee-avoid:<month>:<chainId>:<receiver>:avoided_cjpyc` | string | 100日 | 手数料回避の監視 | × |
| `relay:fee-avoid:<month>:<chainId>:<receiver>:warned` | string | 100日 | 手数料回避の監視 | × |
| `relay:move:<month>:<chainId>:<dest>:<sender>` | string | 100日 | 売上移動の監視 | × |
| `relay:move:<month>:<chainId>:<dest>:senders` | string | 100日 | 売上移動の監視 | × |
| `relay:move:<month>:<chainId>:<dest>:warned` | string | 100日 | 売上移動の監視 | × |
| `relay:status:narrow:[<scope>:]once:<chainId>:<from>:<nonce>` | string | 30秒 | 探索の重複防止 | × |
| `relay:status:narrow:[<scope>:]budget:<chainId>:<window>` | string | 120秒 | 探索の予算 | × |
| `x402fac:reservation:v1:<chainId>:<from>:<nonce>` | string | 可変 (署名の validBefore まで) | 署名の予約 | × |
| `x402fac:binding:v1:<chainId>:<from>:<nonce>` | string | 1800秒 | settle と照会の対応 | × |
| `x402:resource:<id>` | string | 無期限 | facilitator の掲載 (持ち主・URL・価格) | × |
| `x402:merchant:<wallet>:resources` | list | 無期限 | 持ち主の掲載一覧 | × |
| `x402:resources:index` | list | 無期限 | 公開カタログ | × |
| `x402:resources:pending` | list | 無期限 | 公開待ちと、運営が非公開にした掲載 | × |
| `x402:resource:urlclaim:<sha256>` | string | 無期限 | URL の先取り権 (掲載 id) | × |
| `x402:hidden-url:<sha256>` | string | 30日 | 違反で隠した URL の台帳 | × |
| `x402:fpverify:<path>` | string | 無期限 | 自社掲載の再検証状態 | × |
| `reverify:cursor` | string | 無期限 | 再検証の続き位置 | × |
| `reverify:lock` | string | 300秒 | cron lock | × |
| `x402:bazaar:<resourceId>` | string | 無期限 | 掲載の発見用メタ | × |
| `x402:settlement:<id>` | string | 400日 (期限の無い古い記録には日次の cron が付ける) | facilitator の決済記録 | × |
| `x402:settlements:index` | list | 無期限 (日次の cron が片づけると消える) | 期限を付ける前の決済記録の id 一覧。今は書かない | × |
| `x402:settle:ledger:<yyyy-mm>` | list | 400日 (5000件 trim) | 決済台帳 | ○ |
| `x402:settle:payer:<payer>` | list | 400日 (支払いごとに延長・201件) | 払い手の購入履歴 | ○ |
| `x402:funnel:<day>` | hash | 180日 | 日次の集計 | × |
| `x402:redelivery:<sha256>` | string | 1800秒 (確定した時に張り直す) | 支払いごとの処理中の記録と、払い済みの再配信用の控え | × |
| `x402:vanilla:claim:<sha256>` | string | 1800秒 (Arc は 900秒・settle の直前に 604900秒へ延長) | 署名 ↔ resource の束縛 | × |
| `x402:relay:arc:v1:<sha256>` | string | 処理中 900秒 / 済み 604900秒 | 処理中か済みの印。済みには結果が分からない場合も入るので、決済の証拠には使えない | × |
| `x402:arc:funds:v1:<sha256>` | hash | 330秒 | Arc の支払い者ごとの、処理中の金額 (field = nonce、値 = 期限・金額・持ち主・乱数)。鍵はハッシュで、アドレスは入れない | × |
| `x402:hosted:<id>` | string | 無期限 | 出品者の商品 (持ち主・価格・販売状態) | ○ |
| `x402:hosted:owner:<wallet>` | list | 無期限 | 出品者の商品一覧 | ○ |
| `x402:hosted:<id>:content:<rev>` | string | 無期限 | 販売する本文 (購入者が受け取る物) | ○ |
| `x402:hosted:seller:<wallet>` | string | 無期限 | 特商法などの出品者表示 | ○ |
| `x402:hosted:store:index` | zset | 無期限 | ストア一覧の並び | ○ |
| `x402:hosted:store:blocklist` | set | 無期限 | 運営が手で SADD する除外 id (コードに書込みなし) | ○ |
| `x402:hosted:<id>:license:stock` | string | 無期限 | 発行上限・予約数・販売数 | ○ |
| `x402:hosted:<id>:license:reservation:<salt>` | string | 無期限 | 購入ごとの在庫の押さえ | ○ |
| `x402:hosted:<id>:license:payer:<payer>` | string | 無期限 | 払い手ごとの押さえ数 | ○ |
| `store:license:holds` | zset | 無期限 | 未決の押さえの索引 | ○ |
| `store:license:ob:<paymentKey>` | string | 無期限 | 購入者へ NFT を発行する義務 | ○ |
| `store:license:ob:index` | zset | 無期限 | 義務の索引 (due の再生成元) | ○ |
| `store:license:due` | zset | 無期限 | worker の実行予定 | ○ |
| `store:license:registration:<productId>` | string | 無期限 | チェーン登録ジョブ | ○ |
| `store:license:registration:index` | zset | 無期限 | ライセンス商品の一覧 (保有照会にも使う) | ○ |
| `store:license:worker:lock` | string | 55秒 | worker lock | × |
| `store:license:worker:active` | string | 無期限 (完了で DEL) | 送信中のジョブ | ○ |
| `store:license:repair:hold` | string | 無期限 | 修復の走査位置 | ○ |
| `store:license:repair:mint` | string | 無期限 | 修復の走査位置 | ○ |
| `store:license:repair:registration` | string | 無期限 | 修復の走査位置 | ○ |
| `store:license:repair:quarantine` | zset | 無期限 | 壊れたジョブの隔離 (人が見る) | ○ |
| `store:license:verify:rpc` | zset | 70秒 (lease 60秒) | RPC 同時実行枠 | × |
| `store:license:rights:rpc` | zset | 70秒 (lease 60秒) | RPC 同時実行枠 | ○ |
| `store:license:rights:resend:rpc` | zset | 70秒 (lease 60秒) | RPC 同時実行枠 | ○ |
| `store:delivery:rpc` | zset | 70秒 (lease 60秒) | RPC 同時実行枠 | × |
| `store:license:verify:cache:<defHash>:<address>` | string | 60秒 | 権利照会の cache | ○ |
| `store:intent:<intentSalt>` | string | 見積 720秒 → 署名後は無期限 (PERSIST) | 購入の進行と支払い内容 | ○ |
| `store:intent:pending` | zset | 無期限 | 未確定の購入の索引 | ○ |
| `store:intent:quarantine` | zset | 無期限 | 隔離した購入 | ○ |
| `store:own:<payer>:<resourceId>` | string | 無期限 | 購入者の所有権 (grant 一覧) | ○ |
| `store:lib:<payer>` | zset | 無期限 | 購入者のライブラリ | ○ |
| `store:purchase:<chainId>:<txHash>` | string | 無期限 | 購入の受領記録 | ○ |
| `store:purchases:<resourceId>` | string | 無期限 | 販売数の表示用カウンタ | ○ |
| `store:quote:rl:wallet:<payer>:<ipHash>` | string | 60秒 | 見積の rate limit | × |
| `store:quote:rl:resource:<resourceId>` | string | 60秒 | 見積の rate limit | × |
| `store:quote:rl:ip:<ipHash>` | string | 60秒 | 見積の rate limit | × |
| `store:usdc:intent:<intentSalt>` | string | 見積 720秒 → 署名後は無期限 (PERSIST) | USDC 購入の進行と支払い内容 | ○ |
| `store:usdc:nonce:<nonce>` | string | 720秒 → 署名後は無期限 (PERSIST) | nonce → intent | ○ |
| `store:usdc:intent:pending` | zset | 無期限 | 未確定の索引 | ○ |
| `store:usdc:intent:quarantine` | zset | 無期限 | 隔離 | ○ |
| `store:rail:active:<payer>:<resourceId>:<rev>` | string | 7日 / 選択後 30日 | 進行中の支払い方法の選択 | ○ |
| `store:rail:intent:<intentSalt>` | string | 7日 / 30日 | intent → 親 | ○ |
| `store:rail:parent:<parentId>` | string | 無期限 | 選択の監査用保存 | ○ |
| `store:fx:usdc-jpy:cache:v1` | string | 60秒 | 為替 cache | ○ |
| `store:fx:usdc-jpy:lkg:v1` | string | 24時間 | 直近の正常レート | ○ |
| `storehandoff:v1:<id>` | string | 600秒 | 店頭端末の受け渡し | × |
| `storehandoff:v1:<id>:auth` | string | 受け渡しの残り時間 (600秒まで) | 預かった署名、または締め切りの印 | × |
| `storehandoff:v1:<id>:tx` | string | 受け渡しの残り時間 (600秒まで) | 端末が送った txHash | × |
| `storehandoff:v1:nonce:<chainId>:<token>:<from>:<nonce>` | string | 署名の validBefore まで | 署名 → 受け渡し id | × |
| `directory:verification` | string | 無期限 | ディレクトリの検証結果 | × |
| `jpyc:activity:polygon:lock` | string | 55秒 | cron lock | × |
| `jpyc:activity:polygon:newest` | string | 30時間 | 最新の bucket 番号 | × |
| `jpyc:activity:polygon:b:<index>` | string | 30時間 | 送金集計 (チェーンから再取得可) | × |
| `metrics:<yyyy-mm>:<kind>` | string | 無期限 | 月次カウンタ | × |
| `images:upload:global:<day>` | string | 2日 | 画像アップロードの全体上限 | × |
| `creator-store:delivery:ticket:<address>` | string | 60秒 | 受取チケットの回数制限 | × |
| `openpay:payments:log` | list | 35日 (書き込みごとに延長・20000件 trim)・90日を過ぎた行は日次の cron が落とす | 支払いの記録 (運営用の export API で使う) | × |
| `openpay:payments:log:<day>` | list | 400日 (付いていない鍵もありうる)・日次の cron が DEL | 2026-09-03〜09-23 に書いた同じ記録の控え。今は書かない | × |
| `logpay:budget:<day>` | string | 2日 | 記録の日次予算 | × |
| `logpay:budget-warn:<day>` | string | 2日 | 警告の 1 回化 | × |
