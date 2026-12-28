import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getAddress } from 'viem';

// kv を in-memory でモック (registry の保存/列挙ロジックを純粋に検証)。
const store = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  lists: new Map<string, string[]>(),
  // TTL つきキー (hidden URL 台帳) の失効を再現する仮想時計。tick で進める。
  expiry: new Map<string, number>(),
  clockMs: 0,
  failEval: false, // true で kvEval(CAS) を fail させ storage エラー枝を検証
  failLrange: false, // true で kvLrange を fail させ count の KV エラー枝を検証
  failGet: false, // true で kvGet を fail させ record 単体取得失敗 → null 枝を検証
  alive(key: string): boolean {
    if (!this.kv.has(key)) return false;
    const at = this.expiry.get(key);
    return at === undefined || at > this.clockMs;
  },
}));
vi.mock('@/lib/kv', () => ({
  kvGet: async (k: string) =>
    store.failGet
      ? ({ ok: false as const, reason: 'kv_error' })
      : ({ ok: true as const, value: store.kv.get(k) ?? null }),
  kvSet: async (k: string, v: string) => {
    store.kv.set(k, v);
    return { ok: true as const, value: 'OK' as const };
  },
  kvLpush: async (k: string, v: string) => {
    const a = store.lists.get(k) ?? [];
    a.unshift(v);
    store.lists.set(k, a);
    return { ok: true as const, value: a.length };
  },
  kvLrange: async (k: string, start: number, stop: number) => {
    if (store.failLrange) return { ok: false as const, reason: 'kv_error' };
    const a = store.lists.get(k) ?? [];
    const end = stop < 0 ? a.length : stop + 1;
    return { ok: true as const, value: a.slice(start, end) };
  },
  // CAS_UPDATE / CAS_DEACTIVATE の Lua セマンティクスを in-memory で再現 (script で分岐)。
  kvEval: async (script: string, keys: string[], args: string[]) => {
    if (store.failEval) return { ok: false as const, reason: 'kv_error' };
    // CAS_CREATE: LLEN(merchant index) cap 判定 + SET(resource) + LPUSH(discovery/merchant index)。
    if (script.includes("redis.call('LLEN'")) {
      const cap = Number(args[2]);
      const merchantList = store.lists.get(keys[2]) ?? [];
      if (merchantList.length >= cap) return { ok: true as const, value: -2 };
      // N-5: hidden URL 台帳 (KEYS[4]) に生きた印があれば hidden 済 JSON (ARGV[4]) で作る。
      const inherited = store.alive(keys[3]) || store.alive(keys[5]);
      store.kv.set(keys[0], inherited ? args[3] : args[0]);
      // 監査 R2-H-01 の b: 公開中で作る掲載は index (KEYS[2])・hidden で作る掲載 (ARGV[5]='1' = 公開待ち・台帳の継承) は
      // 公開待ちの LIST (KEYS[7])。本物の Lua は tests/lib/x402/registry-lua.test.ts。
      const listKey = inherited || args[4] === '1' ? keys[6] : keys[1];
      const idx = store.lists.get(listKey) ?? [];
      idx.unshift(args[1]);
      store.lists.set(listKey, idx);
      merchantList.unshift(args[1]);
      store.lists.set(keys[2], merchantList);
      return { ok: true as const, value: inherited ? 3 : 1 };
    }
    const raw = store.kv.get(keys[0]);
    if (raw === undefined) return { ok: true as const, value: -1 };
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(raw);
    } catch {
      return { ok: true as const, value: -2 };
    }
    if (typeof o !== 'object' || o === null || typeof o.merchant !== 'string') {
      return { ok: true as const, value: -2 };
    }
    if ((o.merchant as string).toLowerCase() !== args[0].toLowerCase()) {
      return { ok: true as const, value: 0 };
    }
    if (script.includes('o.url=ARGV[2]')) {
      if (o.active === false) return { ok: true as const, value: -3 }; // 削除済は編集不可
      // 公開中の掲載を hidden にした CAS だけ、discovery index (KEYS[6]) から公開待ちの LIST (KEYS[7]) へ移す (監査 R2-H-01 の b・
      // 本物の Lua は tests/app/api/facilitator-resource-url-change-lua.test.ts)。
      const wasVisible = o.hidden !== true;
      // B6: URL 変更でリセットするのは verification だけ (hidden は moderation 状態なので残す)。
      if (o.url !== args[1]) {
        delete o.verification;
        if (store.alive(keys[3]) || store.alive(keys[4])) {
          o.hidden = true;
          delete o.pendingFirstVerification;
        } else if (args[14] === '1' && o.hidden !== true) {
          // B3-3: 確かめていない URL への変更は、公開中の掲載だけ hidden + 印 (本物の Lua は registry-moderation-lua.test.ts)。
          o.hidden = true;
          o.pendingFirstVerification = true;
        }
      }
      const toPending = wasVisible && o.hidden === true;
      if (toPending) o.everPublic = true;
      if (o.url !== args[1] && o.hidden !== true) o.confirmedUrl = args[1];
      o.url = args[1];
      o.description = args[2];
      o.priceJpyc = args[3];
      o.category = args[4];
      o.payTo = args[5];
      if (args[6]) o.docsUrl = args[6];
      else delete o.docsUrl;
      if (args[7]) o.license = args[7];
      else delete o.license;
      if (args[9]) o.usdc = JSON.parse(args[9]);
      else delete o.usdc;
      if (args[10]) o.title = args[10];
      else delete o.title;
      if (args[11]) o.trigger = args[11];
      else delete o.trigger;
      o.updatedAt = Number(args[8]);
      const enc = JSON.stringify(o);
      store.kv.set(keys[0], enc);
      if (toPending) {
        const waiting = store.lists.get(keys[6]) ?? [];
        if (!waiting.includes(args[13])) waiting.unshift(args[13]);
        store.lists.set(keys[6], waiting);
        store.lists.set(keys[5], (store.lists.get(keys[5]) ?? []).filter((x) => x !== args[13]));
      }
      return { ok: true as const, value: enc };
    }
    const removeFromDiscovery = () => {
      const id = args[1];
      const idx = store.lists.get(keys[1]) ?? [];
      store.lists.set(keys[1], idx.filter((x) => x !== id));
    };
    // N-5: hidden 済の削除だけ URL 台帳 (KEYS[3]) に TTL つきで印を残す (最初の再検証を待つ新規掲載は残さない)。
    if (
      script.includes("if o.active~=false and o.hidden==true and o.pendingFirstVerification~=true and o.confirmedUrl==o.url then redis.call('SET',KEYS[3]") &&
      o.active !== false && o.hidden === true && o.pendingFirstVerification !== true && o.confirmedUrl === o.url
    ) {
      store.kv.set(keys[2], args[2]);
      store.expiry.set(keys[2], store.clockMs + Number(args[3]) * 1000);
    }
    if (o.active === false) {
      removeFromDiscovery();
      return { ok: true as const, value: 2 };
    }
    o.active = false;
    store.kv.set(keys[0], JSON.stringify(o));
    removeFromDiscovery();
    return { ok: true as const, value: 1 };
  },
}));

