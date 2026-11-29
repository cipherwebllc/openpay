// @vitest-environment node
// 本物の Sentry の SDK (@sentry/nextjs の server の build) に instrumentation.ts の nodejs の設定をそのまま渡し、受けた
// request の cookie の値と接続元の IP が、error の event と transaction のどちらにも載らないことと、送られる header が
// 「残す一覧」のものだけであることを見る。
// 差し替えるのは送信 (transport) だけ。beforeSend / beforeSendTransaction は、scrubber に渡る前の event の写しを取ってから
// 本物の scrubber を呼ぶ: 写し = 一段目 (dataCollection) だけの結果・送信の中身 = 二段目 (scrubber) まで通した結果。
// SDK は、dataCollection を渡すと書かなかった項目を「全部採る」にする (この test は、その既定が変わっても落ちる)。
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Envelope, Event } from '@sentry/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ envelopes: [] as unknown[], beforeScrub: [] as unknown[] }));

// scrubber に渡る前の event の、request の情報が載る欄の写し (event の全体は JSON にできない欄を持つ)。
function snapshot(event: Event): unknown {
  const { type, request, user, contexts, spans, exception, message, extra, tags, breadcrumbs } = event;
  return JSON.parse(JSON.stringify({ type, request, user, contexts, spans, exception, message, extra, tags, breadcrumbs }));
}

vi.mock('@sentry/nextjs', async () => {
  // server の build (package.json の exports の node の条件) を require で読む。vitest の import は別の入口に解決される。
  const { createRequire } = await import('node:module');
  const sdk = createRequire(import.meta.url)('@sentry/nextjs') as typeof import('@sentry/nextjs');
  type Options = NonNullable<Parameters<typeof sdk.init>[0]>;
  return {
    ...sdk,
    init: (options: Options) =>
      sdk.init({
        ...options,
        beforeSend: (event, hint) => {
          seen.beforeScrub.push(snapshot(event));
          return options.beforeSend!(event, hint);
        },
        beforeSendTransaction: (event, hint) => {
          seen.beforeScrub.push(snapshot(event));
          return options.beforeSendTransaction!(event, hint);
        },
        transport: () => ({
          send: async (envelope: Envelope) => {
            seen.envelopes.push(envelope);
            return { statusCode: 200 };
          },
          flush: async () => true,
        }),
      }),
  };
});

import * as Sentry from '@sentry/nextjs';
import { getClient, httpHeadersToSpanAttributes } from '@sentry/core';
import { KEPT_REQUEST_HEADER_NAMES, KEPT_RESPONSE_HEADER_NAMES } from '@/lib/telemetryRedaction';

const COOKIE = 'siwe-session-cookie-value-must-not-leak';
// middleware が設定した cookie の値 (next-intl が言語を切り替えたときの NEXT_LOCALE)。Next.js はこれを後段の request の
// header (x-middleware-set-cookie・set-cookie) へ写す。
const MIDDLEWARE_COOKIE = 'middleware-set-cookie-value-must-not-leak';
const MIDDLEWARE_SET_COOKIE = `NEXT_LOCALE=${MIDDLEWARE_COOKIE}; Path=/; SameSite=lax`;
const IP = '203.0.113.9';
// SDK が IP を読む header。userInfo: false のとき、SDK が request.headers から外す。
const IP_HEADERS_SDK_REMOVES = {
  'cf-connecting-ip': IP,
  'X-Forwarded-For': `${IP}, 10.0.0.1`,
  'x-real-ip': IP,
  'x-vercel-forwarded-for': IP,
  forwarded: `for=${IP};proto=https`,
  'True-Client-IP': IP,
};
// SDK が IP を読まない header (Vercel・Cloudflare・Envoy・Netlify・App Engine・AppSync)。SDK は request.headers から外さない
// (外す設定も無い)。残す一覧に無いので、scrubber が落とす。
const IP_HEADERS_SDK_KEEPS = {
  'x-vercel-proxied-for': IP,
  'CF-Connecting-IPv6': `::ffff:${IP}`,
  'x-envoy-external-address': IP,
  'x-nf-client-connection-ip': IP,
  'x-appengine-user-ip': IP,
  'x-appengine-remote-addr': IP,
  'x-amzn-remote-ip': IP,
};
// 手で付ける span の属性。今の設定の SDK は header の属性を作らないので、scrubber だけを通る形を
// 手で作る。一段目の検査からは外し、送信の中身に残らないことだけを見る (値は上の定数と別にしてある)。
const HAND_SET_COOKIE = 'hand-set-response-cookie-value-must-not-leak';
const HAND_SET_IP = '192.0.2.77';
const HAND_SET_DOTTED = 'dotted-header-value-must-not-leak';
const HAND_SET_TRACE_DATA = {
  'http.response.header.set-cookie': `NEXT_LOCALE=${HAND_SET_COOKIE}; Path=/`,
  'http.response.header.x_envoy_external_address': HAND_SET_IP,
  'http.response.header.content-type': 'application/json',
  // header accept.extra か、header accept の副の名前 extra かを区別できない属性 (残す accept の名前で通さない)。
  'http.request.header.accept.extra': HAND_SET_DOTTED,
};

