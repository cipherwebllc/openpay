import { NextResponse } from 'next/server';
import { rejectCrossOriginWrite } from '@/lib/net/crossOriginWrite';
import { requireSession } from '@/app/api/auth/siwe/_session';
import { requireScreenSession } from '@/lib/net/screenWallet';
import { env } from '@/lib/env';
import { isAllowedPushEndpoint } from '@/lib/push/endpoints';
import { hasSendablePushKeys, pushKeyByteLengths } from '@/lib/push/subscriptionKeys';
import { logger } from '@/lib/logger';
import { checkClientIpPrefixRateLimit } from '@/lib/net/clientRateLimit';
import { MAX_BODY_BYTES } from '@/lib/relay/relayRoute';
import { readTextBodyCapped } from '@/lib/httpBodyCap';
import {
  listPushSubscriptions,
  removePushSubscription,
  upsertPushSubscription,
  type PushLocale,
} from '@/lib/push/store';

export const runtime = 'nodejs';
export const maxDuration = 10;

type ParsedSubscription = {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
};

const MAX_ENDPOINT_LENGTH = 2048;
const MAX_KEY_LENGTH = 512;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export async function GET(req: Request): Promise<NextResponse> {
  if (!env.enablePushNotify) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  const session = await requireSession();
  if (!session.ok) return session.response;
  const limited = await rateLimited(req, session.address);
  if (limited) return limited;
  const endpointHash = new URL(req.url).searchParams.get('endpointHash');
  if (!endpointHash || !/^[0-9a-f]{64}$/.test(endpointHash)) {
    return NextResponse.json({ error: 'invalid_payload' }, { status: 400 });
  }
  const stored = await listPushSubscriptions(session.address);
  if (!stored.ok) {
    return NextResponse.json({ error: 'kv_unavailable' }, { status: 503 });
  }
  const subscription = stored.value.find((entry) => entry.endpointHash === endpointHash);
  return NextResponse.json({
    subscribed: !!subscription,
    includeAmount: subscription?.includeAmount === true,
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function POST(req: Request): Promise<NextResponse> {
  if (!env.enablePushNotify) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  const csrf = rejectCrossOriginWrite(req, { json: true });
  if (csrf) return csrf;
  if (!env.pushVapidPublicKey) {
    return NextResponse.json({ ok: false, error: 'push_misconfigured' }, { status: 503 });
  }

  const session = await requireScreenSession(req);
  if (!session.ok) return session.response;

  const limited = await rateLimited(req, session.address);
  if (limited) return limited;

  const raw = await readJsonBody(req);
  if (!raw.ok) return raw.response;

  const locale = parseLocale(raw.value);
  const subscription = parseSubscription(
    objectValue(raw.value, 'subscription') ?? raw.value,
  );
  // includeAmount は任意 boolean (既定 false)。指定があるのに boolean でなければ拒否する。
  const includeAmountRaw = objectValue(raw.value, 'includeAmount');
  if (includeAmountRaw !== undefined && typeof includeAmountRaw !== 'boolean') {
    return NextResponse.json({ ok: false, error: 'invalid_payload' }, { status: 400 });
  }
  if (!locale || !subscription) {
    return NextResponse.json({ ok: false, error: 'invalid_payload' }, { status: 400 });
  }

  const saved = await upsertPushSubscription(session.address, {
    endpoint: subscription.endpoint,
    keys: subscription.keys,
    locale,
    includeAmount: includeAmountRaw === true,
  });
  if (!saved.ok) {
    return NextResponse.json({ ok: false, error: 'kv_unavailable' }, { status: 503 });
  }
  return NextResponse.json({ ok: true, count: saved.value.length });
}

export async function DELETE(req: Request): Promise<NextResponse> {
  if (!env.enablePushNotify) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  const csrf = rejectCrossOriginWrite(req, { json: true });
  if (csrf) return csrf;

  const session = await requireScreenSession(req);
  if (!session.ok) return session.response;

  const limited = await rateLimited(req, session.address);
  if (limited) return limited;

  const raw = await readJsonBody(req);
  if (!raw.ok) return raw.response;

  const endpoint = parseEndpointLoose(
    objectValue(raw.value, 'endpoint') ??
      objectValue(objectValue(raw.value, 'subscription'), 'endpoint'),
  );
  if (!endpoint) {
    return NextResponse.json({ ok: false, error: 'invalid_payload' }, { status: 400 });
  }

  const removed = await removePushSubscription(session.address, { endpoint });
  if (!removed.ok) {
    return NextResponse.json({ ok: false, error: 'kv_unavailable' }, { status: 503 });
  }
  return NextResponse.json({ ok: true, count: removed.value.length });
}

async function rateLimited(
  req: Request,
  wallet: string,
): Promise<NextResponse | null> {
  // wrapper が使う checkReadRateLimit は no-throw / KV 障害時 fail-open (R6a #613)。
  const keyFor = (ipPrefix: string) => `pushsub:${wallet.toLowerCase()}:${ipPrefix}`;
  if (!(await checkClientIpPrefixRateLimit(req, keyFor, 20, 60))) {
    return NextResponse.json({ ok: false, error: 'rate_limited' }, { status: 429 });
  }
  return null;
}

async function readJsonBody(
  req: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: NextResponse }> {
  // 上限を大きく超える body は最後まで読まずに 413 (応答は req.text() で読んでいたときと同じ)。
  const bodyRead = await readTextBodyCapped(req, MAX_BODY_BYTES);
  if (!bodyRead.ok && bodyRead.reason === 'unreadable') {
    return {
      ok: false,
      response: NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 }),
    };
  }
  if (!bodyRead.ok) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: 'payload_too_large' },
        { status: 413 },
      ),
    };
  }
  try {
    return { ok: true, value: JSON.parse(bodyRead.text) };
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 }),
    };
  }
}

function parseLocale(raw: unknown): PushLocale | null {
  const locale = objectValue(raw, 'locale');
  return locale === 'ja' || locale === 'en' ? locale : null;
}

function parseSubscription(raw: unknown): ParsedSubscription | null {
  const endpoint = parseEndpointStrict(objectValue(raw, 'endpoint'));
  const keys = objectValue(raw, 'keys');
  const p256dh = parseBase64UrlKey(objectValue(keys, 'p256dh'));
  const auth = parseBase64UrlKey(objectValue(keys, 'auth'));
  if (!endpoint || !p256dh || !auth) return null;
  // 形式は正しくても長さの違う鍵は送れない (保存すると送るたびに失敗する・lib/push/subscriptionKeys.ts)。
  // 端末が本当にこの鍵を返すのかを後から調べられるよう、鍵そのものでなく push service の host と長さを記録する。
  if (!hasSendablePushKeys({ p256dh, auth })) {
    logger.warn('push.subscribe_invalid_keys', { endpointHost: new URL(endpoint).hostname, ...pushKeyByteLengths({ p256dh, auth }) });
    return null;
  }
  return { endpoint, keys: { p256dh, auth } };
}

function parseEndpointLoose(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_ENDPOINT_LENGTH
  )
    return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === 'https:' ? raw : null;
}

function parseEndpointStrict(raw: unknown): string | null {
  const endpoint = parseEndpointLoose(raw);
  if (!endpoint) return null;
  return isAllowedPushEndpoint(new URL(endpoint)) ? endpoint : null;
}

function parseBase64UrlKey(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_KEY_LENGTH)
    return null;
  return BASE64URL_RE.test(raw) ? raw : null;
}

function objectValue(raw: unknown, key: string): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return (raw as Record<string, unknown>)[key];
}