import {
  parseResourceInput,
  createResource,
  getResource,
  listResourcesForMerchant,
  countMerchantResources,
  listActiveResources,
  updateResource,
  deactivateResource,
  recordSettlement,
  resourceKey,
  merchantResourcesKey,
  RESOURCES_INDEX,
  MAX_RESOURCES_PER_MERCHANT,
  type X402Resource,
  type X402ResourceInput,
} from '@/lib/x402/registry';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const STRANGER = getAddress('0x9999999999999999999999999999999999999999');

function resource(id: string, owner = OWNER): X402Resource {
  return {
    id,
    merchant: owner,
    url: `https://a.jp/${id}`,
    description: 'd',
    priceJpyc: '1',
    category: 'api',
    payTo: owner,
    network: 'eip155:80002',
    active: true,
    createdAt: 1,
  };
}

// 編集入力 (parseResourceInput 済の形)。owner=merchant・payTo は呼び側で差し替え可。
function input(over: Partial<X402ResourceInput> = {}): X402ResourceInput {
  return {
    merchant: OWNER,
    url: 'https://a.jp/x',
    description: 'd',
    priceJpyc: '100',
    category: 'api',
    payTo: OWNER,
    ...over,
  };
}

beforeEach(() => {
  store.kv.clear();
  store.lists.clear();
  store.expiry.clear();
  store.clockMs = 0;
  store.failEval = false;
  store.failLrange = false;
  store.failGet = false;
});

