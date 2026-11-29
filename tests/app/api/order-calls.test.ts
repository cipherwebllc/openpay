import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { callListKey } from '@/lib/orderRelay';
import { orderTokenKey, orderTokenRevKey } from '@/lib/orderToken';

const MERCHANT = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const TOKEN = 'a'.repeat(43);

const hold = vi.hoisted(() => ({
  enabled: true,
  tokenEnabled: false,
  configured: true,
  signedIn: true,
  rows: [] as string[],
  kv: {} as Record<string, string | null>,
  lastRangeKey: '',
  // kvEval の応答の差し替え (kvEval の契約は Redis の値の形まで)。設定時は削除せず、この値を ok:true で返す。
  reply: null as { value: unknown } | null,
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableOrderCall() {
        return hold.enabled;
      },
      get enableOrderToken() {
        return hold.tokenEnabled;
      },
    },
  };
});
vi.mock('@/lib/siweSession', () => ({
  requireSession: async () =>
    hold.signedIn
      ? { ok: true, address: MERCHANT }
      : {
          ok: false,
          response: NextResponse.json(
            { ok: false, error: 'unauthenticated' },
            { status: 401 },
          ),
        },
}));
vi.mock('@/lib/kv', () => ({
  isKvConfigured: () => hold.configured,
  kvGet: async (key: string) => ({
    ok: true,
    value: key in hold.kv ? hold.kv[key] : null,
  }),
  kvLrange: async (key: string) => {
    hold.lastRangeKey = key;
    return { ok: true, value: hold.rows };
  },
  kvEval: async (_script: string, _keys: string[], args: string[]) => {
    if (hold.reply) return { ok: true, value: hold.reply.value };
    const before = hold.rows.length;
    hold.rows = hold.rows.filter((raw) => {
      try {
        return JSON.parse(raw).id !== args[0];
      } catch {
        return true;
      }
    });
    return { ok: true, value: before - hold.rows.length };
  },
}));

import { GET, POST } from '@/app/api/order/calls/route';

function get(headers?: Record<string, string>) {
  return new Request('http://localhost/api/order/calls', { headers });
}

function post(id: string, headers?: Record<string, string>) {
  return new Request('http://localhost/api/order/calls', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ id, done: true }),
  });
}

beforeEach(() => {
  hold.enabled = true;
  hold.tokenEnabled = false;
  hold.configured = true;
  hold.signedIn = true;
  hold.rows = [];
  hold.kv = {};
  hold.lastRangeKey = '';
  hold.reply = null;
});

