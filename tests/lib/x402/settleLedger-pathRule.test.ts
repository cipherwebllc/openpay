// x402 settle 台帳と、審査済みの掲載の型 (D7 の案 1)。ジョブごとの支払い URL で買われた settle は、
// 末尾の ID を先頭 6 文字に切り詰めて書く (月バケットと payer 索引の両方)。
//   - 切り詰めは、型の公開を止めたあと (retired)・設定の全体が不正なときも、正しい項目があれば続ける。
//     撤回の直後に届く settle で、ジョブの ID の全体が支払人と同じ行に残らないようにするため。
//   - 掲載 ID (売上の帰属) は、買い手の SDK が実際にその型で払ったと言える行にだけ付ける。
//   - 切り詰める前の pathname のタグ (pathTag) を残す。購入履歴 (lib/agent/purchases.ts) と、買い手の手元の
//     履歴 (MCP の wallet_history) が、同じ購入に同じタグを出す。
//   - 設定が空・型に合わない resource の行は、今までと同じ形 (1 バイトも変わらない・KV も読まない)。

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const kv = vi.hoisted(() => ({ kvLpush: vi.fn(), kvGet: vi.fn(), kvLrange: vi.fn() }));
vi.mock('@/lib/kv', () => kv);
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn() } }));

import { readPayerPurchases } from '@/lib/agent/purchases';
import { resourceUrlClaimKey } from '@/lib/x402/resourceUrlClaim.mjs';
import { recordSettleLedger, type SettleLedgerEntry } from '@/lib/x402/settleLedger';

const ORIGIN = 'https://tools.appfav.net';
const PREFIX = '/api/v1/pay/web-diff-1/';
const SAMPLE = `${ORIGIN}${PREFIX}job_SAMPLE0000000000000000`;
const JOB = `${ORIGIN}${PREFIX}job_Ab_dEf-hIjKlMnOpQrStUv`;
// 先頭 6 文字 (job_Ab) が同じ、別のジョブ。
const SIBLING_JOB = `${ORIGIN}${PREFIX}job_Ab${'0'.repeat(20)}`;
const TRUNCATED = `${ORIGIN}${PREFIX}job_Ab`;
const SELLER = '0x00000000000000000000000000000000000000A1';
const OTHER_SELLER = '0x00000000000000000000000000000000000000b2';
const LISTING_ID = '3f2c1d9e-0a1b-4c2d-8e3f-123456789abc';
const RULE = { listingId: LISTING_ID, origin: ORIGIN, payTo: SELLER, resource: SAMPLE, prefix: PREFIX, idPrefix: 'job_', idLength: 22 };
const CONFIG = JSON.stringify([RULE]);
const tagOf = (url: string) => createHash('sha256').update(new URL(url).pathname).digest('hex').slice(0, 8);

const ENTRY: SettleLedgerEntry = {
  at: '2026-12-09T00:00:00.000Z',
  source: 'jpyc-facilitator',
  network: 'eip155:137',
  resource: JOB,
  payer: '0x7e571e959cc7c75ccdd2eac24f8775ea2eaa2f09',
  payTo: SELLER,
  amount: '2',
  asset: 'JPYC',
  fee: '1',
  tx: '0xdead',
};

function written(): string[] {
  return kv.kvLpush.mock.calls.map((call) => call[1] as string);
}
function row(): SettleLedgerEntry {
  return JSON.parse(written()[0]) as SettleLedgerEntry;
}

beforeEach(() => {
  kv.kvLpush.mockReset();
  kv.kvLpush.mockResolvedValue({ ok: true, value: 1 });
  kv.kvGet.mockReset();
  // 既定: その URL を URL そのものとして持つ掲載は無い。
  kv.kvGet.mockResolvedValue({ ok: true, value: null });
  kv.kvLrange.mockReset();
  delete process.env.X402_REVIEWED_PATH_RULES;
});
afterEach(() => {
  delete process.env.X402_REVIEWED_PATH_RULES;
});