describe('lib/x402/registry parseResourceInput', () => {
  it.each([
    'https://evil.com\\@open-pay.jp/paid',
    'http://evil.com\\@www.open-pay.jp/paid',
    'https://evil.com\\paid',
    'https://user\\@evil.com/paid',
    'https://evil.com:443\\@open-pay.jp/paid',
  ])('rejects backslashes before the path: %s', (url) => {
    expect(parseResourceInput(input({ url }), OWNER)).toEqual({ ok: false, reason: 'invalid_url' });
  });

  it.each([
    'https://api.example.com/path\\part',
    'https://api.example.com?value=\\text',
    'https://api.example.com#value=\\text',
  ])('preserves accepted backslashes outside the authority: %s', (url) => {
    expect(parseResourceInput(input({ url }), OWNER).ok).toBe(true);
  });

  it('valid (payTo 省略 → owner)', () => {
    const r = parseResourceInput(
      { url: 'https://a.jp/x', description: 'd', priceJpyc: '100', category: 'api' },
      OWNER,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.input.payTo).toBe(OWNER);
      expect(r.input.merchant).toBe(OWNER);
    }
  });

  it.each([
    'https://192.0.0.1/paid', 'https://198.18.0.1/paid', 'https://192.0.2.1/paid',
    'https://224.0.0.1/paid', 'https://240.0.0.1/paid',
    'https://[::ffff:198.18.0.1]/paid', 'https://[64:ff9b::a9fe:a9fe]/paid',
    'https://[2002:7f00:1::]/paid', 'https://[fec0::1]/paid', 'https://[2001:db8::1]/paid',
  ])('rejects special-purpose resource URLs: %s', (url) => {
    expect(parseResourceInput(
      { url, description: 'd', priceJpyc: '100', category: 'api' }, OWNER,
    )).toEqual({ ok: false, reason: 'invalid_url' });
  });

  it.each(['https://8.8.8.8/paid', 'https://[2606:4700::1111]/paid', 'https://[::ffff:8.8.8.8]/paid'])(
    'keeps public resource URLs valid: %s', (url) => {
      expect(parseResourceInput(
        { url, description: 'd', priceJpyc: '100', category: 'api' }, OWNER,
      ).ok).toBe(true);
    },
  );

  it('valid (payTo 指定 → checksum)', () => {
    const pt = '0x2222222222222222222222222222222222222222';
    const r = parseResourceInput(
      { url: 'https://a.jp/x', description: 'd', priceJpyc: '100', category: 'api', payTo: pt },
      OWNER,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.input.payTo).toBe(getAddress(pt));
  });

  it.each([
    'https://open-pay.jp/api/paid/demo',
    'https://OPEN-PAY.JP:443/api/paid/stores',
    'https://open-pay.jp./api/paid/demo',
    'https://open-pay.jp/api/another-resource',
    'http://open-pay.jp/api/paid/demo',
    'http://OPEN-PAY.JP:80/api/paid/demo',
    'https://www.open-pay.jp/api/paid/demo',
    'http://www.open-pay.jp/api/paid/demo',
    'https://WWW.OPEN-PAY.JP.:8443/api/paid/demo',
    'https://open-pay.jp:8443/api/paid/demo',
  ])('canonical OpenPay origin は first-party 専用のため拒否する: %s', (url) => {
    expect(
      parseResourceInput(
        { url, description: 'd', priceJpyc: '100', category: 'api' },
        OWNER,
      ),
    ).toEqual({ ok: false, reason: 'invalid_url' });
  });

  it('OpenPay の subdomain は canonical origin ではないため受理する', () => {
    expect(
      parseResourceInput(
        {
          url: 'https://merchant.open-pay.jp/paid',
          description: 'd',
          priceJpyc: '100',
          category: 'api',
        },
        OWNER,
      ).ok,
    ).toBe(true);
  });

  it.each([
    'https://open-pay.jp.example.com/paid',
    'https://www.open-pay.jp.example.com/paid',
    'https://not-open-pay.jp/paid',
    'https://open-pay.jp@api.example.com/paid',
  ])('does not reserve lookalike third-party hosts: %s', (url) => {
    expect(parseResourceInput(input({ url }), OWNER).ok).toBe(true);
  });

  it('docsUrl は HTTPS のみ受理し、license は制御文字除去後 60 文字に収める', () => {
    const r = parseResourceInput(
      {
        url: 'https://a.jp/x',
        description: 'd',
        priceJpyc: '100',
        category: 'api',
        docsUrl: '  https://docs.example.jp/openapi.json  ',
        license: `  reuse\u0000${'a'.repeat(80)}  `,
      },
      OWNER,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.input.docsUrl).toBe('https://docs.example.jp/openapi.json');
    expect(r.input.license).not.toContain('\u0000');
    expect(r.input.license).toHaveLength(60);

    expect(
      parseResourceInput(
        {
          url: 'https://a.jp/x',
          description: 'd',
          priceJpyc: '100',
          category: 'api',
          docsUrl: 'http://docs.example.jp/openapi.json',
        },
        OWNER,
      ),
    ).toEqual({ ok: false, reason: 'invalid_docs_url' });
    expect(
      parseResourceInput(
        {
          url: 'https://a.jp/x',
          description: 'd',
          priceJpyc: '100',
          category: 'api',
          docsUrl: `https://docs.example.jp/${'a'.repeat(512)}`,
        },
        OWNER,
      ),
    ).toEqual({ ok: false, reason: 'invalid_docs_url' });
  });

  it.each([
    ['invalid_url', { url: 'ftp://x', description: 'd', priceJpyc: '1', category: 'c' }],
    ['invalid_description', { url: 'https://a', description: '', priceJpyc: '1', category: 'c' }],
    ['invalid_price', { url: 'https://a', description: 'd', priceJpyc: '0', category: 'c' }],
    ['invalid_price', { url: 'https://a', description: 'd', priceJpyc: '1.5', category: 'c' }],
    ['invalid_category', { url: 'https://a', description: 'd', priceJpyc: '1', category: '' }],
    ['invalid_pay_to', { url: 'https://a', description: 'd', priceJpyc: '1', category: 'c', payTo: '0xzzz' }],
    // SSRF ガード: private / loopback / link-local 宛は invalid_url。
    ['invalid_url', { url: 'https://localhost/x', description: 'd', priceJpyc: '1', category: 'c' }],
    ['invalid_url', { url: 'http://127.0.0.1/x', description: 'd', priceJpyc: '1', category: 'c' }],
    ['invalid_url', { url: 'http://10.0.0.5/x', description: 'd', priceJpyc: '1', category: 'c' }],
    ['invalid_url', { url: 'http://169.254.169.254/latest', description: 'd', priceJpyc: '1', category: 'c' }],
    ['invalid_url', { url: 'http://192.168.1.1/x', description: 'd', priceJpyc: '1', category: 'c' }],
  ])('reject %s', (reason, body) => {
    expect(parseResourceInput(body, OWNER)).toEqual({ ok: false, reason });
  });

  it('requireAttestation: attested 無しは attestation_required', () => {
    const body = { url: 'https://a.jp/x', description: 'd', priceJpyc: '1', category: 'api' };
    expect(parseResourceInput(body, OWNER, { requireAttestation: true })).toEqual({
      ok: false,
      reason: 'attestation_required',
    });
    // attested:true なら通る。
    const ok = parseResourceInput({ ...body, attested: true }, OWNER, {
      requireAttestation: true,
    });
    expect(ok.ok).toBe(true);
  });

  it('requireAttestation 未指定 (編集) は attested 不要', () => {
    const body = { url: 'https://a.jp/x', description: 'd', priceJpyc: '1', category: 'api' };
    expect(parseResourceInput(body, OWNER).ok).toBe(true);
  });
});

