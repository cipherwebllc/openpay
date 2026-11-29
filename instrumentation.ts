import type { DataCollection } from '@sentry/core';
import { sentryEnvironment } from '@/lib/sentryEnvironment';
import { SENTRY_SERVER_IGNORE_ERRORS } from '@/lib/sentryServerIgnoreErrors';
import {
  scrubSentryServerEvent,
  scrubSentryServerTransaction,
} from '@/lib/telemetryRedaction';

// SDK が採る項目。dataCollection を渡すと、SDK は書かなかった項目を「全部採る」にする (@sentry/core の
// resolveDataCollectionOptions・渡さないときの sendDefaultPii なしの控えめな既定には戻らない)。urlQueryParams だけを
// 書いていた間は、cookie の値 (サインインのセッション) と接続元の IP が event と transaction に載っていた。
// なので、採らない項目を全部ここに書く。型を付けるのは、名前の書き違いを typecheck で落とすため
// (Sentry.init へ spread で渡す object は、余分な名前を検査されない)。
// 書いていない項目は SDK の既定のまま: graphQL (document・variables とも採る設定のまま。Node では Graphql の integration が
// 既定で登録されるが、この repo に GraphQL を実行する所が無いので、計測される対象が無い)・stackFrameVariables
// (includeLocalVariables を渡していないので採られない)・frameContextLines (stack の前後の source の行数)。
const sentryDataCollection: DataCollection = {
  // 接続元の IP を user.ip_address に入れない。request.headers からは、SDK が IP を読む header (x-forwarded-for・
  // cf-connecting-ip など 12 個) だけを SDK が外す。
  userInfo: false,
  // cookie を request.cookies・request.headers.cookie・span の属性に入れない。
  cookies: false,
  // span の属性 (http.request.header.*・http.response.header.*) に header を載せない。残す header だけを選んで載せる設定は
  // SDK に無い: allow / deny は名前の部分一致で比べるので (@sentry/core の filterKeyValueData.js)、残す一覧
  // (lib/telemetryRedaction.ts の KEPT_REQUEST_HEADER_NAMES) を allow に渡すと、origin が x-original-forwarded-for を、
  // host が x-forwarded-host を通す。request.headers は下の sentryRequestDataOptions で採る。
  httpHeaders: false,
  // 本文を採らない。この版の SDK でこの項目を読むのは使っていない計測 (server action の wrapper・tRPC) だけで、
  // 受けた request の本文は下の httpIntegration の maxIncomingRequestBodySize: 'none' が止めている。
  httpBodies: [],
  // SDK が query_string / url.query を生成する入口を止める。
  urlQueryParams: false,
  // 今は使っていないが、AI の SDK・DB の client を足したときに、入力と出力・query の値が既定で載らないようにする。
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
};

// RequestData integration (event.request を作る) に渡す。httpHeaders: false は span の属性だけでなく request.headers も
// 丸ごと外すので、そのままでは user-agent などの残す header まで Sentry から消える。include.headers: true で、
// この integration だけが request.headers を採る。span の属性に載らないままなのは、今の transaction の方式に限る:
// traceLifecycle: 'stream' にすると、SDK (RequestData の processSegmentSpan) は同じ設定で採った header を segment span の
// 属性にも付ける。今の設定ではその道は動かない。その道は span を transaction に入れずに直接送るので、beforeSend と
// beforeSendTransaction (scrubber) を通らない。traceLifecycle: 'stream' にするときは、span 用の絞り込みを
// beforeSendSpan: withStreamedSpan(...) で渡す必要がある (普通の関数を渡すと stream にならない・@sentry/core の
// tracing/spans/beforeSendSpan.js・captureSpan.js)。採った request.headers から SDK が外すのは
// cookie と、SDK が IP を読む 12 個だけで、ほかを外す設定は SDK に無い。残す一覧に無い header (Next.js が middleware の
// Set-Cookie を写した x-middleware-set-cookie・SDK が読まない IP の header など) は、scrubber (scrubSentryServerEvent)
// だけが落とす。Node と edge の両方の init に渡す (同じ名前の integration は既定を置き換える)。
const sentryRequestDataOptions = { include: { headers: true } };

const sentryPrivacyOptions = {
  // SDK が採る入口を止め (dataCollection)、scrubber は既存 event や SDK 由来の別表現を落とす二段構えにする。
  dataCollection: sentryDataCollection,
  beforeSend: scrubSentryServerEvent,
  beforeSendTransaction: scrubSentryServerTransaction,
};

// こちらの不具合でない server の error を Sentry に送らない (一覧と理由は lib/sentryServerIgnoreErrors.ts)。
const sentryServerFilterOptions = {
  ignoreErrors: [...SENTRY_SERVER_IGNORE_ERRORS],
};

// Next.js のサーバーサイド instrumentation エントリ。
// runtime ごとに Sentry の SDK サブセットを動的読込する。
export async function register(): Promise<void> {
  const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
  if (!dsn) {
    // production で DSN 未設定 = alert rule (DEPLOY_CHECKLIST §3.2) が永遠に
    // 発火しない silent failure。Vercel function logs に visible warn を残し
    // 設定漏れを検知可能にする。dev / test では noisy なので production 限定。
    if (process.env.NODE_ENV === 'production') {
      console.warn(
        '[sentry] NEXT_PUBLIC_SENTRY_DSN not set in production — server/edge events will NOT be sent. Configure in Vercel project env vars (see docs/DEPLOY_CHECKLIST.md §8).',
      );
    }
    return;
  }

  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const Sentry = await import('@sentry/nextjs');
    Sentry.init({
      dsn,
      // Vercel の Node 実行環境は VERCEL=1 を持つ (build・runtime とも)。無いのは手元の dev / next start だけ
      // なので local-<network> にして本番の通知に混ぜない。edge は VERCEL の有無を確かめていないので変えない
      // (本番を local と誤って付けて通知から漏らす方が害が大きい)。
      environment: sentryEnvironment(process.env.NEXT_PUBLIC_NETWORK_ENV, !process.env.VERCEL),
      tracesSampleRate: 1.0,
      ...sentryPrivacyOptions,
      ...sentryServerFilterOptions,
      // 受けた request の本文を event に採らない (既定の 'medium' は約 10 KB まで採る)。出品の有料の本文・納品 URL・
      // 署名などを第三者 (Sentry) へ波及させない。lib/telemetryRedaction.ts でも request.data を消す (二段構え)。
      // disableIncomingRequestSpans は @sentry/nextjs の既定の Http の設定 (受けた request は Next.js が計測する・二重にしない)。
      // 同じ名前の integration を渡すと既定を置き換えるので、既定の値も一緒に書く。
      integrations: [
        Sentry.httpIntegration({ disableIncomingRequestSpans: true, maxIncomingRequestBodySize: 'none' }),
        Sentry.requestDataIntegration(sentryRequestDataOptions),
      ],
    });
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    const Sentry = await import('@sentry/nextjs');
    Sentry.init({
      dsn,
      environment: process.env.NEXT_PUBLIC_NETWORK_ENV ?? 'unknown',
      tracesSampleRate: 1.0,
      ...sentryPrivacyOptions,
      ...sentryServerFilterOptions,
      integrations: [Sentry.requestDataIntegration(sentryRequestDataOptions)],
    });
  }
}

export async function onRequestError(...args: Parameters<typeof import('@sentry/nextjs').captureRequestError>) {
  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return;
  const Sentry = await import('@sentry/nextjs');
  Sentry.captureRequestError(...args);
}