type SentEvent = Event & { type?: string };

function sentEvents(): SentEvent[] {
  return (seen.envelopes as Envelope[]).flatMap((envelope) =>
    envelope[1]
      .filter(([header]) => header.type === 'event' || header.type === 'transaction')
      .map(([, payload]) => payload as SentEvent),
  );
}

// span の属性のうち header の形のもの: [向き, header の名前 (小文字・`_` は `-`)]。名前は接頭辞の後ろの全部で、scrubber と
// 同じく `.` で切らない (http.request.header.accept.extra を accept として残す一覧に通さない)。
function headerAttributes(data: Record<string, unknown> | undefined): Array<[string, string]> {
  return Object.keys(data ?? {}).flatMap((key) => {
    const match = /^http\.(request|response)\.header\.(.*)$/s.exec(key.toLowerCase());
    return match ? [[match[1], match[2].replace(/_/g, '-')] as [string, string]] : [];
  });
}

describe('本物の Sentry の SDK を通した、受けた request の header・cookie・接続元の IP (instrumentation.ts の nodejs の設定)', () => {
  let server: http.Server;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://public@o0.ingest.sentry.io/1');
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { register } = await import('@/instrumentation');
    await register();

    server = http.createServer((req, res) => {
      // Next.js の resolve-routes.js と同じ: middleware の応答の Set-Cookie を後段の req.headers へ写す (1 個なら文字列)。
      // x-middleware-set-cookie は、下の request が header として送る (受けた時点の header にも載せるため)。
      (req.headers as Record<string, string>)['set-cookie'] = MIDDLEWARE_SET_COOKIE;
      // Next.js の root span の代わり。@sentry/nextjs は受けた request の header を root span の属性にする
      // (common/utils/addHeadersAsAttributes.js と同じ呼び方・httpHeaders: false のときは何も付かない)。
      Sentry.startSpan({ name: 'GET /api/x', op: 'http.server', forceTransaction: true }, (span) => {
        span.setAttributes(httpHeadersToSpanAttributes(req.headers as Record<string, string>, getClient()!.getDataCollectionOptions()));
        span.setAttributes(HAND_SET_TRACE_DATA);
        Sentry.startSpan({ name: 'child' }, () => undefined);
        Sentry.captureException(new Error('boom-in-handler'));
      });
      // instrumentation.ts の onRequestError と同じ入口。
      Sentry.captureRequestError(
        new Error('boom-request-error'),
        { path: '/api/x?q=1', method: 'GET', headers: req.headers as Record<string, string> },
        { routerKind: 'App Router', routePath: '/api/x', routeType: 'route' },
      );
      res.end('ok');
    });
    // 起動の失敗 (listen EPERM など) は、その error でここを落とす (hook の timeout まで待たせない)。
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/x?q=1',
          headers: {
            ...IP_HEADERS_SDK_REMOVES,
            ...IP_HEADERS_SDK_KEEPS,
            cookie: `__Host-op_sess=${COOKIE}; plain_pref=${COOKIE}`,
            'x-middleware-set-cookie': MIDDLEWARE_SET_COOKIE,
            // 残す一覧の header。
            'user-agent': 'sentry-pii-test/1',
            'content-type': 'application/json',
            accept: '*/*',
            referer: 'https://ref.example/from/path?t=1',
            'x-vercel-ip-country': 'JP',
            'cf-ipcountry': 'JP',
            // 残す一覧に無い header (国より細かい位置・Vercel と Cloudflare が付けない国の header・でたらめな名前)。
            'x-vercel-ip-city': 'Tokyo',
            'X-Azure-ClientIP-Country': 'JP',
            'x-totally-made-up': 'anything',
            // `.` を含む名前の header (RFC 9110 の token は `.` を含められる)。手で付ける属性 (accept.extra) と名前を分け、
            // SDK がこの header を自動で属性にする回帰が、手で付けた属性に隠れないようにする。
            'accept.from-request': 'anything',
          },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      request.on('error', reject);
      request.end();
    });
    // 送信待ちが時間内に終わらなかったら、ここで落とす (起動の失敗と見分ける)。
    expect(await Sentry.flush(5000), 'Sentry.flush が 5 秒以内に終わらなかった').toBe(true);
  });

  afterAll(async () => {
    await Sentry.close();
    // 起動に失敗したときに、ここの error で元の失敗を隠さない。
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('error の event と transaction の両方が送られ、残す一覧の header を request.headers に持つ (空振りでないこと)', () => {
    const events = sentEvents();
    expect(events.filter((event) => event.type === 'transaction')).toHaveLength(1);
    // error は 2 件 (span の中の captureException と captureRequestError)。hook が投げると SDK は自分の error を hook を
    // 通さずに送るので、件数が増えていないことも見る。
    expect(events.filter((event) => event.type !== 'transaction').map((event) => event.exception?.values?.[0]?.value).sort()).toEqual([
      'boom-in-handler',
      'boom-request-error',
    ]);
    for (const event of events) {
      expect(event.request?.method).toBe('GET');
      // httpHeaders: false だけだと request.headers ごと無くなる。requestDataIntegration の include.headers: true で残る。
      expect(event.request?.headers).toMatchObject({
        'user-agent': 'sentry-pii-test/1',
        'content-type': 'application/json',
        accept: '*/*',
        referer: 'https://ref.example',
        'x-vercel-ip-country': 'JP',
        'cf-ipcountry': 'JP',
      });
    }
  });

  it('一段目 (dataCollection): SDK は cookie を採らず、user.ip_address を入れず、span の属性に header の値を生で載せない', () => {
    expect(seen.beforeScrub.length).toBe(sentEvents().length);
    for (const event of seen.beforeScrub as SentEvent[]) {
      expect(JSON.stringify(event)).not.toContain(COOKIE);
      expect(event.request?.cookies).toBeUndefined();
      expect(event.user?.ip_address).toBeUndefined();
      const headers = Object.entries(event.request?.headers ?? {});
      const names = headers.map(([name]) => name.toLowerCase());
      expect(names).not.toContain('cookie');
      // SDK が IP を読む header は、SDK が request.headers から外す。
      for (const name of Object.keys(IP_HEADERS_SDK_REMOVES)) expect(names).not.toContain(name.toLowerCase());
      // span の属性: httpHeaders: false なので、SDK は header の属性を 1 つも作らない (root と子の span)。手で付けた属性は
      // 除く。SDK が user-agent やでたらめな名前の header を span に採るようになったら、ここで落ちる。
      const traceData = Object.fromEntries(
        Object.entries(event.contexts?.trace?.data ?? {}).filter(([key]) => !(key in HAND_SET_TRACE_DATA)),
      );
      expect(headerAttributes(traceData)).toEqual([]);
      for (const span of event.spans ?? []) expect(headerAttributes(span.data)).toEqual([]);
      expect(JSON.stringify(traceData)).not.toContain(IP);
      expect(JSON.stringify(traceData)).not.toContain(MIDDLEWARE_COOKIE);
      // request.headers: 一段目では、残す一覧に無い header も残る (SDK に外す設定が無い)。生の IP や middleware の cookie の
      // 値が残っていても、SDK が外さないと分かっている header に限る (二段目が落とす)。SDK が先に消すようになっても落ちない。
      const sdkKeeps = Object.keys(IP_HEADERS_SDK_KEEPS).map((name) => name.toLowerCase());
      for (const [name, value] of headers) {
        if (value.includes(IP)) expect(sdkKeeps).toContain(name.toLowerCase());
        if (value.includes(MIDDLEWARE_COOKIE)) expect(['set-cookie', 'x-middleware-set-cookie']).toContain(name.toLowerCase());
      }
    }
    // 子の span が写しに入っている (上の「子の span に header の属性が無い」が空振りでないこと)。
    const transaction = (seen.beforeScrub as SentEvent[]).find((event) => event.type === 'transaction')!;
    expect(transaction.spans?.map((span) => span.description)).toContain('child');
  });

  it('送信の中身 (二段目の scrubber まで): cookie の値も接続元の IP も残らず、header は残す一覧のものだけ', () => {
    const sent = JSON.stringify(seen.envelopes);
    for (const leak of [COOKIE, MIDDLEWARE_COOKIE, IP, HAND_SET_COOKIE, HAND_SET_IP, HAND_SET_DOTTED]) {
      expect(sent).not.toContain(leak);
    }
    for (const event of sentEvents()) {
      expect(event.request?.cookies).toBeUndefined();
      expect(event.user?.ip_address).toBeUndefined();
      for (const name of Object.keys(event.request?.headers ?? {})) {
        expect(KEPT_REQUEST_HEADER_NAMES.has(name.toLowerCase()), `request.headers の ${name}`).toBe(true);
      }
      for (const [direction, name] of headerAttributes(event.contexts?.trace?.data)) {
        const kept = direction === 'request' ? KEPT_REQUEST_HEADER_NAMES : KEPT_RESPONSE_HEADER_NAMES;
        expect(kept.has(name), `span の属性の ${direction} の ${name}`).toBe(true);
      }
    }
    // 手で付けた属性のうち、残す一覧にある content-type は残る。
    const transaction = sentEvents().find((event) => event.type === 'transaction')!;
    expect(transaction.contexts?.trace?.data).toMatchObject({ 'http.response.header.content-type': 'application/json' });
  });
});
