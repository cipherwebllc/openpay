// 別のゾーンの Worker の要求の CF-Worker を確かめる (lib/net/workerZone.ts)。今はログに残すだけで、回数の制限は変えない。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/lib/logger';
import {
  CF_CROSS_ZONE_WORKER_IP,
  crossZoneWorkerZone,
  logCrossZoneWorker,
  observeCrossZoneWorker,
} from '@/lib/net/workerZone';

// Cloudflare の公開レンジ (lib/net/cloudflareIps.ts) の中の、Vercel から見た接続元。
const CLOUDFLARE_EDGE = '173.245.48.10';

function req(headers: Record<string, string>): Request {
  return new Request('https://open-pay.jp/api/x402/relay/requirements', { headers });
}

function viaCloudflare(cfConnectingIp: string, extra: Record<string, string> = {}): Request {
  return req({ 'x-vercel-forwarded-for': CLOUDFLARE_EDGE, 'cf-connecting-ip': cfConnectingIp, ...extra });
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('observeCrossZoneWorker', () => {
  it('Cloudflare を通った別のゾーンの Worker の要求 → CF-Worker を返す', () => {
    expect(observeCrossZoneWorker(viaCloudflare(CF_CROSS_ZONE_WORKER_IP, { 'cf-worker': 'appfav.net' }))).toEqual({
      cfWorker: 'appfav.net',
    });
  });

  it('IPv6 の書き方が違っても同じ IP として扱う (clientIp が正規の形にそろえる)', () => {
    expect(observeCrossZoneWorker(viaCloudflare('2A06:98C0:3600:0:0:0:0:103', { 'cf-worker': 'appfav.net' }))).toEqual({
      cfWorker: 'appfav.net',
    });
  });

  it('CF-Worker が無い → cfWorker: null', () => {
    expect(observeCrossZoneWorker(viaCloudflare(CF_CROSS_ZONE_WORKER_IP))).toEqual({ cfWorker: null });
  });

  it('長い値は切る', () => {
    const seen = observeCrossZoneWorker(viaCloudflare(CF_CROSS_ZONE_WORKER_IP, { 'cf-worker': 'a'.repeat(500) }));
    expect(seen?.cfWorker).toHaveLength(200);
  });

  it('ふつうの利用者 → null (CF-Worker を名乗っても見ない)', () => {
    expect(observeCrossZoneWorker(viaCloudflare('203.0.113.5', { 'cf-worker': 'appfav.net' }))).toBeNull();
  });

  it('Cloudflare を通らずに Worker の IP を名乗る要求 → null (clientIp が cf-connecting-ip を信じない)', () => {
    expect(
      observeCrossZoneWorker(
        req({
          'x-vercel-forwarded-for': '198.51.100.7',
          'cf-connecting-ip': CF_CROSS_ZONE_WORKER_IP,
          'cf-worker': 'appfav.net',
        }),
      ),
    ).toBeNull();
  });
});

describe('logCrossZoneWorker', () => {
  it('別のゾーンの Worker の要求だけを logger.record で残す (本番の log level でも落ちない)', () => {
    const recordLog = vi.spyOn(logger, 'record').mockImplementation(() => {});
    logCrossZoneWorker(viaCloudflare(CF_CROSS_ZONE_WORKER_IP, { 'cf-worker': 'appfav.net' }), 'requirements');
    expect(recordLog).toHaveBeenCalledWith('net.cross_zone_worker', { route: 'requirements', cfWorker: 'appfav.net' });
    recordLog.mockClear();
    logCrossZoneWorker(viaCloudflare('203.0.113.5', { 'cf-worker': 'appfav.net' }), 'requirements');
    expect(recordLog).not.toHaveBeenCalled();
  });
});

describe('crossZoneWorkerZone (回数の制限の数え先)', () => {
  it('別のゾーンの Worker → ゾーン名を小文字で返す', () => {
    expect(crossZoneWorkerZone(viaCloudflare(CF_CROSS_ZONE_WORKER_IP, { 'cf-worker': 'GetBits.net' }))).toBe('getbits.net');
    expect(crossZoneWorkerZone(viaCloudflare(CF_CROSS_ZONE_WORKER_IP, { 'cf-worker': 'dwebxr.workers.dev' }))).toBe(
      'dwebxr.workers.dev',
    );
  });

  it('CF-Worker が無い・ゾーン名の形でない → null (IP の枠に戻る)', () => {
    expect(crossZoneWorkerZone(viaCloudflare(CF_CROSS_ZONE_WORKER_IP))).toBeNull();
    for (const bad of ['bad zone', 'a:b', 'a/b', '']) {
      expect(crossZoneWorkerZone(viaCloudflare(CF_CROSS_ZONE_WORKER_IP, { 'cf-worker': bad }))).toBeNull();
    }
  });

  it('ふつうの利用者・Cloudflare を通らない名乗り → null', () => {
    expect(crossZoneWorkerZone(viaCloudflare('203.0.113.5', { 'cf-worker': 'appfav.net' }))).toBeNull();
    expect(
      crossZoneWorkerZone(
        req({ 'x-vercel-forwarded-for': '198.51.100.7', 'cf-connecting-ip': CF_CROSS_ZONE_WORKER_IP, 'cf-worker': 'appfav.net' }),
      ),
    ).toBeNull();
  });
});
