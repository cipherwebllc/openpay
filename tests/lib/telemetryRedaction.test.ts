import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KEPT_REQUEST_HEADER_NAMES,
  KEPT_RESPONSE_HEADER_NAMES,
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
          'user-agent': 'kept',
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
      'user-agent': 'kept',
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

describe('transaction の span の URL は、欄の名前によらず query と # を残さない', () => {
  const ORIGIN = window.location.origin;
  // SDK が URL を入れる欄は版や計測ごとに増えるので、名前を知らない欄 (some.new_url) も入れておく。
  const makeEvent = () => ({
    type: 'transaction' as const,
    transaction: '/:locale/pay',
    request: {
      url: `${ORIGIN}/ja/pay?memo=${SECRET}#proof=${SECRET}`,
      headers: { Referer: `${ORIGIN}/ja/pay?memo=${SECRET}`, 'User-Agent': 'kept' },
    },
    contexts: {
      trace: {
        trace_id: '1'.repeat(32),
        span_id: '2'.repeat(16),
        op: 'pageload',
        data: { 'some.new_url': `${ORIGIN}/ja/pay?memo=${SECRET}`, 'sentry.origin': 'auto.pageload.browser' },
      },
    },
    spans: [
      {
        op: 'browser.request',
        description: `${ORIGIN}/ja/pay?memo=${SECRET}#proof=${SECRET}`,
        data: { 'http.method': 'GET' },
        span_id: '3'.repeat(16),
        trace_id: '1'.repeat(32),
        start_timestamp: 1,
      },
      {
        op: 'http.client',
        description: `GET /api/order/status?t=${SECRET}`,
        data: { url: `/api/order/status?t=${SECRET}`, 'http.response.status_code': 200, type: 'fetch' },
        span_id: '4'.repeat(16),
        trace_id: '1'.repeat(32),
        start_timestamp: 1,
      },
    ],
  });

  it.each([
    ['browser', scrubSentryTransaction],
    ['server', scrubSentryServerTransaction],
  ] as const)('%s: 自分の origin の URL は path まで残し、query と # を落とす', (_name, scrub) => {
    const event = scrub(makeEvent())!;

    expect(JSON.stringify(event)).not.toContain(SECRET);
    expect(event.request?.headers).toEqual({ Referer: ORIGIN, 'User-Agent': 'kept' });
    expect(event.contexts?.trace?.data).toEqual({
      'some.new_url': `${ORIGIN}/ja/pay`,
      'sentry.origin': 'auto.pageload.browser',
    });
    expect(event.spans?.map((span) => span.description)).toEqual([`${ORIGIN}/ja/pay`, 'GET /api/order/status']);
    expect(event.spans?.[1].data).toEqual({
      url: '/api/order/status',
      'http.response.status_code': 200,
      type: 'fetch',
    });
    // 名前 (issue と性能の集計の鍵) は変えない。
    expect(event.transaction).toBe('/:locale/pay');
  });

  // 左は実物の SDK / Next.js が span に入れる形 (2026-12-23 に @sentry/nextjs 10.76.2・next 15.5.29 で確かめた)。
  it.each([
    [`GET /api/order/status?t=${SECRET}`, 'GET /api/order/status'], // Next.js の next.span_name (route が決まる前に失敗)
    [`./status?t=${SECRET}#F`, './status'], // fetch の data.url は呼び出し時の文字列のまま
    [`status?t=${SECRET}`, 'status'],
    [`?memo=${SECRET}`, ''],
    [`#proof=${SECRET}`, ''],
    [`/agent#proof=${SECRET}`, '/agent'],
    [`/agent#${SECRET}`, '/agent'],
    [`:8443/p?memo=${SECRET}`, ':8443/p'], // resource の名前 (origin の文字列だけを外した形)
    [`GET /p?memo=hello world&proof=${SECRET}`, 'GET /p'],
    [`./pay?memo=hello world&t=${SECRET}`, './pay'],
    [`../pay?${SECRET}`, '../pay'],
    [`:8443/p?${SECRET}`, ':8443/p'],
    [`handler for "/pay?t=${SECRET}"`, 'handler for "/pay"'],
    [`handler for "/pay?a=1&t=${SECRET}"`, 'handler for "/pay"'],
    [`handler for "/pay?a=1#${SECRET}"`, 'handler for "/pay"'],
    [`["${ORIGIN}/p?memo=${SECRET}","b"]`, `["${ORIGIN}/p","b"]`], // performance.measure の detail
  ])('属性・description・transaction の名前の %s', (raw, expected) => {
    for (const scrub of [scrubSentryTransaction, scrubSentryServerTransaction]) {
      const event = makeEvent();
      event.transaction = raw;
      event.contexts.trace.data = { 'some.new_url': raw } as never;
      event.spans[0].description = raw;
      const clean = scrub(event)!;
      expect(clean.transaction).toBe(expected);
      expect(clean.contexts?.trace?.data).toEqual({ 'some.new_url': expected });
      expect(clean.spans?.[0].description).toBe(expected);
      expect(JSON.stringify(clean)).not.toContain(SECRET);
    }
  });

  it.each([`pay?memo=O'Neil x&t=${SECRET}`, `pay?${SECRET}`, `pay#${SECRET}`])(
    'fetch / XHR の data.url は、相対 URL でも最初の ? か # から後ろを全部落とす: %s',
    (url) => {
      const event = makeEvent();
      event.spans[1].data = { url } as never;
      expect(scrubSentryTransaction(event)?.spans?.[1].data).toEqual({ url: 'pay' });
    },
  );

  it('切り分けた後の url.query と url.fragment (server の SDK が作る) は欄ごと落とす', () => {
    const event = makeEvent();
    event.contexts.trace.data = { 'url.query': SECRET, 'url.fragment': `#${SECRET}` } as never;
    event.spans[1].data = { 'url.fragment': `#${SECRET}` } as never;
    const clean = scrubSentryServerTransaction(event);
    expect(clean?.contexts?.trace?.data).toEqual({});
    expect(clean?.spans?.[1].data).toEqual({});
  });

  it.each([
    'div#main > button.primary[type="submit"]',
    'form#pay[data-x="1"] > a',
    'SELECT * FROM t WHERE a = ? AND b = ?',
    'UPDATE t SET a=?,b=? WHERE id=?',
    'INSERT INTO t VALUES (?,?) ON CONFLICT (id) DO UPDATE SET a=?',
    '/:locale/pay',
    'really? yes #1',
  ])('URL の query でない文字列は変えない: %s', (text) => {
    const event = makeEvent();
    event.transaction = text;
    event.contexts.trace.data = { note: text } as never;
    event.spans[0].description = text;
    const clean = scrubSentryTransaction(event)!;
    expect(clean.transaction).toBe(text);
    expect(clean.contexts?.trace?.data).toEqual({ note: text });
    expect(clean.spans?.[0].description).toBe(text);
  });

  it('この処理の失敗で捨てるのは transaction だけで、error の event は送る', () => {
    const frozen = () => ({
      trace_id: '1'.repeat(32),
      span_id: '2'.repeat(16),
      data: Object.freeze({ 'some.new_url': '/ja/pay?memo=x' }),
    });
    expect(scrubSentryServerTransaction({ ...makeEvent(), contexts: { trace: frozen() } } as never)).toBeNull();
    expect(scrubSentryTransaction({ ...makeEvent(), contexts: { trace: frozen() } } as never)).toBeNull();
    const event = { type: undefined, message: 'boom', transaction: '/ja/pay', tags: { trace: '1' } };
    expect(scrubSentryServerEvent({ ...event, contexts: { trace: { ...frozen(), data: { 'some.new_url': '/a?b=c' } } } })?.contexts?.trace?.data).toEqual({
      'some.new_url': '/a?b=c',
    });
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
          'user-agent': 'kept',
        },
      },
    })!;
    expect(JSON.stringify(event)).not.toContain(SECRET);
    expect(event.request?.headers).toEqual({ 'user-agent': 'kept' });
  });
});