describe('settleLedger と審査済みの型: 切り詰め', () => {
  it('設定が空なら、ジョブの URL の行も入力のまま (今までと同じ JSON・KV は読まない)', async () => {
    await recordSettleLedger(ENTRY);

    expect(written()).toEqual([JSON.stringify(ENTRY), JSON.stringify(ENTRY)]);
    expect(kv.kvGet).not.toHaveBeenCalled();
  });

  it('型の中の URL は ID を先頭 6 文字に切り詰め、pathTag と掲載 ID を付ける (月バケットと payer 索引の両方)', async () => {
    process.env.X402_REVIEWED_PATH_RULES = CONFIG;

    await recordSettleLedger(ENTRY);

    const expected = JSON.stringify({ ...ENTRY, resource: TRUNCATED, pathTag: tagOf(JOB), listingId: LISTING_ID });
    expect(written()).toEqual([expected, expected]);
    expect(kv.kvLpush.mock.calls.map((call) => call[0] as string)).toEqual([
      expect.stringMatching(/^x402:settle:ledger:\d{4}-\d{2}$/),
      `x402:settle:payer:${ENTRY.payer}`,
    ]);
    for (const line of written()) {
      expect(line).not.toContain('job_Ab_dEf-hIjKlMnOpQrStUv');
      expect(line).not.toContain('dEf-hIjKlMnOpQrStUv');
    }
    // 既存の項目の並びは変えず、新しい項目は末尾に足す (追加だけ)。
    expect(Object.keys(row())).toEqual([...Object.keys(ENTRY), 'pathTag', 'listingId']);
  });

  it('query・fragment つきの書き方でも、ID の全体と query を残さない (型で払える書き方ではないので掲載 ID は付けない)', async () => {
    process.env.X402_REVIEWED_PATH_RULES = CONFIG;

    await recordSettleLedger({ ...ENTRY, resource: `${JOB}?email=someone%40example.com#x` });

    expect(row().resource).toBe(TRUNCATED);
    expect(row().pathTag).toBe(tagOf(JOB));
    expect('listingId' in row()).toBe(false);
    expect(written().join('')).not.toContain('someone');
    expect(kv.kvGet).not.toHaveBeenCalled();
  });

  it.each([
    ['型の外の URL', 'https://tools.appfav.net/api/v1/other/job_Ab_dEf-hIjKlMnOpQrStUv'],
    ['別の origin', JOB.replace('tools.appfav.net', 'other.example')],
    ['first-party の URL', 'https://open-pay.jp/api/paid/demo'],
    ['空の resource', ''],
  ])('%s の行は、設定があっても入力のまま (KV は読まない)', async (_label, resource) => {
    process.env.X402_REVIEWED_PATH_RULES = CONFIG;
    const entry = { ...ENTRY, resource };

    await recordSettleLedger(entry);

    expect(written()).toEqual([JSON.stringify(entry), JSON.stringify(entry)]);
    expect(kv.kvGet).not.toHaveBeenCalled();
  });
});

