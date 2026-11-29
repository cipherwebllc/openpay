// @vitest-environment node
// 本物の Sentry の SDK (@sentry/nextjs の server の build) に instrumentation.ts の nodejs の設定をそのまま渡し、受けた
// request の cookie の値と接続元の IP が、error の event と transaction のどちらにも載らないことを見る。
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

const COOKIE = 'siwe-session-cookie-value-must-not-leak';
// middleware が設定した cookie の値 (next-intl が言語を切り替えたときの NEXT_LOCALE)。Next.js はこれを後段の request の
// header (x-middleware-set-cookie・set-cookie) へ写す。
const MIDDLEWARE_COOKIE = 'middleware-set-cookie-value-must-not-leak';
const MIDDLEWARE_SET_COOKIE = `NEXT_LOCALE=${MIDDLEWARE_COOKIE}; Path=/; SameSite=lax`;
const COOKIE_HEADER_NAMES = ['cookie', 'set-cookie', 'x-middleware-set-cookie'];
const IP = '203.0.113.9';
// SDK が IP を読む header (x-forwarded-for など) と、SDK の一覧に無い header。
const IP_HEADERS = {
  'cf-connecting-ip': IP,
  'X-Forwarded-For': `${IP}, 10.0.0.1`,
  'x-real-ip': IP,
  'x-vercel-forwarded-for': IP,
  'x-vercel-proxied-for': IP,
  forwarded: `for=${IP};proto=https`,
  'True-Client-IP': IP,
  'CF-Connecting-IPv6': `::ffff:${IP}`,
  'x-envoy-external-address': IP,
};
// SDK が IP を読まない header。SDK は request.headers からこれを外さない (外す設定も無い) ので、落とすのは scrubber だけ。
const IP_HEADERS_SDK_KEEPS = ['cf-connecting-ipv6', 'x-envoy-external-address', 'x-vercel-proxied-for'];

type SentEvent = Event & { type?: string };

function sentEvents(): SentEvent[] {
  return (seen.envelopes as Envelope[]).flatMap((envelope) =>
    envelope[1]
      .filter(([header]) => header.type === 'event' || header.type === 'transaction')
      .map(([, payload]) => payload as SentEvent),
  );
}

describe('本物の Sentry の SDK を通した、受けた request の cookie と接続元の IP (instrumentation.ts の nodejs の設定)', () => {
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
      // (common/utils/addHeadersAsAttributes.js と同じ呼び方)。
      Sentry.startSpan({ name: 'GET /api/x', op: 'http.server', forceTransaction: true }, (span) => {
        span.setAttributes(httpHeadersToSpanAttributes(req.headers as Record<string, string>, getClient()!.getDataCollectionOptions()));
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
            ...IP_HEADERS,
            cookie: `__Host-op_sess=${COOKIE}; plain_pref=${COOKIE}`,
            'x-middleware-set-cookie': MIDDLEWARE_SET_COOKIE,
            'user-agent': 'sentry-pii-test/1',
            'content-type': 'application/json',
            accept: '*/*',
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

  it('error の event と transaction の両方が送られ、受けた request の header を持つ (空振りでないこと)', () => {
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
      expect(event.request?.headers).toMatchObject({
        'user-agent': 'sentry-pii-test/1',
        'content-type': 'application/json',
        accept: '*/*',
      });
    }
    const transaction = events.find((event) => event.type === 'transaction')!;
    expect(transaction.contexts?.trace?.data).toMatchObject({
      'http.request.header.user_agent': 'sentry-pii-test/1',
      'http.request.header.accept': '*/*',
    });
  });

  it('一段目 (dataCollection): SDK は cookie を採らず、user.ip_address を入れず、span の属性の IP の header の値を伏せる', () => {
    expect(seen.beforeScrub.length).toBe(sentEvents().length);
    for (const event of seen.beforeScrub as SentEvent[]) {
      expect(JSON.stringify(event)).not.toContain(COOKIE);
      expect(event.request?.cookies).toBeUndefined();
      expect(Object.keys(event.request?.headers ?? {}).map((name) => name.toLowerCase())).not.toContain('cookie');
      expect(event.user?.ip_address).toBeUndefined();
      // span の属性: IP の header は名前だけ残り、値は SDK が伏せる。cookie と set-cookie の属性は作られず、
      // x-middleware-set-cookie の値は SDK が伏せる。
      const traceData = event.contexts?.trace?.data ?? {};
      expect(Object.keys(traceData).filter((key) => /\.header\.(?:cookie|set_cookie)(?:\.|$)/.test(key))).toEqual([]);
      expect(JSON.stringify(traceData)).not.toContain(IP);
      expect(JSON.stringify(traceData)).not.toContain(MIDDLEWARE_COOKIE);
      // request.headers: SDK が外すのは、SDK が IP を読む header と cookie だけ。ここに生の IP や middleware の cookie の値が
      // 残っていても、SDK が外さないと分かっている header に限る (二段目が落とす)。SDK が先に消すようになっても落ちない。
      const headers = Object.entries(event.request?.headers ?? {});
      for (const [name, value] of headers) {
        if (value.includes(IP)) expect(IP_HEADERS_SDK_KEEPS).toContain(name.toLowerCase());
        if (value.includes(MIDDLEWARE_COOKIE)) expect(['set-cookie', 'x-middleware-set-cookie']).toContain(name.toLowerCase());
      }
    }
    const transaction = (seen.beforeScrub as SentEvent[]).find((event) => event.type === 'transaction')!;
    expect(transaction.contexts?.trace?.data).toMatchObject({
      'http.request.header.cf_connecting_ip': '[Filtered]',
      'http.request.header.x_forwarded_for': '[Filtered]',
      'http.request.header.x_vercel_proxied_for': '[Filtered]',
      'http.request.header.forwarded': '[Filtered]',
      'http.request.header.cf_connecting_ipv6': '[Filtered]',
      'http.request.header.x_envoy_external_address': '[Filtered]',
    });
  });

  it('送信の中身 (二段目の scrubber まで): cookie の値も接続元の IP も、どの欄にも残らない', () => {
    expect(JSON.stringify(seen.envelopes)).not.toContain(COOKIE);
    expect(JSON.stringify(seen.envelopes)).not.toContain(MIDDLEWARE_COOKIE);
    expect(JSON.stringify(seen.envelopes)).not.toContain(IP);
    for (const event of sentEvents()) {
      expect(event.request?.cookies).toBeUndefined();
      expect(event.user?.ip_address).toBeUndefined();
      const names = [
        ...Object.keys(event.request?.headers ?? {}),
        ...Object.keys(event.contexts?.trace?.data ?? {}),
      ].map((name) => name.toLowerCase().replace(/_/g, '-'));
      for (const header of [...Object.keys(IP_HEADERS), ...COOKIE_HEADER_NAMES]) {
        expect(names.filter((name) => name.endsWith(header.toLowerCase()))).toEqual([]);
      }
    }
  });
});