describe('lib/x402/registry store', () => {
  it.each([
    'https://open-pay.jp/api/paid/demo',
    'http://open-pay.jp/api/paid/demo',
    'https://www.open-pay.jp/api/paid/demo',
    'http://WWW.OPEN-PAY.JP.:8080/api/paid/demo',
  ])('createResource rejects reserved origins without parseResourceInput: %s', async (url) => {
    const res = await createResource(
      input({ url }),
      'spoof',
      1000,
    );
    expect(res).toEqual({ ok: false, reason: 'invalid_url' });
    expect(store.kv.size).toBe(0);
    expect(store.lists.size).toBe(0);
  });

  it('createResource → getResource 往復 + 一覧 (owner / discovery) に出る', async () => {
    const res = await createResource(
      { merchant: OWNER, url: 'https://a.jp/x', description: 'd', priceJpyc: '100', category: 'api', payTo: OWNER },
      'id1',
      1000,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.resource.network).toBe('eip155:80002'); // testnet → Amoy CAIP-2
    expect(res.resource.active).toBe(true);
    expect(res.resource.updatedAt).toBe(1000);
    expect(await getResource('id1')).toEqual(res.resource);
    expect((await listResourcesForMerchant(OWNER))!.map((r) => r.id)).toContain('id1');
    expect((await listActiveResources())!.map((r) => r.id)).toContain('id1');
  });

  it('createResource: cap 到達なら too_many (原子的 cap・並列でも擦り抜けない)', async () => {
    // merchant index を cap (100) ぶん埋める → CAS_CREATE の LLEN 判定で -2 (作成しない)。
    store.lists.set(merchantResourcesKey(OWNER), Array(MAX_RESOURCES_PER_MERCHANT).fill('x'));
    const r = await createResource(input(), 'over', 1);
    expect(r).toEqual({ ok: false, reason: 'too_many' });
    expect(await getResource('over')).toBeNull(); // 保存もされない (原子的)
  });

  it('createResource: cap-1 件なら作成できる (境界)', async () => {
    store.lists.set(merchantResourcesKey(OWNER), Array(MAX_RESOURCES_PER_MERCHANT - 1).fill('x'));
    const r = await createResource(input(), 'last', 1);
    expect(r.ok).toBe(true);
  });

  it('createResource: KV エラー → storage (route は 503)', async () => {
    store.failEval = true;
    expect(await createResource(input(), 'x', 1)).toEqual({ ok: false, reason: 'storage' });
  });

  it('listActiveResources は inactive を除外', async () => {
    await createResource(
      { merchant: OWNER, url: 'https://a', description: 'd', priceJpyc: '1', category: 'c', payTo: OWNER },
      'act',
      1,
    );
    const inactive: X402Resource = {
      id: 'ina',
      merchant: OWNER,
      url: 'https://b',
      description: 'd',
      priceJpyc: '1',
      category: 'c',
      payTo: OWNER,
      network: 'eip155:80002',
      active: false,
      createdAt: 1,
    };
    store.kv.set(resourceKey('ina'), JSON.stringify(inactive));
    store.lists.set(RESOURCES_INDEX, ['ina', 'act']);
    const ids = (await listActiveResources())!.map((r) => r.id);
    expect(ids).toContain('act');
    expect(ids).not.toContain('ina');
  });

  it('hidden は index と owner 一覧に残し、公開 listActiveResources だけから除外', async () => {
    await createResource(input(), 'hidden', 1);
    const current = (await getResource('hidden'))!;
    store.kv.set(resourceKey('hidden'), JSON.stringify({ ...current, hidden: true }));

    expect(store.lists.get(RESOURCES_INDEX)).toContain('hidden');
    expect((await listActiveResources())!.map((r) => r.id)).not.toContain('hidden');
    expect((await listResourcesForMerchant(OWNER))!.map((r) => r.id)).toContain('hidden');
  });

  // N-5: hidden は resource の状態なので、owner が DELETE → 同一 URL で再登録すれば
  // まっさらな掲載を作り直せた。hidden 済の削除は URL 台帳 (30 日) に記録し、同じ URL の
  // 新規登録に hidden を継承させる。
  describe('hidden URL 台帳 (delete → 再登録での hidden 洗い流しを塞ぐ)', () => {
    const HIDDEN_URL = 'https://a.jp/hidden-listing';

    async function hideAndDelete(id: string, url = HIDDEN_URL) {
      await createResource(input({ url }), id, 1);
      const current = (await getResource(id))!;
      store.kv.set(resourceKey(id), JSON.stringify({ ...current, hidden: true }));
      expect(await deactivateResource(id, OWNER)).toEqual({ ok: true });
    }

    it('hide → delete → 同一 URL で再登録すると hidden を継承する', async () => {
      await hideAndDelete('old');

      const created = await createResource(input({ url: HIDDEN_URL }), 'new', 2);

      expect(created).toMatchObject({ ok: true });
      expect(created.ok && created.resource.hidden).toBe(true);
      // 保存側も hidden = 公開カタログに出ない (owner 一覧には出る)。
      expect((await getResource('new'))!.hidden).toBe(true);
      expect((await listActiveResources())!.map((r) => r.id)).not.toContain('new');
      expect((await listResourcesForMerchant(OWNER))!.map((r) => r.id)).toContain('new');
    });

    it('別 URL の登録は hidden にならない', async () => {
      await hideAndDelete('old');

      const created = await createResource(
        input({ url: 'https://a.jp/other-listing' }),
        'other',
        2,
      );

      expect(created.ok && created.resource.hidden).toBeUndefined();
      expect((await listActiveResources())!.map((r) => r.id)).toContain('other');
    });

    it('hidden でない掲載の削除は台帳に載せない', async () => {
      await createResource(input({ url: HIDDEN_URL }), 'plain', 1);
      expect(await deactivateResource('plain', OWNER)).toEqual({ ok: true });

      const created = await createResource(input({ url: HIDDEN_URL }), 'again', 2);

      expect(created.ok && created.resource.hidden).toBeUndefined();
    });

    it('台帳が失効した後 (30 日超) は hidden を継承しない', async () => {
      await hideAndDelete('old');
      store.clockMs = 30 * 24 * 60 * 60 * 1000 + 1;

      const created = await createResource(input({ url: HIDDEN_URL }), 'later', 2);

      expect(created.ok && created.resource.hidden).toBeUndefined();
      expect((await listActiveResources())!.map((r) => r.id)).toContain('later');
    });

    it('fragment / 既定ポート違いは同じ URL とみなす (台帳の正規化)', async () => {
      await hideAndDelete('old', 'https://a.jp/hidden-listing');

      const created = await createResource(
        input({ url: 'https://a.jp:443/hidden-listing#frag' }),
        'variant',
        2,
      );

      expect(created.ok && created.resource.hidden).toBe(true);
    });
  });

  it('recordSettlement 保存 (会計記録)', async () => {
    const ok = await recordSettlement({
      id: 's1',
      payer: OWNER,
      payTo: OWNER,
      amount: '1000',
      fee: '10',
      txHash: `0x${'a'.repeat(64)}`,
      network: 'eip155:80002',
      createdAt: 1,
    });
    expect(ok).toBe(true);
    expect(store.kv.has('x402:settlement:s1')).toBe(true);
    // 期限と一覧は tests/lib/x402/settlementRetention-lua.test.ts。
  });
});