// Sentry へ送る header は、「残す一覧」に名前がある header だけ (二段目の scrubber)。一覧に無い header は、名前が何で
// あっても落ちる。一段目 (instrumentation.ts の dataCollection) は tests/instrumentation.test.ts と
// tests/instrumentation.sentry-node.test.ts。
describe('残す一覧の header だけを送る (cookie の値と接続元の IP を残さない)', () => {
  const COOKIE = 'siwe-session-cookie-value-must-not-leak';
  const IP = '203.0.113.9';
  const LEAK = `v=${COOKIE}; for=${IP}`;
  // 一覧に無い名前。落とす名前を数え上げているのではないことを見るため、でたらめな名前 (x-anything-ip・x-totally-made-up)
  // と、レビューで通っていた名前 (Netlify・App Engine・AppSync の IP・Azure の国・middleware の Set-Cookie) を混ぜる。
  const UNLISTED = [
    'x-anything-ip',
    'x-totally-made-up',
    'x-nf-client-connection-ip',
    'x-appengine-user-ip',
    'x-appengine-remote-addr',
    'x-amzn-remote-ip',
    'x-azure-clientip-country',
    'x-envoy-external-address',
    'x-forwarded-for',
    'cf-connecting-ip',
    'x-vercel-proxied-for',
    'set-cookie',
    'x-middleware-set-cookie',
    // 載せないと決めている名前 (中継の経路・国より細かい位置・URL の path が入る header・trace の header)。
    'forwarded',
    'via',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-vercel-ip-city',
    'x-vercel-ip-latitude',
    'x-vercel-ip-postal-code',
    'next-router-state-tree',
    'next-url',
    'x-matched-path',
    'sentry-trace',
    'baggage',
  ];
  const upper = (name: string) => name.toUpperCase();
  const snake = (name: string) => name.replace(/-/g, '_');
  // request.headers の表記: 小文字・大文字・`_`。
  const unlistedHeaders = () =>
    Object.fromEntries(UNLISTED.flatMap((name) => [name, upper(name), snake(name)].map((key) => [key, LEAK])));
  // span の属性の表記: request と response・`-` (OpenTelemetry の形) と `_` (SDK の形)・大文字・`.<副の名前>` つき。
  const unlistedTraceData = () =>
    Object.fromEntries(
      UNLISTED.flatMap((name) =>
        ['request', 'response'].flatMap((direction) => [
          [`http.${direction}.header.${name}`, LEAK],
          [`http.${direction}.header.${snake(name)}`, LEAK],
          [`HTTP.${upper(direction)}.HEADER.${upper(snake(name))}`, LEAK],
          [`http.${direction}.header.${snake(name)}.sub_name`, LEAK],
          [`http.${direction}.header.${name}.sub-name`, [LEAK]],
        ]),
      ),
    );
  const OTHER_TRACE_DATA = { 'http.method': 'POST', 'http.response.status_code': 500, 'sentry.op': 'http.server' };

  it('残す一覧は、決めた名前だけを持つ (足すときは lib/telemetryRedaction.ts の「載せないと決めているもの」を読む)', () => {
    expect([...KEPT_REQUEST_HEADER_NAMES].sort()).toEqual(
      [
        'accept',
        'accept-encoding',
        'accept-language',
        'content-type',
        'content-length',
        'cache-control',
        'host',
        'origin',
        'referer',
        'user-agent',
        'sec-fetch-dest',
        'sec-fetch-mode',
        'sec-fetch-site',
        'sec-ch-ua',
        'sec-ch-ua-mobile',
        'sec-ch-ua-platform',
        'rsc',
        'next-action',
        'next-router-prefetch',
        'x-vercel-id',
        'x-vercel-deployment-url',
        'x-deployment-id',
        'x-vercel-ip-country',
        'cf-ipcountry',
      ].sort(),
    );
    expect([...KEPT_RESPONSE_HEADER_NAMES].sort()).toEqual(
      ['content-type', 'content-length', 'cache-control', 'x-vercel-cache', 'x-vercel-id', 'location'].sort(),
    );
    // 名前は小文字・`-` で持つ (比べる側が小文字にして `_` を `-` にする)。
    for (const name of [...KEPT_REQUEST_HEADER_NAMES, ...KEPT_RESPONSE_HEADER_NAMES]) {
      expect(name).toMatch(/^[a-z0-9-]+$/);
    }
  });

  // SECRET_HEADER_NAMES は、秘密の header が残す一覧へ誤って足されたときの二段目。重なると「残す」と「落とす」が食い違う。
  it('残す一覧と SECRET_HEADER_NAMES が重ならない', () => {
    const source = readFileSync(join(process.cwd(), 'lib/telemetryRedaction.ts'), 'utf8');
    const list = /const SECRET_HEADER_NAMES = new Set\(\[([^\]]+)\]\)/.exec(source)?.[1] ?? '';
    const secrets = [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(secrets).toContain('authorization');
    expect(secrets).toContain('cookie');
    expect(secrets).toContain('x-openpay-origin-key');
    for (const name of secrets) {
      expect(KEPT_REQUEST_HEADER_NAMES.has(name)).toBe(false);
      expect(KEPT_RESPONSE_HEADER_NAMES.has(name)).toBe(false);
    }
  });

  it('秘密の header が残す一覧へ誤って足されても、SECRET_HEADER_NAMES の段が落とす', () => {
    const request = KEPT_REQUEST_HEADER_NAMES as Set<string>;
    const response = KEPT_RESPONSE_HEADER_NAMES as Set<string>;
    request.add('authorization');
    response.add('x-openpay-origin-key');
    try {
      const event = scrubSentryServerEvent({
        request: { headers: { Authorization: COOKIE, accept: '*/*' } },
        contexts: {
          trace: {
            trace_id: 't',
            span_id: 's',
            data: { 'http.request.header.authorization': COOKIE, 'http.response.header.x-openpay-origin-key': COOKIE, 'http.method': 'GET' },
          },
        },
      } as Parameters<typeof scrubSentryServerEvent>[0])!;
      expect(event.request?.headers).toEqual({ accept: '*/*' });
      expect(event.contexts?.trace?.data).toEqual({ 'http.method': 'GET' });
    } finally {
      request.delete('authorization');
      response.delete('x-openpay-origin-key');
    }
  });

  it.each([
    ['error の event', scrubSentryServerEvent],
    ['transaction', scrubSentryServerTransaction],
  ] as const)('%s: 一覧に無い header は、request.headers・request と response の属性・root と子の span の全部から落ちる', (_label, scrub) => {
    const event = scrub({
      type: 'transaction',
      transaction: 'POST /api/x',
      request: { method: 'POST', headers: { ...unlistedHeaders(), accept: '*/*', Cookie: `__Host-op_sess=${COOKIE}` } },
      contexts: { trace: { trace_id: 't', span_id: 's', op: 'http.server', data: { ...unlistedTraceData(), ...OTHER_TRACE_DATA } } },
      spans: [
        { span_id: 'a', trace_id: 't', start_timestamp: 0, data: { ...unlistedTraceData(), ...OTHER_TRACE_DATA } },
        { span_id: 'b', trace_id: 't', start_timestamp: 0, op: 'http.client', data: { ...unlistedTraceData(), 'http.method': 'GET' } },
      ],
    } as never)!;

    expect(event.request).toEqual({ method: 'POST', headers: { accept: '*/*' } });
    expect(event.contexts?.trace?.data).toEqual(OTHER_TRACE_DATA);
    expect(event.spans?.[0].data).toEqual(OTHER_TRACE_DATA);
    expect(event.spans?.[1].data).toEqual({ 'http.method': 'GET' });
    expect(JSON.stringify(event)).not.toContain(COOKIE);
    expect(JSON.stringify(event)).not.toContain(IP);
  });

  it('残す一覧の header は、request.headers・request の属性・response の属性の 3 か所とも残る (表記を問わない)', () => {
    const value = (name: string) => `value-of-${name}`;
    const plain = (names: ReadonlySet<string>) => [...names].filter((name) => name !== 'referer' && name !== 'location');
    const headers = Object.fromEntries(plain(KEPT_REQUEST_HEADER_NAMES).map((name) => [name, value(name)]));
    const requestData = Object.fromEntries(
      plain(KEPT_REQUEST_HEADER_NAMES).flatMap((name) => [
        [`http.request.header.${snake(name)}`, value(name)],
        [`HTTP.Request.Header.${upper(name)}`, [value(name)]],
      ]),
    );
    const responseData = Object.fromEntries(
      plain(KEPT_RESPONSE_HEADER_NAMES).flatMap((name) => [
        [`http.response.header.${snake(name)}`, value(name)],
        [`HTTP.Response.Header.${upper(name)}`, [value(name)]],
      ]),
    );
    const input = () => ({
      request: { headers: { ...headers, 'X-Vercel-IP-Country': 'JP', CF_IPCountry: 'JP' } },
      contexts: { trace: { trace_id: 't', span_id: 's', data: { ...requestData, ...responseData } } },
      spans: [{ span_id: 'a', trace_id: 't', start_timestamp: 0, data: { ...requestData, ...responseData } }],
    });
    const event = scrubSentryServerEvent(input() as Parameters<typeof scrubSentryServerEvent>[0])!;

    expect(event).toEqual(input());
    expect(event.request?.headers).toMatchObject({ 'x-vercel-ip-country': value('x-vercel-ip-country'), 'cf-ipcountry': value('cf-ipcountry') });
  });

  // header の名前は `.` を含められる (RFC 9110 の token)。SDK がその header を属性にすると http.request.header.accept.extra に
  // なり、「header accept の副の名前 extra」と区別できない。接頭辞の後ろに `.` がある属性は、残す名前で始まっていても落とす。
  it.each([
    ['error の event', scrubSentryServerEvent],
    ['transaction', scrubSentryServerTransaction],
  ] as const)('%s: `.` を含む名前は、残す header の名前で始まっていても落ちる (request.headers と属性)', (_label, scrub) => {
    const dotted = () => ({
      'http.request.header.accept.extra': LEAK,
      'http.request.header.accept.': LEAK,
      'HTTP.Request.Header.User_Agent.X': LEAK,
      'http.request.header.x-vercel-ip-country.sub': [LEAK],
      'http.response.header.content-type.sub': LEAK,
      'http.response.header.location.sub': `https://files.example/${COOKIE}`,
      // 改行つきの名前も、接頭辞の後ろの全部を名前として比べる。
      'http.request.header.accept\nextra': LEAK,
      'http.request.header.accept': '*/*',
      'http.response.header.content-type': 'text/html',
    });
    const event = scrub({
      type: 'transaction',
      request: { headers: { 'accept.extra': LEAK, 'Accept.Extra.More': LEAK, 'user-agent.x': LEAK, accept: '*/*' } },
      contexts: { trace: { trace_id: 't', span_id: 's', data: dotted() } },
      spans: [{ span_id: 'a', trace_id: 't', start_timestamp: 0, data: dotted() }],
    } as never)!;

    const kept = { 'http.request.header.accept': '*/*', 'http.response.header.content-type': 'text/html' };
    expect(event.request?.headers).toEqual({ accept: '*/*' });
    expect(event.contexts?.trace?.data).toEqual(kept);
    expect(event.spans?.[0].data).toEqual(kept);
    expect(JSON.stringify(event)).not.toContain(COOKIE);
    expect(JSON.stringify(event)).not.toContain(IP);
  });

  // origin 化は 1 つの欄に 1 回だけ。2 回通すと、1 回目の結果 ("null") を URL として解き直して別の値になる (page の origin が
  // ある環境ではその page の origin)。期待値は、この直しの前の main の lib/telemetryRedaction.ts に同じ入力を通して採った値
  // (page の origin がある環境 = この file の jsdom)。location が無い環境の値は tests/lib/logRedaction.sentry-node.test.ts。
  it.each([
    ['about:blank', 'null'],
    ['mailto:info@example.invalid', 'null'],
    ['https://shop.example/path?t=secret#frag', 'https://shop.example'],
    ['/relative/path?t=1', 'https://test.local'],
    ['', 'https://test.local'],
  ])('referer と location の値 %j は、main と同じ %j になる (request.headers・属性・root と子の span・error と transaction)', (value, expected) => {
    expect(window.location.origin).toBe('https://test.local');
    for (const scrub of [scrubSentryServerEvent, scrubSentryServerTransaction]) {
      const data = () => ({ 'http.request.header.referer': value, 'http.response.header.location': value });
      const event = scrub({
        type: 'transaction',
        request: { headers: { referer: value } },
        contexts: { trace: { trace_id: 't', span_id: 's', op: 'http.server', data: data() } },
        spans: [{ span_id: 'a', trace_id: 't', start_timestamp: 0, data: data() }],
      } as never)!;
      const scrubbed = { 'http.request.header.referer': expected, 'http.response.header.location': expected };
      expect(event.request?.headers).toEqual({ referer: expected });
      expect(event.contexts?.trace?.data).toEqual(scrubbed);
      expect(event.spans?.[0].data).toEqual(scrubbed);
    }
  });

  // ほかの表記の属性も 1 回だけ origin 化する (main では、表記違いの location は origin 化されず、表記違いの referer は
  // 小文字にして比べていたので 1 回 origin 化されていた)。
  it('表記の違う referer と location の属性も、1 回だけ origin 化する (about:blank は "null")', () => {
    const event = scrubSentryServerEvent({
      contexts: {
        trace: {
          trace_id: 't',
          span_id: 's',
          data: { 'HTTP.Request.Header.Referer': 'about:blank', 'HTTP.Response.Header.Location': 'mailto:info@example.invalid' },
        },
      },
    } as Parameters<typeof scrubSentryServerEvent>[0])!;
    expect(event.contexts?.trace?.data).toEqual({ 'HTTP.Request.Header.Referer': 'null', 'HTTP.Response.Header.Location': 'null' });
  });

  it('残す referer と location は、URL を origin だけにする (属性の表記を問わない・文字列でない値は落とす)', () => {
    const url = `https://files.example/private-gate?ticket=${COOKIE}`;
    const event = scrubSentryServerEvent({
      request: { headers: { Referer: url } },
      contexts: {
        trace: {
          trace_id: 't',
          span_id: 's',
          data: {
            'http.request.header.referer': url,
            'HTTP.Request.Header.Referer': url,
            'http.response.header.location': url,
            'HTTP.Response.Header.Location': url,
            'http.response.header.Location': [url],
            'http.request.header.Referer': [url],
            // request の一覧に location は無く、response の一覧に referer は無い。
            'http.request.header.location': url,
            'http.response.header.referer': url,
          },
        },
      },
    } as Parameters<typeof scrubSentryServerEvent>[0])!;

    expect(event.request?.headers).toEqual({ Referer: 'https://files.example' });
    expect(event.contexts?.trace?.data).toEqual({
      'http.request.header.referer': 'https://files.example',
      'HTTP.Request.Header.Referer': 'https://files.example',
      'http.response.header.location': 'https://files.example',
      'HTTP.Response.Header.Location': 'https://files.example',
    });
    expect(JSON.stringify(event)).not.toContain(COOKIE);
  });

  // header の形でない欄。SDK は cookie の header を解いた値を request.cookies に、IP の header から読んだ値を
  // user.ip_address に入れる。
  it.each([
    ['error の event', scrubSentryServerEvent],
    ['transaction', scrubSentryServerTransaction],
  ] as const)('%s: request.cookies と user.ip_address を落とし、user のほかの欄と stack は残す', (_label, scrub) => {
    const exception = { values: [{ type: 'Error', value: 'boom', stacktrace: { frames: [{ filename: 'app/api/x/route.ts', function: 'POST' }] } }] };
    const event = scrub({
      type: 'transaction',
      request: { method: 'POST', url: 'https://open-pay.jp/api/x', cookies: { '__Host-op_sess': COOKIE, plain_pref: COOKIE } },
      user: { id: 'user-1', ip_address: IP },
      exception,
    } as never)!;

    expect(event.request).toEqual({ method: 'POST', url: 'https://open-pay.jp' });
    expect(event.user).toEqual({ id: 'user-1' });
    expect(event.exception).toEqual(exception);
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

  // SDK が接続元の IP を読む header の一覧 (@sentry/core の vendor/getIpAddress.js)。SDK の版が上がって名前が増えても、
  // 残す一覧と重ならないことをここで見る (file の場所が変わって読めなくなったら、一覧の新しい場所を確かめて直す)。
  it('SDK が IP を読む header は、どれも残す一覧に無い', () => {
    const source = readFileSync(join(process.cwd(), 'node_modules/@sentry/core/build/cjs/vendor/getIpAddress.js'), 'utf8');
    const list = /const ipHeaderNames = \[([^\]]+)\]/.exec(source)?.[1] ?? '';
    const names = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(names).toContain('X-Forwarded-For');
    expect(names).toContain('CF-Connecting-IP');
    expect(names.length).toBeGreaterThanOrEqual(12);
    for (const name of names) {
      expect(KEPT_REQUEST_HEADER_NAMES.has(name.toLowerCase())).toBe(false);
      expect(KEPT_RESPONSE_HEADER_NAMES.has(name.toLowerCase())).toBe(false);
    }
  });

  // 落とすものが無い event は、凍結されていてもそのまま通す (無い欄の delete で投げないこと)。
  it('一覧の header だけの event は、request と user が凍結されていても通す', () => {
    const request = Object.freeze({ method: 'GET', headers: Object.freeze({ accept: '*/*' }) });
    const user = Object.freeze({ id: 'user-1' });
    const event = scrubSentryServerEvent({ request, user } as Parameters<typeof scrubSentryServerEvent>[0]);
    expect(event).toEqual({ request: { method: 'GET', headers: { accept: '*/*' } }, user: { id: 'user-1' } });
  });
});