describe('settleLedger と審査済みの型: 月バケット', () => {
  it('帰属の確認 (KV の読み取り) の待ちが月末をまたいでも、記録を始めた月のバケットに書く', async () => {
    process.env.X402_REVIEWED_PATH_RULES = CONFIG;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T23:59:59.000Z'));
      kv.kvGet.mockImplementation(async () => {
        // 読み取りに 2 秒かかって失敗し、その間に年が明けた。
        vi.setSystemTime(new Date('2027-01-01T00:00:01.000Z'));
        throw new Error('kv timeout');
      });

      await recordSettleLedger({ ...ENTRY, at: '2026-12-31T23:59:59.000Z' });

      expect(kv.kvGet).toHaveBeenCalledTimes(1);
      expect(kv.kvLpush.mock.calls[0][0]).toBe('x402:settle:ledger:2026-12');
      // 帰属は確かめられなかったので、切り詰めた行を掲載 ID なしで書く。
      expect(row()).toMatchObject({ resource: TRUNCATED, pathTag: tagOf(JOB) });
      expect('listingId' in row()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('settleLedger と審査済みの型: 型の公開を止めたあとも切り詰める', () => {
  it('retired の型: 公開は止まっているが、遅れて届いた settle は切り詰め、その掲載の売上に数える', async () => {
    process.env.X402_REVIEWED_PATH_RULES = JSON.stringify([{ ...RULE, retired: true }]);

    await recordSettleLedger(ENTRY);

    expect(row()).toMatchObject({ resource: TRUNCATED, pathTag: tagOf(JOB), listingId: LISTING_ID });
    expect(written().join('')).not.toContain('dEf-hIjKlMnOpQrStUv');
  });

  it.each([
    ['隣の項目の形が違う', JSON.stringify([RULE, { listingId: 'x' }])],
    ['同じ掲載 ID が 2 回ある', JSON.stringify([RULE, { ...RULE, prefix: '/other/', resource: `${ORIGIN}/other/job_SAMPLE0000000000000000` }])],
  ])('設定の全体が不正 (%s) でも、正しい項目で切り詰める (掲載 ID は付けない)', async (_label, config) => {
    process.env.X402_REVIEWED_PATH_RULES = config;

    await recordSettleLedger(ENTRY);

    expect(row()).toMatchObject({ resource: TRUNCATED, pathTag: tagOf(JOB) });
    expect('listingId' in row()).toBe(false);
    expect(written().join('')).not.toContain('dEf-hIjKlMnOpQrStUv');
    expect(kv.kvGet).not.toHaveBeenCalled();
  });

  // 残る穴 (docs/ENV.md「Known gaps」と同じ 2 つ): JSON として読めない値と、項目を消した設定からは、型を知る
  // 手がかりが無い。だから運用では、取り下げた項目を retired にして残し続ける (消さない)。ここは、その手順を
  // 守らなかったときに何が起きるかの記録で、手順として認めているわけではない。記録そのものは落とさない。
  it.each([
    ['JSON として読めない', '[{'],
    ['項目を消してある (手順に反して、retired のまま残さなかった)', '[]'],
  ])('残る穴: 設定が %s ときは切り詰められない (入力のまま書く・throw しない)', async (_label, config) => {
    process.env.X402_REVIEWED_PATH_RULES = config;

    await expect(recordSettleLedger(ENTRY)).resolves.toBeUndefined();

    expect(written()).toEqual([JSON.stringify(ENTRY), JSON.stringify(ENTRY)]);
  });
});

describe('settleLedger と審査済みの型: 掲載 ID (売上の帰属)', () => {
  beforeEach(() => {
    process.env.X402_REVIEWED_PATH_RULES = CONFIG;
  });

  it('URL の持ち主を、登録の URL の印で 1 回だけ確かめる', async () => {
    await recordSettleLedger(ENTRY);

    expect(kv.kvGet).toHaveBeenCalledTimes(1);
    expect(kv.kvGet).toHaveBeenCalledWith(resourceUrlClaimKey(JOB));
  });

  it('代表 URL そのもの (持ち主はその掲載) は、その掲載に数える', async () => {
    kv.kvGet.mockResolvedValue({ ok: true, value: LISTING_ID });

    await recordSettleLedger({ ...ENTRY, resource: SAMPLE });

    expect(row()).toMatchObject({ resource: `${ORIGIN}${PREFIX}job_SA`, listingId: LISTING_ID });
  });

  it('その URL を別の掲載が URL そのものとして持っているなら、型の掲載には数えない (SDK は完全一致の掲載で払う)', async () => {
    kv.kvGet.mockResolvedValue({ ok: true, value: 'another-listing' });

    await recordSettleLedger(ENTRY);

    expect(row()).toMatchObject({ resource: TRUNCATED, pathTag: tagOf(JOB) });
    expect('listingId' in row()).toBe(false);
  });

  it.each([
    ['読み取りが失敗を返す', () => kv.kvGet.mockResolvedValue({ ok: false, reason: 'timeout' })],
    ['読み取りが throw する', () => kv.kvGet.mockRejectedValue(new Error('kv down'))],
    ['読み取りが同期で throw する', () => kv.kvGet.mockImplementation(() => { throw new Error('kv down'); })],
  ])('URL の持ち主を確かめられない (%s) ときは数えない。切り詰めた行は書く', async (_label, fail) => {
    fail();

    await expect(recordSettleLedger(ENTRY)).resolves.toBeUndefined();

    expect(kv.kvLpush).toHaveBeenCalledTimes(2);
    expect(row()).toMatchObject({ resource: TRUNCATED, pathTag: tagOf(JOB) });
    expect('listingId' in row()).toBe(false);
  });

  it('受取先が審査済みの受取先と違う行は数えない (他人の URL を名乗る settle。KV も読まない)', async () => {
    await recordSettleLedger({ ...ENTRY, payTo: OTHER_SELLER, listingId: LISTING_ID });

    expect(row().resource).toBe(TRUNCATED);
    expect('listingId' in row()).toBe(false);
    expect(kv.kvGet).not.toHaveBeenCalled();
  });

  it('受取先の大文字・小文字の違いは同じアドレスとして扱う', async () => {
    await recordSettleLedger({ ...ENTRY, payTo: SELLER.toLowerCase() });

    expect(row().listingId).toBe(LISTING_ID);
  });

  it('呼び出し側が渡した listingId・pathTag は使わない', async () => {
    kv.kvGet.mockResolvedValue({ ok: true, value: 'another-listing' });

    await recordSettleLedger({ ...ENTRY, listingId: 'forged', pathTag: 'forged00' });

    expect('listingId' in row()).toBe(false);
    expect(row().pathTag).toBe(tagOf(JOB));
  });

  // 正規化で形が変わる書き方。買い手の SDK は URL を正規化して掲載を引くが、URL の印の鍵は書いたままの URL から
  // 作る。食い違いうるので、切り詰めるだけで、数えない (印も読まない)。
  it.each([
    ['`/./` を含む', JOB.replace('/pay/', '/pay/./')],
    ['`/x/../` を含む', JOB.replace('/pay/', '/pay/x/../')],
    ['ホストが大文字', JOB.replace('tools.appfav.net', 'TOOLS.appfav.net')],
    ['既定の port つき', JOB.replace('tools.appfav.net', 'tools.appfav.net:443')],
    ['中身の無い query つき', `${JOB}?`],
  ])('%s 書き方の行は、切り詰めるが掲載 ID を付けない', async (_label, resource) => {
    await recordSettleLedger({ ...ENTRY, resource });

    expect(row()).toMatchObject({ resource: TRUNCATED, pathTag: tagOf(JOB) });
    expect('listingId' in row()).toBe(false);
    expect(kv.kvGet).not.toHaveBeenCalled();
    expect(written().join('')).not.toContain('dEf-hIjKlMnOpQrStUv');
  });

  // 受け入れた残り 2 (attributedListingId のコメント): 標準形でない書き方のまま残っている古い掲載が、同じ受取先で
  // このジョブの URL を完全一致で持っている場合。印は古い書き方の鍵にあり、標準形の URL からは見つからない。
  it('受け入れた残り: 古い掲載が `/./` つきの書き方でこの URL を持っていても、標準形の行は型の掲載に数えてしまう', async () => {
    const legacyKey = resourceUrlClaimKey(JOB.replace('/pay/', '/pay/./'));
    kv.kvGet.mockImplementation(async (key: string) => ({ ok: true, value: key === legacyKey ? 'legacy-listing' : null }));

    await recordSettleLedger(ENTRY);

    expect(kv.kvGet).toHaveBeenCalledTimes(1);
    expect(kv.kvGet).not.toHaveBeenCalledWith(legacyKey);
    expect(row().listingId).toBe(LISTING_ID);
  });

  it('同じ URL・同じ受取先の型が、違う掲載 ID で 2 つある (公開中と retired) ときは、どちらにも数えない', async () => {
    process.env.X402_REVIEWED_PATH_RULES = JSON.stringify([
      { ...RULE, retired: true },
      { ...RULE, listingId: 'renewed' },
    ]);

    await recordSettleLedger(ENTRY);

    expect(row()).toMatchObject({ resource: TRUNCATED, pathTag: tagOf(JOB) });
    expect('listingId' in row()).toBe(false);
    // どちらか決められないので、URL の持ち主も確かめない。
    expect(kv.kvGet).not.toHaveBeenCalled();
  });

  it('retired の型が 2 つ、違う掲載 ID で重なるときも数えない。順序を入れ替えても同じ', async () => {
    for (const config of [
      [{ ...RULE, retired: true }, { ...RULE, listingId: 'older', retired: true }],
      [{ ...RULE, listingId: 'older', retired: true }, { ...RULE, retired: true }],
    ]) {
      kv.kvLpush.mockClear();
      process.env.X402_REVIEWED_PATH_RULES = JSON.stringify(config);

      await recordSettleLedger(ENTRY);

      expect(row().resource).toBe(TRUNCATED);
      expect('listingId' in row()).toBe(false);
    }
  });

  it('同じ掲載 ID の型が 2 つ重なる (同じ掲載を審査し直した) ときは、その掲載に数える', async () => {
    process.env.X402_REVIEWED_PATH_RULES = JSON.stringify([{ ...RULE, retired: true }, RULE]);

    await recordSettleLedger(ENTRY);

    expect(row().listingId).toBe(LISTING_ID);
  });

  // 受け入れた残り (lib/x402/settleLedger.ts の attributedListingId のコメント): 買い手が別の掲載の完全一致で
  // 払ったあと、この行を書く前にその掲載が URL を変えるか消えると、URL の印はもう無い。その行は型の掲載に数える。
  // 購入の時点の掲載を settle の経路で記録しないかぎり区別できない (money-path に付帯処理を足さない)。
  it('受け入れた残り: 完全一致の掲載が、購入のあと・記録の前に消えた行は、型の掲載に数えてしまう', async () => {
    // 購入の時点では another-listing がこの URL を持っていた。記録の時点では印が消えている。
    kv.kvGet.mockResolvedValue({ ok: true, value: null });

    await recordSettleLedger(ENTRY);

    expect(row().listingId).toBe(LISTING_ID);
  });

  it('審査し直して受取先が変わった: 新しい型の受取先なら新しい掲載、古い受取先なら retired の掲載に数える', async () => {
    process.env.X402_REVIEWED_PATH_RULES = JSON.stringify([
      { ...RULE, retired: true },
      { ...RULE, listingId: 'renewed', payTo: OTHER_SELLER },
    ]);

    await recordSettleLedger({ ...ENTRY, payTo: OTHER_SELLER });
    await recordSettleLedger(ENTRY);

    const rows = written().map((line) => JSON.parse(line) as SettleLedgerEntry);
    expect(rows[0].listingId).toBe('renewed');
    expect(rows[2].listingId).toBe(LISTING_ID);
  });
});

describe('settleLedger と審査済みの型: 購入履歴の pathTag', () => {
  type HistoryModule = {
    startPurchase: (input: { env: Record<string, string>; url: string }) => Promise<unknown>;
    readHistory: (input: { env: Record<string, string>; limit?: number }) => Promise<{ items: Array<{ host: string; pathTag?: string }> }>;
  };
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'openpay-path-tag-'));
    process.env.X402_REVIEWED_PATH_RULES = CONFIG;
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  async function serverTags(resources: string[]): Promise<Array<string | undefined>> {
    for (const resource of resources) await recordSettleLedger({ ...ENTRY, resource });
    // payer 索引に書いた行を、そのまま購入履歴の読み手に返す。
    const lines = kv.kvLpush.mock.calls
      .filter((call) => (call[0] as string).startsWith('x402:settle:payer:'))
      .map((call) => call[1] as string);
    kv.kvLrange.mockResolvedValue({ ok: true, value: lines });
    const purchases = await readPayerPurchases(ENTRY.payer!);
    if (!purchases.ok) throw new Error('purchases unavailable');
    expect(JSON.stringify(purchases)).not.toContain('dEf-hIjKlMnOpQrStUv');
    return purchases.items.map((item) => item.resource.pathTag);
  }

  it('サーバーの購入履歴と MCP の手元の履歴が、同じ購入に同じ pathTag を出す', async () => {
    const history = (await import(
      pathToFileURL(resolve(process.cwd(), 'packages/x402-mcp/src/history.mjs')).href
    )) as HistoryModule;
    const env = { HOME: home, OPENPAY_X402_HOME: join(home, 'x402') };
    await history.startPurchase({ env, url: JOB });
    const local = await history.readHistory({ env, limit: 10 });

    const [server] = await serverTags([JOB]);

    expect(local.items).toHaveLength(1);
    expect(local.items[0]).toMatchObject({ host: 'tools.appfav.net', pathTag: tagOf(JOB) });
    expect(server).toBe(local.items[0].pathTag);
  });

  it('先頭 6 文字が同じ別のジョブは、台帳の URL は同じでも pathTag が違う', async () => {
    const tags = await serverTags([JOB, SIBLING_JOB]);

    expect(written().map((line) => (JSON.parse(line) as SettleLedgerEntry).resource)).toEqual(
      [TRUNCATED, TRUNCATED, TRUNCATED, TRUNCATED],
    );
    expect(new Set(tags)).toEqual(new Set([tagOf(JOB), tagOf(SIBLING_JOB)]));
    expect(tagOf(JOB)).not.toBe(tagOf(SIBLING_JOB));
  });

  it('pathTag の無い行 (今までの行) と、形の違う pathTag は、保存した URL から計算する', async () => {
    const plain = 'https://api.example.jp/paid/translate';
    kv.kvLrange.mockResolvedValue({
      ok: true,
      value: [
        JSON.stringify({ ...ENTRY, resource: plain }),
        JSON.stringify({ ...ENTRY, resource: plain, pathTag: 'NOT-A-TAG' }),
        JSON.stringify({ ...ENTRY, resource: plain, pathTag: 12345678 }),
      ],
    });

    const purchases = await readPayerPurchases(ENTRY.payer!);

    expect(purchases.ok && purchases.items.map((item) => item.resource.pathTag)).toEqual([
      tagOf(plain), tagOf(plain), tagOf(plain),
    ]);
  });
});