describe('lib/x402/registry updateResource (owner 編集)', () => {
  beforeEach(async () => {
    await createResource(input(), 'id1', 1000);
  });

  it('owner が編集可能フィールドを更新 (id/merchant/network/createdAt/active は不変)', async () => {
    const newPayTo = getAddress('0x2222222222222222222222222222222222222222');
    const r = await updateResource(
      'id1',
      OWNER,
      input({
        url: 'https://a.jp/y',
        description: 'd2',
        priceJpyc: '200',
        category: 'data',
        payTo: newPayTo,
        docsUrl: 'https://docs.example.jp/openapi.json',
        license: 'Commercial reuse with attribution.',
      }),
      2000,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.resource.url).toBe('https://a.jp/y');
    expect(r.resource.description).toBe('d2');
    expect(r.resource.priceJpyc).toBe('200');
    expect(r.resource.category).toBe('data');
    expect(r.resource.payTo).toBe(newPayTo);
    expect(r.resource.docsUrl).toBe('https://docs.example.jp/openapi.json');
    expect(r.resource.license).toBe('Commercial reuse with attribution.');
    expect(r.resource.updatedAt).toBe(2000);
    // 不変フィールド
    expect(r.resource.id).toBe('id1');
    expect(r.resource.merchant).toBe(OWNER);
    expect(r.resource.network).toBe('eip155:80002');
    expect(r.resource.createdAt).toBe(1000);
    expect(r.resource.active).toBe(true);
    // KV に永続化されている (再読込で同値)
    expect(await getResource('id1')).toEqual(r.resource);
  });

  it('更新は公開カタログ・owner 一覧に反映される', async () => {
    await updateResource('id1', OWNER, input({ priceJpyc: '777' }));
    expect((await listActiveResources())![0].priceJpyc).toBe('777');
    expect((await listResourcesForMerchant(OWNER))![0].priceJpyc).toBe('777');
  });

  it('URL 変更時だけ verification をリセットし、hidden は保持する', async () => {
    const current = (await getResource('id1'))!;
    store.kv.set(
      resourceKey('id1'),
      JSON.stringify({
        ...current,
        hidden: true,
        verification: {
          lastCheckedAt: '2026-07-14T00:00:00.000Z',
          failures: 3,
          lastRunId: '2026071400',
          probedUrl: current.url,
        },
      }),
    );
    await updateResource('id1', OWNER, input({ priceJpyc: '2' }));
    expect(await getResource('id1')).toMatchObject({
      hidden: true,
      verification: { failures: 3 },
    });

    await updateResource(
      'id1',
      OWNER,
      input({ url: 'https://a.jp/new-paid', priceJpyc: '3' }),
    );
    const changed = await getResource('id1');
    // 連続失敗カウンタは新 URL 用に仕切り直す。
    expect(changed).not.toHaveProperty('verification');
    // B6: hidden (cron が付けた moderation 状態) は URL 変更では落ちない。
    expect(changed).toMatchObject({ hidden: true });
  });

  // B6 の要: hidden を「別 URL へ PATCH → 元 URL へ PATCH し直す」往復で洗い流せてはならない。
  // 復帰は cron 再検証が ok_402_openpay を観測する正規経路のみ。
  it('URL の往復 PATCH で hidden を解除できない', async () => {
    const original = (await getResource('id1'))!;
    store.kv.set(
      resourceKey('id1'),
      JSON.stringify({
        ...original,
        hidden: true,
        verification: {
          lastCheckedAt: '2026-07-14T00:00:00.000Z',
          failures: 3,
          lastRunId: '2026071400',
          probedUrl: original.url,
        },
      }),
    );

    await updateResource('id1', OWNER, input({ url: 'https://a.jp/decoy' }));
    await updateResource('id1', OWNER, input({ url: original.url }));

    expect(await getResource('id1')).toMatchObject({
      url: original.url,
      hidden: true,
    });
    expect((await listActiveResources())!.map((r) => r.id)).not.toContain('id1');
  });

  // 監査 R2-H-01: URL を替える編集は、標準の形の書き方だけ (lib/x402/resourceUrlForm.ts)。route の事前の読取が null でも
  // ここで止まる (「替えたか」は保存されている URL で決める)。
  it.each([
    ['https://a.jp/y#frag', 'https://a.jp/y'],
    ['https://@a.jp/y', 'https://a.jp/y'],
    ['https://a.jp:/y', 'https://a.jp/y'],
    ['https://a.jp./y', 'https://a.jp/y'],
    ['https://A.JP:443/x', 'https://a.jp/x'],
    ['https://a.jp/./x', 'https://a.jp/x'],
  ])('URL を標準の形でない書き方へ替える編集 → url_not_canonical (保存しない): %s', async (url, canonical) => {
    const before = await getResource('id1');
    expect(await updateResource('id1', OWNER, input({ url, priceJpyc: '999' }))).toEqual({
      ok: false, reason: 'url_not_canonical', canonical,
    });
    expect(await getResource('id1')).toEqual(before);
  });

  it('古い書き方のまま保存されている掲載は、URL を変えない編集なら通す (標準の形へ直す編集も通す)', async () => {
    const legacy = 'https://A.JP:443/x#old';
    store.kv.set(resourceKey('id1'), JSON.stringify({ ...(await getResource('id1'))!, url: legacy }));
    const same = await updateResource('id1', OWNER, input({ url: legacy, priceJpyc: '5' }));
    expect(same).toMatchObject({ ok: true, resource: { url: legacy, priceJpyc: '5' } });
    // 別の、標準の形でない書き方へは替えられない。
    expect(await updateResource('id1', OWNER, input({ url: 'https://A.JP:443/x' }))).toEqual({
      ok: false, reason: 'url_not_canonical', canonical: 'https://a.jp/x',
    });
    const fixed = await updateResource('id1', OWNER, input({ url: 'https://a.jp/x', priceJpyc: '6' }));
    expect(fixed).toMatchObject({ ok: true, resource: { url: 'https://a.jp/x', priceJpyc: '6' } });
  });

  it('存在しない id は、書き方より先に not_found', async () => {
    expect(await updateResource('nope', OWNER, input({ url: 'https://A.JP/x' }))).toEqual({ ok: false, reason: 'not_found' });
  });

  it('他人の掲載と削除済みの掲載は、別の書き方の URL でも今までどおり forbidden / not_found (保存しない)', async () => {
    const before = await getResource('id1');
    expect(await updateResource('id1', STRANGER, input({ merchant: STRANGER, payTo: STRANGER, url: 'https://A.JP/z' })))
      .toEqual({ ok: false, reason: 'forbidden' });
    expect(await getResource('id1')).toEqual(before);
    await deactivateResource('id1', OWNER);
    const deleted = await getResource('id1');
    expect(await updateResource('id1', OWNER, input({ url: 'https://A.JP/z' }))).toEqual({ ok: false, reason: 'not_found' });
    expect(await getResource('id1')).toEqual(deleted);
  });

  it('他人 (merchant !== owner) → forbidden で更新させない', async () => {
    const r = await updateResource('id1', STRANGER, input({ merchant: STRANGER, payTo: STRANGER }));
    expect(r).toEqual({ ok: false, reason: 'forbidden' });
    // 元のまま (書き換わっていない)
    expect((await getResource('id1'))!.payTo).toBe(OWNER);
  });

  it('存在しない id → not_found', async () => {
    expect(await updateResource('nope', OWNER, input())).toEqual({ ok: false, reason: 'not_found' });
  });

  it('KV エラー → storage (not_found と区別)', async () => {
    store.failEval = true;
    const r = await updateResource('id1', OWNER, input({ priceJpyc: '5' }));
    expect(r).toEqual({ ok: false, reason: 'storage' });
  });

  it('破損 JSON (malformed) → storage (throw せず)', async () => {
    store.kv.set(resourceKey('id1'), '{not json');
    expect(await updateResource('id1', OWNER, input())).toEqual({ ok: false, reason: 'storage' });
  });

  it('soft-delete 済の編集は拒否 (監査データ保護・フィールド不変)', async () => {
    await deactivateResource('id1', OWNER);
    const before = await getResource('id1');
    const r = await updateResource('id1', OWNER, input({ priceJpyc: '9999', payTo: STRANGER }));
    expect(r).toEqual({ ok: false, reason: 'not_found' });
    expect(await getResource('id1')).toEqual(before); // 削除済 record は書き換わらない
  });
});

