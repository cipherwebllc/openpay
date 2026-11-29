import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  redactUrlForTelemetry,
  scrubSentryBreadcrumb,
  scrubSentryServerEvent,
  scrubSentryServerTransaction,
  scrubSentryTransaction,
} from '@/lib/telemetryRedaction';
import { IMAGE_LIBRARY_WALLET_HEADER } from '@/lib/images/library';

const SECRET = 'Bearer-secret-must-not-leak';
const SECRET_URL = `https://user:${SECRET}@hooks.example.com/api/webhooks/${SECRET}?token=${SECRET}`;

describe('telemetry URL redaction', () => {
  it('webhook URL は origin + 短縮 sha256 のみになり bearer を含まない', async () => {
    const redacted = await redactUrlForTelemetry(SECRET_URL);

    expect(redacted).toEqual({
      origin: 'https://hooks.example.com',
      hash: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    expect(JSON.stringify(redacted)).not.toContain(SECRET);
    expect(JSON.stringify(redacted)).not.toContain('/api/webhooks/');
  });

  it.each(['fetch', 'xhr'])(
    '%s breadcrumb の URL は userinfo/path/query を除いて origin のみにする',
    (category) => {
      const breadcrumb = scrubSentryBreadcrumb({
        category,
        data: { url: SECRET_URL, method: 'POST' },
      })!;

      expect(breadcrumb.data).toEqual({
        url: 'https://hooks.example.com',
        method: 'POST',
      });
      expect(JSON.stringify(breadcrumb)).not.toContain(SECRET);
    },
  );

  it('navigation breadcrumb の from/to relative URL も現在 origin まで落とす', () => {
    const breadcrumb = scrubSentryBreadcrumb({
      category: 'navigation',
      data: {
        from: `/before?bearer=${SECRET}`,
        to: `/after/${SECRET}`,
      },
    })!;

    expect(breadcrumb.data).toEqual({
      from: window.location.origin,
      to: window.location.origin,
    });
    expect(JSON.stringify(breadcrumb)).not.toContain(SECRET);
  });

  it('BrowserTracing transaction の http.url/request URL を span 含め scrub する', () => {
    const event = scrubSentryTransaction({
      type: 'transaction',
      request: { url: SECRET_URL },
      contexts: {
        trace: {
          trace_id: '1'.repeat(32),
          span_id: '2'.repeat(16),
          data: { 'http.url': SECRET_URL },
        },
      },
      spans: [
        {
          data: { 'http.url': SECRET_URL, 'url.full': SECRET_URL },
          span_id: '3'.repeat(16),
          trace_id: '1'.repeat(32),
          start_timestamp: 1,
        },
      ],
    })!;

    expect(event.request?.url).toBe('https://hooks.example.com');
    expect(event.contexts?.trace?.data?.['http.url']).toBe(
      'https://hooks.example.com',
    );
    expect(event.spans?.[0].data['http.url']).toBe('https://hooks.example.com');
    expect(event.spans?.[0].data['url.full']).toBe('https://hooks.example.com');
    expect(JSON.stringify(event)).not.toContain(SECRET);
  });

  it('server transaction の query 別表現と Referer をすべて scrub する', () => {
    const target = `/api/order/status?t=${SECRET}`;
    const event = scrubSentryServerTransaction({
      type: 'transaction',
      request: {
        url: SECRET_URL,
        query_string: `t=${SECRET}`,
        headers: {
          Referer: SECRET_URL,
          'x-safe': 'kept',
        },
      },
      contexts: {
        trace: {
          trace_id: '1'.repeat(32),
          span_id: '2'.repeat(16),
          data: {
            'http.url': SECRET_URL,
            'url.full': SECRET_URL,
            'url.query': `?t=${SECRET}`,
            'http.target': target,
            'http.request.header.referer': SECRET_URL,
          },
        },
        nextjs: {
          request_path: target,
          router_kind: 'App Router',
        },
      },
      spans: [
        {
          data: {
            'http.url': SECRET_URL,
            'url.full': SECRET_URL,
            'url.query': `?t=${SECRET}`,
            'http.target': target,
            'http.request.header.referer': SECRET_URL,
          },
          span_id: '3'.repeat(16),
          trace_id: '1'.repeat(32),
          start_timestamp: 1,
        },
      ],
    })!;

    expect(event.request).not.toHaveProperty('query_string');
    expect(event.request?.url).toBe('https://hooks.example.com');
    expect(event.request?.headers).toEqual({
      Referer: 'https://hooks.example.com',
      'x-safe': 'kept',
    });
    expect(event.contexts?.trace?.data).toMatchObject({
      'http.url': 'https://hooks.example.com',
      'url.full': 'https://hooks.example.com',
      'http.target': '/api/order/status',
      'http.request.header.referer': 'https://hooks.example.com',
    });
    expect(event.contexts?.trace?.data).not.toHaveProperty('url.query');
    expect(event.contexts?.nextjs?.request_path).toBe('/api/order/status');
    expect(event.spans?.[0].data).toMatchObject({
      'http.url': 'https://hooks.example.com',
      'url.full': 'https://hooks.example.com',
      'http.target': '/api/order/status',
      'http.request.header.referer': 'https://hooks.example.com',
    });
    expect(event.spans?.[0].data).not.toHaveProperty('url.query');
    expect(JSON.stringify(event)).not.toContain(SECRET);
  });

  it('受けた request の本文 (request.data・span の http.request.body.*) を落とす (出品の有料の本文・納品 URL を Sentry へ送らない)', () => {
    const body = JSON.stringify({ title: 'lamp', content: `paid-${SECRET}`, deliveryUrl: SECRET_URL });
    const event = scrubSentryServerEvent({
      request: { method: 'POST', url: 'https://open-pay.jp/api/store/products', data: body },
      contexts: { trace: { trace_id: 't', span_id: 's', data: { 'http.request.body.data': body, 'http.method': 'POST' } } },
      spans: [{ span_id: 'a', trace_id: 't', start_timestamp: 0, data: { 'HTTP.Request.Body.Size': 10, 'http.method': 'POST' } }],
    } as Parameters<typeof scrubSentryServerEvent>[0]);
    expect(event?.request).not.toHaveProperty('data');
    expect(event?.request?.method).toBe('POST');
    expect(event?.contexts?.trace?.data).toEqual({ 'http.method': 'POST' });
    expect(event?.spans?.[0].data).toEqual({ 'http.method': 'POST' });
    expect(JSON.stringify(event)).not.toContain(SECRET);
  });

  it('支払いの署名 (PAYMENT-SIGNATURE・X-PAYMENT)・authorization・cookie を request.headers と span の http.request.header.* から落とす', () => {
    const event = scrubSentryServerEvent({
      request: {
        method: 'POST',
        headers: { 'PAYMENT-SIGNATURE': SECRET, 'X-PAYMENT': SECRET, Authorization: SECRET, cookie: SECRET, 'content-type': 'application/json' },
      },
      contexts: {
        trace: {
          trace_id: 't',
          span_id: 's',
          data: { 'http.request.header.payment_signature': SECRET, 'http.request.header.x_payment': SECRET, 'http.request.header.content_type': 'application/json' },
        },
      },
      spans: [{ span_id: 'a', trace_id: 't', start_timestamp: 0, data: { 'http.request.header.authorization': SECRET, 'http.method': 'POST' } }],
    } as Parameters<typeof scrubSentryServerEvent>[0]);
    expect(event?.request?.headers).toEqual({ 'content-type': 'application/json' });
    expect(event?.contexts?.trace?.data).toEqual({ 'http.request.header.content_type': 'application/json' });
    expect(event?.spans?.[0].data).toEqual({ 'http.method': 'POST' });
    expect(JSON.stringify(event)).not.toContain(SECRET);
  });

  it('Vercel の OIDC の token (x-vercel-oidc-token) を error の event と transaction の両方から落とす', () => {
    const error = scrubSentryServerEvent({
      request: {
        method: 'POST',
        url: 'https://open-pay.jp/api/images/upload',
        headers: { 'x-vercel-oidc-token': SECRET, 'X-Vercel-OIDC-Token': SECRET, 'content-type': 'image/jpeg' },
      },
      contexts: {
        trace: { trace_id: 't', span_id: 's', data: { 'http.request.header.x_vercel_oidc_token': SECRET, 'http.method': 'POST' } },
      },
    } as Parameters<typeof scrubSentryServerEvent>[0]);
    expect(error?.request?.headers).toEqual({ 'content-type': 'image/jpeg' });
    expect(error?.contexts?.trace?.data).toEqual({ 'http.method': 'POST' });
    expect(JSON.stringify(error)).not.toContain(SECRET);

    const transaction = scrubSentryServerTransaction({
      type: 'transaction',
      transaction: 'POST /api/images/upload',
      request: { method: 'POST', headers: { 'x-vercel-oidc-token': SECRET, accept: '*/*' } },
      contexts: {
        trace: { trace_id: 't', span_id: 's', data: { 'http.request.header.x_vercel_oidc_token': SECRET, 'http.method': 'POST' } },
      },
      spans: [{ span_id: 'a', trace_id: 't', start_timestamp: 0, data: { 'HTTP.Request.Header.X_Vercel_OIDC_Token': SECRET, 'http.method': 'POST' } }],
    } as Parameters<typeof scrubSentryServerTransaction>[0]);
    expect(transaction?.request?.headers).toEqual({ accept: '*/*' });
    expect(transaction?.contexts?.trace?.data).toEqual({ 'http.method': 'POST' });
    expect(transaction?.spans?.[0].data).toEqual({ 'http.method': 'POST' });
    expect(JSON.stringify(transaction)).not.toContain(SECRET);
  });

  it('Cloudflare が付ける合い言葉 (x-openpay-origin-key) を error の event と transaction の両方から落とす', () => {
    const error = scrubSentryServerEvent({
      request: {
        method: 'GET',
        url: 'https://open-pay.jp/api/og/handle?h=alice',
        headers: { 'x-openpay-origin-key': SECRET, 'X-OpenPay-Origin-Key': SECRET, accept: 'image/png' },
      },
      contexts: {
        trace: { trace_id: 't', span_id: 's', data: { 'http.request.header.x_openpay_origin_key': SECRET, 'http.method': 'GET' } },
      },
    } as Parameters<typeof scrubSentryServerEvent>[0]);
    expect(error?.request?.headers).toEqual({ accept: 'image/png' });
    expect(error?.contexts?.trace?.data).toEqual({ 'http.method': 'GET' });
    expect(JSON.stringify(error)).not.toContain(SECRET);

    const transaction = scrubSentryServerTransaction({
      type: 'transaction',
      transaction: 'GET /api/og/handle',
      request: { method: 'GET', headers: { 'x-openpay-origin-key': SECRET, accept: '*/*' } },
      contexts: {
        trace: { trace_id: 't', span_id: 's', data: { 'http.request.header.x_openpay_origin_key': SECRET, 'http.method': 'GET' } },
      },
      spans: [{ span_id: 'a', trace_id: 't', start_timestamp: 0, data: { 'HTTP.Request.Header.X_OpenPay_Origin_Key': SECRET, 'http.method': 'GET' } }],
    } as Parameters<typeof scrubSentryServerTransaction>[0]);
    expect(transaction?.request?.headers).toEqual({ accept: '*/*' });
    expect(transaction?.contexts?.trace?.data).toEqual({ 'http.method': 'GET' });
    expect(transaction?.spans?.[0].data).toEqual({ 'http.method': 'GET' });
    expect(JSON.stringify(transaction)).not.toContain(SECRET);
  });

  it('画像の一覧・削除の画面のウォレット (x-openpay-wallet) を error の event と transaction の両方から落とす', () => {
    expect(IMAGE_LIBRARY_WALLET_HEADER).toBe('x-openpay-wallet');
    const wallet = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
    const error = scrubSentryServerEvent({
      request: { method: 'POST', url: 'https://open-pay.jp/api/images/delete', headers: { 'X-OpenPay-Wallet': wallet, accept: '*/*' } },
      contexts: { trace: { trace_id: 't', span_id: 's', data: { 'http.request.header.x_openpay_wallet': wallet, 'http.method': 'POST' } } },
    } as Parameters<typeof scrubSentryServerEvent>[0]);
    expect(error?.request?.headers).toEqual({ accept: '*/*' });
    expect(JSON.stringify(error)).not.toContain(wallet);
    const transaction = scrubSentryServerTransaction({
      type: 'transaction',
      transaction: 'GET /api/images',
      request: { method: 'GET', headers: { 'x-openpay-wallet': wallet } },
      spans: [{ span_id: 'a', trace_id: 't', start_timestamp: 0, data: { 'http.request.header.x_openpay_wallet': wallet } }],
    } as Parameters<typeof scrubSentryServerTransaction>[0]);
    expect(JSON.stringify(transaction)).not.toContain(wallet);
  });

  it('instrumentation.ts の node の Sentry は、受けた request の本文を採らない (httpIntegration の maxIncomingRequestBodySize: none)', () => {
    const source = readFileSync(join(process.cwd(), 'instrumentation.ts'), 'utf8');
    expect(source).toContain("Sentry.httpIntegration({ disableIncomingRequestSpans: true, maxIncomingRequestBodySize: 'none' })");
  });

  it('onRequestError event の nextjs.request_path と Referer から query を落とす', () => {
    const event = scrubSentryServerEvent({
      request: {
        method: 'GET',
        query_string: `t=${SECRET}`,
        headers: { referer: SECRET_URL },
      },
      contexts: {
        nextjs: {
          request_path: `/api/order/status?t=${SECRET}`,
          router_kind: 'App Router',
          router_path: '/api/order/status',
          route_type: 'route',
        },
      },
      breadcrumbs: [
        {
          category: 'http',
          data: { url: SECRET_URL, method: 'GET' },
        },
      ],
    })!;

    expect(event.request).not.toHaveProperty('query_string');
    expect(event.request?.headers?.referer).toBe('https://hooks.example.com');
    expect(event.contexts?.nextjs?.request_path).toBe('/api/order/status');
    expect(event.breadcrumbs?.[0].data?.url).toBe('https://hooks.example.com');
    expect(JSON.stringify(event)).not.toContain(SECRET);
  });

  it('外向き fetch breadcrumb の http.query / http.fragment (Sentry が url と別キーで入れる query 全文) を落とす', () => {
    // @sentry/node-core の getBreadcrumbData と同じ形: url は sanitize 済みでも、query は http.query に丸ごと残る。
    // 上流 API のキーを query で渡す fetch (Etherscan の apikey 等) が、エラー event 経由で Sentry へ出る経路のフェンス。
    const fetchBreadcrumb = () => ({
      category: 'http',
      type: 'http',
      data: {
        url: 'https://api.etherscan.io/v2/api',
        'http.method': 'GET',
        'http.query': `?chainid=137&action=tokentx&apikey=${SECRET}`,
        'http.fragment': `#${SECRET}`,
        status_code: 502,
      },
    });
    const direct = scrubSentryBreadcrumb(fetchBreadcrumb())!;
    expect(direct.data).not.toHaveProperty('http.query');
    expect(direct.data).not.toHaveProperty('http.fragment');
    expect(direct.data?.status_code).toBe(502);

    // server の beforeSend (captureMessage / captureException の event に載った breadcrumb) でも同じ。
    const event = scrubSentryServerEvent({
      message: 'agent.activity.upstream',
      breadcrumbs: [fetchBreadcrumb()],
      contexts: { trace: { data: { 'http.query': `?apikey=${SECRET}`, 'http.fragment': `#${SECRET}` } } },
      spans: [{ data: { 'http.query': `?apikey=${SECRET}` } }],
    } as never)!;
    expect(JSON.stringify(event)).not.toContain(SECRET);
    expect(JSON.stringify(direct)).not.toContain(SECRET);
  });
});

it('delivery redirect and JSON fields are scrubbed by the installed browser/server hooks', () => {
  const ticket = 'header.payload.signature-delivery-secret';
  const url = `https://files.example/private-gate?ticket=${ticket}`;
  const breadcrumb = scrubSentryBreadcrumb({ category: 'fetch', data: { url, ticket, deliveryUrl: url, Location: url }, message: url })!;
  expect(breadcrumb.data).toEqual({ url: 'https://files.example', Location: 'https://files.example' });
  const browser = scrubSentryTransaction({
    type: 'transaction', request: { url },
    contexts: { trace: { trace_id: '1'.repeat(32), span_id: '2'.repeat(16), data: { 'http.response.header.location': url, ticket } } },
  })!;
  const server = scrubSentryServerEvent({
    request: { url, headers: { Location: url } }, breadcrumbs: [breadcrumb],
    contexts: { trace: { trace_id: '1'.repeat(32), span_id: '2'.repeat(16), data: { 'http.response.header.location': url, ticket } } },
  })!;
  for (const scrubbed of [breadcrumb, browser, server]) {
    expect(JSON.stringify(scrubbed)).not.toContain(ticket); expect(JSON.stringify(scrubbed)).not.toContain('/private-gate');
  }
});

describe('認可トークンのヘッダ', () => {
  it('error event の request.headers から認可トークンのヘッダを大文字小文字を問わず落とす', () => {
    const event = scrubSentryServerEvent({
      request: {
        url: 'https://open-pay.jp/api/register/handoff/abc',
        headers: {
          'X-Store-Handoff-Token': SECRET,
          'x-order-token': SECRET,
          'x-safe': 'kept',
        },
      },
    })!;
    expect(JSON.stringify(event)).not.toContain(SECRET);
    expect(event.request?.headers).toEqual({ 'x-safe': 'kept' });
  });
});

// サインインの cookie の値と接続元の IP を、server の error の event と transaction の両方から落とす (二段目)。
// 一段目 (instrumentation.ts の dataCollection) は tests/instrumentation.test.ts と tests/instrumentation.sentry-node.test.ts。
describe('cookie の値と接続元の IP', () => {
  const COOKIE = 'siwe-session-cookie-value-must-not-leak';
  const IP = '203.0.113.9';
  const IP_HEADERS = {
    'cf-connecting-ip': IP,
    'X-Forwarded-For': `${IP}, 10.0.0.1`,
    'x-real-ip': IP,
    'X-Vercel-Forwarded-For': IP,
    'x-vercel-proxied-for': IP,
    Forwarded: `for=${IP};proto=https`,
    'True-Client-IP': IP,
    'x-client-ip': IP,
    'CF-Connecting-IPv6': `::ffff:${IP}`,
    'cf-pseudo-ipv4': IP,
    // OpenPay の手前には無い proxy が接続元の IP を入れる header (Envoy・Azure Front Door・CloudFront)。
    'x-envoy-external-address': IP,
    'X-Azure-ClientIP': IP,
    'x-azure-socketip': IP,
    'CloudFront-Viewer-Address': `${IP}:46532`,
  };
  // cookie の値を運ぶ、cookie のほかの header。Next.js は middleware の Set-Cookie を後段の request の header へ写す
  // (next-intl が言語を切り替えると NEXT_LOCALE が入る)。
  const COOKIE_HEADERS = {
    'Set-Cookie': `NEXT_LOCALE=${COOKIE}; Path=/; SameSite=lax`,
    'x-middleware-set-cookie': `NEXT_LOCALE=${COOKIE}; Path=/; SameSite=lax`,
    'X-Middleware-Set-Cookie': `NEXT_LOCALE=${COOKIE}; Path=/; SameSite=lax`,
  };
  // 残す header。x-vercel-ip-country・cf-ipcountry は IP そのものではない位置の header で、落とす範囲に入れていない。
  const KEPT_HEADERS = {
    'user-agent': 'Mozilla/5.0',
    accept: '*/*',
    'content-type': 'application/json',
    host: 'open-pay.jp',
    'x-vercel-id': 'hnd1::abcde-1',
    'x-vercel-ip-country': 'JP',
    'cf-ipcountry': 'JP',
    'sec-fetch-user': '?1',
    via: '1.1 vercel',
    // 落とす語 (external-address・clientip・socketip・viewer-address) の header と同じ所が付ける、IP を持たない header。
    'x-envoy-internal': 'true',
    'x-azure-ref': '0zxV+XAAAAAB',
    'cloudfront-viewer-country': 'JP',
    'x-amzn-trace-id': 'Root=1-67891233-abcdef012345678912345678',
    // cookie の値ではない (cookie という語を含む別の header)。
    'x-cookie-consent-version': '2',
  };
  const IP_TRACE_DATA = {
    'http.request.header.cf_connecting_ip': IP,
    'http.request.header.x_forwarded_for': `${IP}, 10.0.0.1`,
    'http.request.header.x_real_ip': IP,
    'http.request.header.x_vercel_forwarded_for': IP,
    'http.request.header.x_vercel_proxied_for': IP,
    'http.request.header.forwarded': `for=${IP}`,
    'http.request.header.true_client_ip': IP,
    'HTTP.Request.Header.CF_Connecting_IPv6': `::ffff:${IP}`,
    'http.request.header.x_envoy_external_address': IP,
    'http.request.header.x_azure_clientip': IP,
    'http.request.header.x_azure_socketip': IP,
    'http.request.header.cloudfront_viewer_address': `${IP}:46532`,
  };
  // SDK は cookie を 1 個ずつの属性にする。秘密と見ない名前 (plain_pref) の値はそのまま入る。SDK の header の変換は
  // 向き (request / response) と名前 (cookie / set_cookie) を別々に組むので、4 通りとも作れる。
  const COOKIE_TRACE_DATA = {
    'http.request.header.set_cookie': COOKIE,
    'http.request.header.set_cookie.next_locale': COOKIE,
    'http.response.header.cookie': COOKIE,
    'http.response.header.cookie.plain_pref': COOKIE,
    'http.request.header.x_middleware_set_cookie': COOKIE,
    'HTTP.Response.Header.X_Middleware_Set_Cookie': COOKIE,
    'http.request.header.cookie': COOKIE,
    'http.request.header.cookie.__host_op_sess': COOKIE,
    'http.request.header.cookie.plain_pref': COOKIE,
    'HTTP.Request.Header.Cookie.Other': COOKIE,
    'http.response.header.set_cookie': COOKIE,
    'http.response.header.set_cookie.__host_op_sess': COOKIE,
  };
  const KEPT_TRACE_DATA = {
    'http.request.header.user_agent': 'Mozilla/5.0',
    'http.request.header.accept': '*/*',
    'http.request.header.content_type': 'application/json',
    'http.request.header.x_vercel_ip_country': 'JP',
    'http.request.header.x_envoy_internal': 'true',
    'http.request.header.cloudfront_viewer_country': 'JP',
    // cookie で始まる別の header (cookie の属性ではない)。
    'http.request.header.cookie_consent_version': '2',
    'http.method': 'POST',
    'http.response.status_code': 500,
  };

  it('error の event から request.cookies・user.ip_address・IP の header を落とし、ほかの header と user の欄は残す', () => {
    const event = scrubSentryServerEvent({
      request: {
        method: 'POST',
        url: 'https://open-pay.jp/api/x',
        cookies: { '__Host-op_sess': COOKIE, plain_pref: COOKIE },
        headers: { ...IP_HEADERS, ...COOKIE_HEADERS, ...KEPT_HEADERS, Cookie: `__Host-op_sess=${COOKIE}` },
      },
      user: { id: 'user-1', ip_address: IP },
      contexts: { trace: { trace_id: 't', span_id: 's', data: { ...IP_TRACE_DATA, ...COOKIE_TRACE_DATA, ...KEPT_TRACE_DATA } } },
      exception: { values: [{ type: 'Error', value: 'boom', stacktrace: { frames: [{ filename: 'app/api/x/route.ts', function: 'POST' }] } }] },
    } as Parameters<typeof scrubSentryServerEvent>[0])!;

    expect(event.request).toEqual({ method: 'POST', url: 'https://open-pay.jp', headers: KEPT_HEADERS });
    expect(event.user).toEqual({ id: 'user-1' });
    expect(event.contexts?.trace?.data).toEqual(KEPT_TRACE_DATA);
    expect(event.exception?.values?.[0]).toEqual({
      type: 'Error',
      value: 'boom',
      stacktrace: { frames: [{ filename: 'app/api/x/route.ts', function: 'POST' }] },
    });
    expect(JSON.stringify(event)).not.toContain(COOKIE);
    expect(JSON.stringify(event)).not.toContain(IP);
  });

  it('transaction からも同じものを落とす (request・user・root span と子の span の属性)', () => {
    const event = scrubSentryServerTransaction({
      type: 'transaction',
      transaction: 'POST /api/x',
      request: {
        method: 'POST',
        cookies: { '__Host-op_sess': COOKIE },
        headers: { ...IP_HEADERS, ...COOKIE_HEADERS, ...KEPT_HEADERS, cookie: `__Host-op_sess=${COOKIE}` },
      },
      user: { ip_address: IP },
      contexts: { trace: { trace_id: 't', span_id: 's', op: 'http.server', data: { ...IP_TRACE_DATA, ...COOKIE_TRACE_DATA, ...KEPT_TRACE_DATA } } },
      spans: [{ span_id: 'a', trace_id: 't', start_timestamp: 0, data: { ...IP_TRACE_DATA, ...COOKIE_TRACE_DATA, ...KEPT_TRACE_DATA } }],
    } as Parameters<typeof scrubSentryServerTransaction>[0])!;

    expect(event.request).toEqual({ method: 'POST', headers: KEPT_HEADERS });
    expect(event.user).toEqual({});
    expect(event.contexts?.trace?.data).toEqual(KEPT_TRACE_DATA);
    expect(event.spans?.[0].data).toEqual(KEPT_TRACE_DATA);
    expect(JSON.stringify(event)).not.toContain(COOKIE);
    expect(JSON.stringify(event)).not.toContain(IP);
  });

  // SDK の受信 HTTP の計測が付ける属性 (@sentry/node-core の httpServerSpansIntegration・@sentry/core の
  // http/server-subscription)。今は disableIncomingRequestSpans: true で作られない。net.peer.ip は外向きの request の span
  // にも付き (@sentry/core の http/get-outgoing-span-data・接続先の IP)、そちらは残す。
  it('受けた request の span の http.client_ip と net.peer.ip を落とし、外向きの span の接続先 (net.peer.ip・network.peer.address) は残す', () => {
    const UPSTREAM = '198.51.100.20';
    const incoming = { 'http.client_ip': IP, 'net.peer.ip': IP, 'net.peer.port': 51234, 'net.host.ip': '10.0.0.5', 'http.method': 'GET' };
    const outgoing = { 'otel.kind': 'CLIENT', 'net.peer.ip': UPSTREAM, 'network.peer.address': UPSTREAM, 'http.method': 'POST' };
    const event = scrubSentryServerTransaction({
      type: 'transaction',
      transaction: 'GET /api/x',
      // root は op で、子は otel.kind で、受けた request の span だと分かる (SDK は両方を付ける)。
      contexts: { trace: { trace_id: 't', span_id: 's', op: 'http.server', data: { ...incoming } } },
      spans: [
        { span_id: 'a', trace_id: 't', start_timestamp: 0, data: { ...incoming, 'otel.kind': 'SERVER' } },
        { span_id: 'b', trace_id: 't', start_timestamp: 0, op: 'http.client', data: { ...outgoing } },
        // 向きが分からない span: 接続元と決まっている http.client_ip だけを落とす。
        { span_id: 'c', trace_id: 't', start_timestamp: 0, data: { 'http.client_ip': IP, 'net.peer.ip': UPSTREAM } },
      ],
    } as Parameters<typeof scrubSentryServerTransaction>[0])!;

    const kept = { 'net.peer.port': 51234, 'net.host.ip': '10.0.0.5', 'http.method': 'GET' };
    expect(event.contexts?.trace?.data).toEqual(kept);
    expect(event.spans?.[0].data).toEqual({ ...kept, 'otel.kind': 'SERVER' });
    expect(event.spans?.[1].data).toEqual(outgoing);
    expect(event.spans?.[2].data).toEqual({ 'net.peer.ip': UPSTREAM });
    expect(JSON.stringify(event)).not.toContain(IP);
  });

  // SDK が接続元の IP を読む header の一覧 (@sentry/core の vendor/getIpAddress.js)。SDK の版が上がって名前が増えたら、
  // lib/telemetryRedaction.ts の CLIENT_IP_HEADER_SNIPPETS が拾うかをここで見る (file の場所が変わって読めなくなったら、
  // 一覧の新しい場所を確かめて直す)。
  it('SDK が IP を読む header を、request.headers と span の属性の両方で全部落とす', () => {
    const source = readFileSync(join(process.cwd(), 'node_modules/@sentry/core/build/cjs/vendor/getIpAddress.js'), 'utf8');
    const list = /const ipHeaderNames = \[([^\]]+)\]/.exec(source)?.[1] ?? '';
    const names = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(names).toContain('X-Forwarded-For');
    expect(names).toContain('CF-Connecting-IP');
    expect(names.length).toBeGreaterThanOrEqual(12);

    const event = scrubSentryServerEvent({
      request: { headers: { ...Object.fromEntries(names.map((name) => [name, IP])), accept: '*/*' } },
      contexts: {
        trace: {
          trace_id: 't',
          span_id: 's',
          data: {
            ...Object.fromEntries(names.map((name) => [`http.request.header.${name.toLowerCase().replace(/-/g, '_')}`, IP])),
            'http.request.header.accept': '*/*',
          },
        },
      },
    } as Parameters<typeof scrubSentryServerEvent>[0])!;
    expect(event.request?.headers).toEqual({ accept: '*/*' });
    expect(event.contexts?.trace?.data).toEqual({ 'http.request.header.accept': '*/*' });
  });

  // IP を持たないが、単体の forwarded を部分一致で拾う語 (forwarded) に当たって一緒に落ちる header。host は host の
  // header と request.url に残る。落とす範囲を変えたら、ここと lib/telemetryRedaction.ts のコメントを一緒に直す。
  it('x-forwarded-host・x-forwarded-proto・x-forwarded-port は一緒に落ちる (host と request.url は残る)', () => {
    const event = scrubSentryServerEvent({
      request: {
        url: 'https://open-pay.jp/api/x',
        headers: { 'x-forwarded-host': 'open-pay.jp', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443', host: 'open-pay.jp' },
      },
    })!;
    expect(event.request).toEqual({ url: 'https://open-pay.jp', headers: { host: 'open-pay.jp' } });
  });

  // 落とすものが無い event は、凍結されていてもそのまま通す (無い欄の delete で投げないこと)。
  it('cookie も IP も無い event は、request と user が凍結されていても通す', () => {
    const request = Object.freeze({ method: 'GET', headers: Object.freeze({ accept: '*/*' }) });
    const user = Object.freeze({ id: 'user-1' });
    const event = scrubSentryServerEvent({ request, user } as Parameters<typeof scrubSentryServerEvent>[0]);
    expect(event).toEqual({ request: { method: 'GET', headers: { accept: '*/*' } }, user: { id: 'user-1' } });
  });
});
