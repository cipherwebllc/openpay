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
const IP = '203.0.113.9';
// SDK が IP を読む header (x-forwarded-for など) と、SDK の一覧に無い header (x-vercel-proxied-for・cf-connecting-ipv6)。
const IP_HEADERS = {
  'cf-connecting-ip': IP,
  'X-Forwarded-For': `${IP}, 10.0.0.1`,
  'x-real-ip': IP,
  'x-vercel-forwarded-for': IP,
  'x-vercel-proxied-for': IP,
  forwarded: `for=${IP};proto=https`,
  'True-Client-IP': IP,
  'CF-Connecting-IPv6': `::ffff:${IP}`,
};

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
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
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
    await Sentry.flush(5000);
  });

  afterAll(async () => {
    await Sentry.close();
    await new Promise((resolve) => server.close(resolve));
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
      // span の属性: IP の header は名前だけ残り、値は SDK が伏せる。cookie の属性は作られない。
      const traceData = event.contexts?.trace?.data ?? {};
      expect(Object.keys(traceData).filter((key) => key.includes('cookie'))).toEqual([]);
      expect(JSON.stringify(traceData)).not.toContain(IP);
      // request.headers: SDK が外すのは、SDK が IP を読む header だけ。SDK の一覧に無い 2 つは残る (二段目が落とす)。
      const withIp = Object.entries(event.request?.headers ?? {}).filter(([, value]) => value.includes(IP)).map(([name]) => name);
      expect(withIp.sort()).toEqual(['cf-connecting-ipv6', 'x-vercel-proxied-for']);
    }
    const transaction = (seen.beforeScrub as SentEvent[]).find((event) => event.type === 'transaction')!;
    expect(transaction.contexts?.trace?.data).toMatchObject({
      'http.request.header.cf_connecting_ip': '[Filtered]',
      'http.request.header.x_forwarded_for': '[Filtered]',
      'http.request.header.x_vercel_proxied_for': '[Filtered]',
      'http.request.header.forwarded': '[Filtered]',
      'http.request.header.cf_connecting_ipv6': '[Filtered]',
    });
  });

  it('送信の中身 (二段目の scrubber まで): cookie の値も接続元の IP も、どの欄にも残らない', () => {
    expect(JSON.stringify(seen.envelopes)).not.toContain(COOKIE);
    expect(JSON.stringify(seen.envelopes)).not.toContain(IP);
    for (const event of sentEvents()) {
      expect(event.request?.cookies).toBeUndefined();
      expect(event.user?.ip_address).toBeUndefined();
      const names = [
        ...Object.keys(event.request?.headers ?? {}),
        ...Object.keys(event.contexts?.trace?.data ?? {}),
      ].map((name) => name.toLowerCase().replace(/_/g, '-'));
      for (const header of Object.keys(IP_HEADERS)) {
        expect(names.filter((name) => name.endsWith(header.toLowerCase()))).toEqual([]);
      }
    }
  });
});