describe('lib/x402/registry deactivateResource (owner soft-delete)', () => {
  beforeEach(async () => {
    await createResource(input(), 'id1', 1000);
  });

  it('owner が無効化 → active:false・公開カタログと owner 一覧から消える (KV には残る)', async () => {
    const r = await deactivateResource('id1', OWNER);
    expect(r).toEqual({ ok: true });
    expect((await getResource('id1'))!.active).toBe(false); // データは残る (監査)
    expect(store.lists.get(RESOURCES_INDEX)).not.toContain('id1');
    expect((await listActiveResources())!.map((x) => x.id)).not.toContain('id1');
    expect((await listResourcesForMerchant(OWNER))!.map((x) => x.id)).not.toContain('id1');
  });

  it('無効化 id を discovery index から除去し、500 件 cap の奥にいた active を復帰させる', async () => {
    const fillerIds = Array.from({ length: 499 }, (_, i) => `f${i}`);
    const ids = ['gone', ...fillerIds, 'edge'];
    for (const id of ids) {
      store.kv.set(resourceKey(id), JSON.stringify(resource(id)));
    }
    store.lists.set(RESOURCES_INDEX, ids);

    expect((await listActiveResources())!.map((x) => x.id)).not.toContain('edge');
    expect(await deactivateResource('gone', OWNER)).toEqual({ ok: true });

    const index = store.lists.get(RESOURCES_INDEX) ?? [];
    expect(index).not.toContain('gone');
    expect(index).toHaveLength(500);
    expect((await listActiveResources())!.map((x) => x.id)).toContain('edge');
  });

  it('既に無効 → 冪等に ok', async () => {
    await deactivateResource('id1', OWNER);
    expect(await deactivateResource('id1', OWNER)).toEqual({ ok: true });
  });

  it('他人 → forbidden で無効化させない', async () => {
    expect(await deactivateResource('id1', STRANGER)).toEqual({ ok: false, reason: 'forbidden' });
    expect((await getResource('id1'))!.active).toBe(true);
  });

  it('存在しない id → not_found', async () => {
    expect(await deactivateResource('nope', OWNER)).toEqual({ ok: false, reason: 'not_found' });
  });

  it('KV エラー → storage (not_found と区別)', async () => {
    store.failEval = true;
    expect(await deactivateResource('id1', OWNER)).toEqual({ ok: false, reason: 'storage' });
  });

  it('破損 JSON (malformed) → storage (throw せず)', async () => {
    store.kv.set(resourceKey('id1'), '{not json');
    expect(await deactivateResource('id1', OWNER)).toEqual({ ok: false, reason: 'storage' });
  });
});