describe('/api/order/calls', () => {
  it('SIWE 未認証は 401、認証時は session merchant だけを読む', async () => {
    hold.signedIn = false;
    expect((await GET(get())).status).toBe(401);
    hold.signedIn = true;
    expect((await GET(get())).status).toBe(200);
    expect(hold.lastRangeKey).toBe(callListKey(MERCHANT));
  });

  it('店員 token は reverse lookup + 現行一致で認可し、旧 token は 401', async () => {
    hold.tokenEnabled = true;
    hold.signedIn = false;
    hold.kv[orderTokenRevKey(TOKEN)] = MERCHANT;
    hold.kv[orderTokenKey(MERCHANT)] = TOKEN;
    expect((await GET(get({ 'x-order-token': TOKEN }))).status).toBe(200);
    hold.kv[orderTokenKey(MERCHANT)] = 'b'.repeat(43);
    expect((await GET(get({ 'x-order-token': TOKEN }))).status).toBe(401);
  });

  it('GET は 15分以内だけを返し、不正 raw を除外して新しい順', async () => {
    const now = Date.now();
    hold.rows = [
      JSON.stringify({ id: 'new', handle: 'coffee', table: '2', ts: now - 1_000 }),
      'bad-json',
      JSON.stringify({ id: 'old', handle: 'coffee', table: '1', ts: now - 16 * 60_000 }),
      JSON.stringify({ id: 'middle', handle: 'coffee', table: '3', ts: now - 60_000 }),
    ];
    const json = await (await GET(get())).json();
    expect(json.calls.map((call: { id: string }) => call.id)).toEqual(['new', 'middle']);
  });

  // C11: 店主固有の呼出一覧を共有キャッシュ (CDN/proxy) に載せない。
  it('GET 成功応答に Cache-Control: private, no-store', async () => {
    const res = await GET(get());
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('POST {id,done:true} は原子削除し、再実行は removed=0 の冪等', async () => {
    hold.rows = [JSON.stringify({ id: 'call-1', handle: 'coffee', table: '2', ts: Date.now() })];
    const first = await POST(post('call-1'));
    expect(await first.json()).toMatchObject({ ok: true, removed: 1 });
    const second = await POST(post('call-1'));
    expect(await second.json()).toMatchObject({ ok: true, removed: 0 });
  });

  // 本文は { id, done: true } だけなので 4 KiB で足りる。上限を超えた本文は最後まで読まずに断る。
  describe('POST の本文の上限 (4 KiB)', () => {
    const CAP = 4 * 1024;
    const raw = (body: BodyInit | null) => new Request('http://localhost/api/order/calls', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    // id は 128 字までなので、本文の大きさは使わない欄 (pad) で合わせる。
    const sized = (size: number) => {
      const head = '{"id":"call-1","done":true,"pad":"';
      return `${head}${'x'.repeat(size - head.length - 2)}"}`;
    };

    it('上限ちょうどの本文は今までどおり処理する', async () => {
      hold.rows = [JSON.stringify({ id: 'call-1', handle: 'coffee', table: '2', ts: Date.now() })];
      const body = sized(CAP);
      expect(new TextEncoder().encode(body).byteLength).toBe(CAP);
      const res = await POST(raw(body));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, removed: 1 });
    });

    it('上限を 1 byte 超えた本文は 413 payload_too_large・呼び出しは残る', async () => {
      hold.rows = [JSON.stringify({ id: 'call-1', handle: 'coffee', table: '2', ts: Date.now() })];
      const res = await POST(raw(sized(CAP + 1)));
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ ok: false, error: 'payload_too_large' });
      expect(hold.rows).toHaveLength(1);
    });

    it.each([['壊れた JSON', '{"id":'], ['空の本文', ''], ['本文なし', null]])('%s は今までどおり 400 invalid_json', async (_name, body) => {
      const res = await POST(raw(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_json' });
    });

    // 上限は生のバイト数で測る。復号した後の長さで測ると、置換文字 (1 byte → 3 byte) で上限以内の本文を断り、
    // 外した BOM (3 byte) の分だけ上限を超えた本文を受ける。
    it('不正な UTF-8 を 1 byte 含む 4096 byte の本文は今までどおり受理する', async () => {
      const enc = new TextEncoder();
      const head = enc.encode('{"id":"call-1","done":true,"pad":"');
      const tail = enc.encode('"}');
      const body = Uint8Array.from([...head, 0xff, ...enc.encode('x'.repeat(CAP - head.length - tail.length - 1)), ...tail]);
      expect(body.byteLength).toBe(CAP);
      hold.rows = [JSON.stringify({ id: 'call-1', handle: 'coffee', table: '2', ts: Date.now() })];
      const res = await POST(raw(body));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, removed: 1 });
    });

    it('先頭に BOM のある 4097 byte の正常な JSON は 413 (BOM も上限に数える)', async () => {
      const body = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(sized(CAP - 2))]);
      expect(body.byteLength).toBe(CAP + 1);
      hold.rows = [JSON.stringify({ id: 'call-1', handle: 'coffee', table: '2', ts: Date.now() })];
      const res = await POST(raw(body));
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ ok: false, error: 'payload_too_large' });
      expect(hold.rows).toHaveLength(1);
    });

    it('先頭に BOM のある 4096 byte の正常な JSON は受理する', async () => {
      const body = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(sized(CAP - 3))]);
      expect(body.byteLength).toBe(CAP);
      hold.rows = [JSON.stringify({ id: 'call-1', handle: 'coffee', table: '2', ts: Date.now() })];
      expect(await (await POST(raw(body))).json()).toEqual({ ok: true, removed: 1 });
    });

    // 上限以内の本文の読み方は req.json() のときと同じ: BOM は外し、不正な UTF-8 は置換文字に読み替えて受理する。
    it('BOM つきの本文・不正な UTF-8 を含む本文への応答は今までどおり', async () => {
      const enc = new TextEncoder();
      hold.rows = [JSON.stringify({ id: 'call-1', handle: 'coffee', table: '2', ts: Date.now() })];
      const withBom = Uint8Array.from([0xef, 0xbb, 0xbf, ...enc.encode('{"id":"call-1","done":true}')]);
      expect(await (await POST(raw(withBom))).json()).toEqual({ ok: true, removed: 1 });

      hold.rows = [JSON.stringify({ id: 'call-1', handle: 'coffee', table: '2', ts: Date.now() })];
      const badUtf8 = Uint8Array.from([...enc.encode('{"id":"call-1'), 0xff, ...enc.encode('","done":true}')]);
      const res = await POST(raw(badUtf8));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, removed: 0 });
      expect(hold.rows).toHaveLength(1);
    });

    it('読み取りの途中で切れた本文は今までどおり 400 invalid_json', async () => {
      const broken = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error('stream broken'));
        },
      });
      const res = await POST(new Request('http://localhost/api/order/calls', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: broken, duplex: 'half',
      } as RequestInit));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_json' });
    });

    it.each([['id なし', '{"done":true}'], ['done が true でない', '{"id":"call-1","done":false}'], ['JSON の null', 'null'], ['id が 129 字', JSON.stringify({ id: 'a'.repeat(129), done: true })]])('%s は今までどおり 400 invalid_body', async (_name, body) => {
      const res = await POST(raw(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_body' });
    });
  });

  // REMOVE_CALL は消した件数 (0 以上の整数) だけを返す。それ以外 (nil 等) を処理済みと読むと、呼び出しが残ったまま 200 になる。
  it.each([['nil', null], ['文字列', '1'], ['負数', -1]])('削除の応答が %s なら 503 kv_error・呼び出しは残る', async (_name, value) => {
    hold.rows = [JSON.stringify({ id: 'call-1', handle: 'coffee', table: '2', ts: Date.now() })];
    hold.reply = { value };
    const res = await POST(post('call-1'));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: 'kv_error' });
    expect(hold.rows).toHaveLength(1);
  });
});