describe('lib/x402/registry listResourcesForMerchant (active のみ)', () => {
  it('無効化済は owner 一覧から除外・有効分は残す', async () => {
    await createResource(input(), 'keep', 1);
    await createResource(input({ url: 'https://a.jp/gone' }), 'gone', 2);
    await deactivateResource('gone', OWNER);
    const ids = (await listResourcesForMerchant(OWNER))!.map((r) => r.id);
    expect(ids).toContain('keep');
    expect(ids).not.toContain('gone');
  });

  it('KV エラー (index 読取) → null ([] と誤認させない・outage 中の誤表示防止)', async () => {
    store.failLrange = true;
    expect(await listResourcesForMerchant(OWNER)).toBeNull();
  });

  it('KV エラー (record 単体取得) → null (有界並列でも 1 件でも失敗で null)', async () => {
    await createResource(input(), 'r1', 1);
    await createResource(input({ url: 'https://a.jp/b' }), 'r2', 2);
    store.failGet = true; // index は引けるが各 record の取得が失敗
    expect(await listResourcesForMerchant(OWNER)).toBeNull();
  });
});

describe('lib/x402/registry countMerchantResources (上限判定・soft-delete 込み)', () => {
  it('soft-delete 済も数える (create→delete 反復の濫用を上限が捕捉)', async () => {
    await createResource(input(), 'a', 1);
    await createResource(input({ url: 'https://a.jp/b' }), 'b', 2);
    await deactivateResource('b', OWNER);
    // owner 一覧 (active) は 1、cap 判定の総数は 2。
    expect((await listResourcesForMerchant(OWNER))!.length).toBe(1);
    expect(await countMerchantResources(OWNER)).toBe(2);
  });

  it('KV エラー → null (0 件と誤認して上限 bypass させない)', async () => {
    store.failLrange = true;
    expect(await countMerchantResources(OWNER)).toBeNull();
  });
});

describe('lib/x402/registry usdc (dual-rail 面)', () => {
  const base = {
    url: 'https://a.jp/x',
    description: 'd',
    priceJpyc: '100',
    category: 'api',
  };
  const SELLER_USDC = '0x3333333333333333333333333333333333333333';

  it('parse: usdc 省略 → input.usdc なし (これまで通り)', () => {
    const r = parseResourceInput(base, OWNER);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.input.usdc).toBeUndefined();
  });

  it('parse: usdc 指定 (payTo 省略 → JPYC 側 payTo を継承・serviceName 任意)', () => {
    const r = parseResourceInput(
      { ...base, usdc: { priceUsd: '0.005', serviceName: ' My API ' } },
      OWNER,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.input.usdc).toEqual({
        payTo: OWNER,
        priceUsd: '0.005',
        serviceName: 'My API',
      });
    }
  });

  it('parse: usdc.payTo 指定 → checksum 化される', () => {
    const r = parseResourceInput(
      { ...base, usdc: { priceUsd: '1', payTo: SELLER_USDC } },
      OWNER,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.input.usdc).toEqual({
        payTo: getAddress(SELLER_USDC),
        priceUsd: '1',
      });
    }
  });

  it.each([
    [{ priceUsd: '0' }, 'invalid_usdc_price'], // 0 額 settle を作らない
    [{ priceUsd: '0.0' }, 'invalid_usdc_price'],
    [{ priceUsd: '$0.005' }, 'invalid_usdc_price'], // 保存形は $ なしに限定
    [{ priceUsd: '0.0000001' }, 'invalid_usdc_price'], // 小数 7 桁 (USDC decimals 超)
    [{ priceUsd: '1000000' }, 'invalid_usdc_price'], // 整数部 7 桁
    [{ priceUsd: '01' }, 'invalid_usdc_price'],
    [{ priceUsd: 5 }, 'invalid_usdc_price'], // 数値型は不可 (文字列のみ)
    [{}, 'invalid_usdc_price'],
    [{ priceUsd: '1', payTo: 'not-an-address' }, 'invalid_usdc_pay_to'],
    [{ priceUsd: '1', serviceName: 'x'.repeat(61) }, 'invalid_usdc_service_name'],
    [{ priceUsd: '1', serviceName: 42 }, 'invalid_usdc_service_name'],
  ])('parse: 不正 usdc %j → %s', (usdc, reason) => {
    expect(parseResourceInput({ ...base, usdc }, OWNER)).toEqual({ ok: false, reason });
  });

  it('parse: usdc が object 以外 → invalid_usdc', () => {
    expect(parseResourceInput({ ...base, usdc: 'yes' }, OWNER)).toEqual({
      ok: false,
      reason: 'invalid_usdc',
    });
    expect(parseResourceInput({ ...base, usdc: [1] }, OWNER)).toEqual({
      ok: false,
      reason: 'invalid_usdc',
    });
  });

  it('store: create → get 往復で usdc が保存される', async () => {
    const usdc = { payTo: getAddress(SELLER_USDC), priceUsd: '0.01', serviceName: 'S' };
    const res = await createResource(input({ usdc }), 'u1', 1000);
    expect(res.ok).toBe(true);
    expect((await getResource('u1'))?.usdc).toEqual(usdc);
  });

  it('store: update で usdc を追加・除去できる (空 = 面を外す)', async () => {
    await createResource(input(), 'u2', 1000);
    const usdc = { payTo: OWNER, priceUsd: '2' };
    const up = await updateResource('u2', OWNER, input({ usdc }), 2000);
    expect(up.ok).toBe(true);
    expect((await getResource('u2'))?.usdc).toEqual(usdc);
    const off = await updateResource('u2', OWNER, input(), 3000);
    expect(off.ok).toBe(true);
    expect((await getResource('u2'))?.usdc).toBeUndefined();
  });

  it('parse: usdc.arc === true は arc:true で保存される', () => {
    const r = parseResourceInput({ ...base, usdc: { priceUsd: '0.005', arc: true } }, OWNER);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.input.usdc).toEqual({ payTo: OWNER, priceUsd: '0.005', arc: true });
  });

  it.each([[undefined], [false]])('parse: usdc.arc=%s は項目なし (既存の保存形と byte 一致)', (arc) => {
    const withArc = parseResourceInput({ ...base, usdc: { priceUsd: '0.005', arc } }, OWNER);
    const without = parseResourceInput({ ...base, usdc: { priceUsd: '0.005' } }, OWNER);
    expect(withArc.ok && without.ok).toBe(true);
    if (withArc.ok && without.ok) {
      expect(Object.keys(withArc.input.usdc!)).not.toContain('arc');
      expect(JSON.stringify(withArc.input.usdc)).toBe(JSON.stringify(without.input.usdc));
    }
  });

  it.each([['true'], ['1'], [1], [0], [null], [{}], [[]]])('parse: usdc.arc=%j → invalid_usdc_arc', (arc) => {
    expect(parseResourceInput({ ...base, usdc: { priceUsd: '1', arc } }, OWNER)).toEqual({
      ok: false,
      reason: 'invalid_usdc_arc',
    });
  });

  it('store: owner の update で arc を付け外しできる', async () => {
    await createResource(input({ usdc: { payTo: OWNER, priceUsd: '1' } }), 'u3', 1000);
    expect((await getResource('u3'))?.usdc).toEqual({ payTo: OWNER, priceUsd: '1' });
    const on = await updateResource(
      'u3', OWNER, input({ usdc: { payTo: OWNER, priceUsd: '1', arc: true } }), 2000,
    );
    expect(on.ok).toBe(true);
    expect((await getResource('u3'))?.usdc).toEqual({ payTo: OWNER, priceUsd: '1', arc: true });
    const off = await updateResource(
      'u3', OWNER, input({ usdc: { payTo: OWNER, priceUsd: '1' } }), 3000,
    );
    expect(off.ok).toBe(true);
    expect((await getResource('u3'))?.usdc).toEqual({ payTo: OWNER, priceUsd: '1' });
  });
});


describe('optional title / trigger parsing', () => {
  it.each([['title', 60], ['trigger', 200]] as const)('%s: sanitizes before validating the boundary', (field, max) => {
    const value = '天'.repeat(max);
    expect(parseResourceInput({ ...input(), [field]: ` \u0000${value}\n ` }, OWNER)).toMatchObject({
      ok: true, input: { [field]: value },
    });
    expect(parseResourceInput({ ...input(), [field]: value + '天' }, OWNER)).toEqual({
      ok: false, reason: `invalid_${field}`,
    });
    for (const empty of [undefined, '', ' \u0000\n ']) {
      const result = parseResourceInput({ ...input(), [field]: empty }, OWNER);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.input[field]).toBeUndefined();
    }
    for (const invalid of [null, 1, true, [], {}]) {
      expect(parseResourceInput({ ...input(), [field]: invalid }, OWNER)).toEqual({
        ok: false, reason: `invalid_${field}`,
      });
    }
  });
});
