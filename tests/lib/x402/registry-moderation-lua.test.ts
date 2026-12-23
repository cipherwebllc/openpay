// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeRedisLuaEngine, createFakeRedisStore, runRedisLua, type FakeRedisStore } from '../../_helpers/redisLua';

const holder = vi.hoisted(() => ({
  store: null as FakeRedisStore | null,
  beforeEval: null as (() => void) | null,
}));
vi.mock('@/lib/kv', () => ({
  kvGet: async (key: string) => ({ ok: true, value: holder.store!.strings.get(key) ?? null }),
  kvLrange: async (key: string, start: number, stop: number) => ({
    ok: true, value: (holder.store!.lists.get(key) ?? []).slice(start, stop + 1),
  }),
  kvEval: async (script: string, keys: string[], args: string[]) => {
    holder.beforeEval?.();
    holder.beforeEval = null;
    return { ok: true, value: await runRedisLua(script, keys, args, holder.store!) };
  },
}));

import {
  createResource, deactivateResource, getPublicResource, listActiveResources, listResourcesForMerchant,
  resourceKey, updateResource, type X402Resource, type X402ResourceInput,
} from '@/lib/x402/registry';
import { hiddenUrlLedgerKey, HIDDEN_URL_LEDGER_TTL_SEC } from '@/lib/x402/hiddenUrlLedger';
import { applyExternalReverify } from '@/lib/x402/reverify';
import { resourceUrlClaimKey } from '@/lib/x402/resourceUrlClaim.mjs';

const OWNER = '0x1111111111111111111111111111111111111111';
const TARGET = 'https://seller.example/x';
const DUMMY = 'https://seller.example/dummy';
const input = (url: string): X402ResourceInput => ({
  merchant: OWNER, payTo: OWNER, url, description: 'd', category: 'api', priceJpyc: '1',
});
const stored = (id: string): X402Resource => JSON.parse(holder.store!.strings.get(resourceKey(id))!);
function mark(id: string, overrides: Partial<X402Resource>) {
  holder.store!.strings.set(resourceKey(id), JSON.stringify({ ...stored(id), ...overrides }));
}
const verification = {
  lastOkAt: '2026-09-23T00:00:00.000Z', lastCheckedAt: '2026-09-23T00:00:00.000Z',
  lastRunId: 'run', failures: 0, probedUrl: DUMMY,
};

beforeEach(() => { holder.store = createFakeRedisStore(); holder.beforeEval = null; });
afterAll(closeRedisLuaEngine);

describe('registry moderation inheritance (real Lua)', () => {
  it.each([TARGET, TARGET + '?v=2'])('PATCH into a deleted hidden URL inherits hidden: %s', async (url) => {
    expect(await createResource(input(TARGET), 'old', 1)).toMatchObject({ ok: true });
    mark('old', { hidden: true });
    expect(await deactivateResource('old', OWNER)).toEqual({ ok: true });
    expect(await createResource(input(DUMMY), 'dummy', 2)).toMatchObject({ ok: true });
    mark('dummy', { verification });

    expect(await updateResource('dummy', OWNER, input(url), 3))
      .toMatchObject({ ok: true, resource: { url, hidden: true } });
    expect(stored('dummy').hidden).toBe(true);
    expect(stored('dummy')).not.toHaveProperty('verification');
    expect(holder.store!.strings.get(resourceUrlClaimKey(url))).toBe('dummy');
    expect(holder.store!.strings.has(resourceUrlClaimKey(DUMMY))).toBe(false);
    expect(await listActiveResources()).toEqual([]);
    expect(await listResourcesForMerchant(OWNER)).toEqual([expect.objectContaining({ id: 'dummy', hidden: true })]);
  });

  it('metadata-only PATCH does not rehide or reset verification', async () => {
    await createResource(input(DUMMY), 'dummy', 1);
    mark('dummy', { verification, hidden: false });
    holder.store!.strings.set(hiddenUrlLedgerKey(DUMMY), '1');
    expect(await updateResource('dummy', OWNER, { ...input(DUMMY), description: 'updated' }, 2))
      .toMatchObject({ ok: true, resource: { hidden: false, verification, description: 'updated' } });
  });

  it.each([false, true])('a clean target preserves the existing hidden=%s state', async (hidden) => {
    await createResource(input(DUMMY), 'dummy', 1);
    mark('dummy', { hidden, verification });
    expect(await updateResource('dummy', OWNER, input(TARGET), 2))
      .toMatchObject({ ok: true, resource: { url: TARGET, hidden } });
    expect(stored('dummy')).not.toHaveProperty('verification');
  });

  it('checks the ledger at CAS time, after the pre-read', async () => {
    await createResource(input(DUMMY), 'dummy', 1);
    holder.beforeEval = () => holder.store!.strings.set(hiddenUrlLedgerKey(TARGET), '1');
    expect(await updateResource('dummy', OWNER, input(TARGET + '?v=2'), 2))
      .toMatchObject({ ok: true, resource: { hidden: true } });
  });

  it.each([
    ['create', false], ['update', false], ['create', true], ['update', true],
  ] as const)('%s checks the legacy full-URL ledger without refreshing its TTL (expired=%s)', async (action, expired) => {
    if (action === 'update') await createResource(input(DUMMY), 'current', 1);
    // 旧バージョンのキーを独立に再現する。新 helper 由来のキーでは移行漏れを検出できない。
    const legacyKey = 'x402:hidden-url:' + createHash('sha256')
      .update('https://seller.example/x?v=1').digest('hex');
    holder.store!.strings.set(legacyKey, '1');
    holder.store!.setTtl(legacyKey, HIDDEN_URL_LEDGER_TTL_SEC);
    holder.store!.advance(expired ? (HIDDEN_URL_LEDGER_TTL_SEC + 1) * 1000 : 1000);
    // 編集で URL を替えられるのは標準の形だけ (updateResource が書き方を確かめる)。旧キーは標準の形の全文から作るので、
    // 編集はその形で当てる。書き方をそろえて旧キーを作る所は、新規登録の側で見る。
    const url = action === 'create' ? 'https://SELLER.EXAMPLE:443/x?v=1#fragment' : 'https://seller.example/x?v=1';
    const result = action === 'create'
      ? await createResource(input(url), 'current', 2)
      : await updateResource('current', OWNER, input(url), 2);
    expect(result.ok).toBe(true);
    expect(stored('current').hidden).toBe(expired ? undefined : true);
    expect(holder.store!.strings.has(hiddenUrlLedgerKey(url))).toBe(false);
    if (!expired) expect(holder.store!.getTtl(legacyKey)).toBe(HIDDEN_URL_LEDGER_TTL_SEC - 1);
  });
});

// PR-09b: 登録の probe が判定不能だった新規掲載 (pendingFirstVerification)。hidden の既存の仕組みに乗せる。
describe('first verification pending (real Lua)', () => {
  const ledgerKeys = () => holder.store!.keys().filter((key) => key.startsWith('x402:hidden-url:'));

  it('hidden + 印で作り、URL claim を持ち、一覧には出さず ID の照会と owner の一覧には出す', async () => {
    expect(await createResource(input(TARGET), 'pending', 1, { pendingFirstVerification: true }))
      .toMatchObject({ ok: true, resource: { hidden: true, pendingFirstVerification: true } });
    expect(stored('pending')).toMatchObject({ hidden: true, pendingFirstVerification: true });
    expect(holder.store!.strings.get(resourceUrlClaimKey(TARGET))).toBe('pending');
    expect(await listActiveResources()).toEqual([]);
    expect(await getPublicResource('pending'))
      .toEqual({ ok: true, resource: expect.objectContaining({ id: 'pending', pendingFirstVerification: true }) });
    expect(await listResourcesForMerchant(OWNER)).toEqual([expect.objectContaining({ id: 'pending', hidden: true })]);
  });

  it('移行なし: 印なしの作成は従来どおり公開・印のない hidden は ID の照会でも隠す', async () => {
    expect(await createResource(input(TARGET), 'visible', 1)).toMatchObject({ ok: true });
    expect(stored('visible')).not.toHaveProperty('hidden');
    expect(stored('visible')).not.toHaveProperty('pendingFirstVerification');
    expect(await listActiveResources()).toEqual([expect.objectContaining({ id: 'visible' })]);
    mark('visible', { hidden: true });
    expect(await getPublicResource('visible')).toEqual({ ok: true, resource: null });
  });

  // 台帳を継承した hidden は本物のモデレーション状態。probe が判定不能でも印を付けず、従来どおりの hidden
  // (ID の照会も 404) にする。印を付けると ID の照会で返り、削除 → 再登録で台帳を立てずに洗い流せてしまう。
  it.each([true, false])('台帳がある URL の登録は印なしの hidden (pending 指定=%s)', async (pending) => {
    holder.store!.strings.set(hiddenUrlLedgerKey(TARGET), '1');
    const created = await createResource(input(TARGET), 'inherited', 1, { pendingFirstVerification: pending });
    expect(created).toMatchObject({ ok: true, resource: { hidden: true } });
    expect(created.ok && created.resource).not.toHaveProperty('pendingFirstVerification');
    expect(stored('inherited').hidden).toBe(true);
    expect(stored('inherited')).not.toHaveProperty('pendingFirstVerification');
    expect(await getPublicResource('inherited')).toEqual({ ok: true, resource: null });
    expect(await listActiveResources()).toEqual([]);
    // 再検証の一時障害・違反では解けない。継いだ掲載は確かめ済みでないので、再検証でも削除でも台帳を立て直さない。
    expect(await applyExternalReverify('inherited', TARGET, 'transient', 't1', 'r1')).toMatchObject({ hiddenAfter: true });
    expect(await applyExternalReverify('inherited', TARGET, 'violation_gone', 't2', 'r2')).toMatchObject({ hiddenAfter: true });
    holder.store!.strings.delete(hiddenUrlLedgerKey(TARGET));
    expect(await applyExternalReverify('inherited', TARGET, 'violation_gone', 't3', 'r3')).toMatchObject({ hiddenAfter: true });
    expect(await deactivateResource('inherited', OWNER)).toEqual({ ok: true });
    expect(holder.store!.strings.has(hiddenUrlLedgerKey(TARGET))).toBe(false);
  });

  it('台帳済 URL への PATCH は印を外し、従来どおりの hidden にする', async () => {
    await createResource(input(DUMMY), 'pending', 1, { pendingFirstVerification: true });
    holder.store!.strings.set(hiddenUrlLedgerKey(TARGET), '1');
    expect(await updateResource('pending', OWNER, input(TARGET), 2))
      .toMatchObject({ ok: true, resource: { url: TARGET, hidden: true } });
    expect(stored('pending')).not.toHaveProperty('pendingFirstVerification');
    expect(await getPublicResource('pending')).toEqual({ ok: true, resource: null });
  });

  it.each(['visible', 'confirmed later'] as const)(
    'モデレーションで隠れた %s の掲載を削除 → 再登録 (probe 判定不能) しても印なしの hidden のまま',
    async (start) => {
      await createResource(input(TARGET), 'old', 1, { pendingFirstVerification: start !== 'visible' });
      if (start !== 'visible') await applyExternalReverify('old', TARGET, 'ok_402_openpay', 't0', 'r0');
      for (let run = 1; run <= 3; run += 1) {
        await applyExternalReverify('old', TARGET, 'violation_gone', `t${run}`, `r${run}`);
      }
      expect(stored('old')).toMatchObject({ hidden: true });
      expect(stored('old')).not.toHaveProperty('pendingFirstVerification');
      expect(await deactivateResource('old', OWNER)).toEqual({ ok: true });

      const again = await createResource(input(TARGET), 'again', 2, { pendingFirstVerification: true });
      expect(again).toMatchObject({ ok: true, resource: { hidden: true } });
      expect(stored('again')).not.toHaveProperty('pendingFirstVerification');
      expect(await getPublicResource('again')).toEqual({ ok: true, resource: null });
      expect(await listActiveResources()).toEqual([]);
    },
  );

  it('削除しても URL 台帳を立てない (一度も公開されていない)・印のない hidden の削除は従来どおり立てる', async () => {
    await createResource(input(TARGET), 'pending', 1, { pendingFirstVerification: true });
    expect(await deactivateResource('pending', OWNER)).toEqual({ ok: true });
    expect(stored('pending').active).toBe(false);
    expect(ledgerKeys()).toEqual([]);

    await createResource(input(DUMMY), 'hidden', 2);
    mark('hidden', { hidden: true });
    expect(await deactivateResource('hidden', OWNER)).toEqual({ ok: true });
    expect(ledgerKeys()).toEqual([hiddenUrlLedgerKey(DUMMY)]);
  });

  it('URL を変える編集でも印と hidden は残る (公開は再検証の ok だけ)', async () => {
    await createResource(input(TARGET), 'pending', 1, { pendingFirstVerification: true });
    expect(await updateResource('pending', OWNER, input(DUMMY), 2))
      .toMatchObject({ ok: true, resource: { url: DUMMY, hidden: true, pendingFirstVerification: true } });
    expect(await listActiveResources()).toEqual([]);
  });
});

// 第 10 回レビュー B3-3: URL を替える編集で、替えた先の OpenPay の 402 を確かめていない (updateResource の
// pendingIfUrlChanged = CAS_UPDATE の ARGV[15]) とき、公開中の掲載を新規登録の判定不能と同じ hidden + 印にする。
// route からの通し (probe・照合・再検証) は tests/app/api/facilitator-resource-url-change-lua.test.ts。
describe('URL change that the caller could not confirm (real Lua)', () => {
  const PENDING = { pendingIfUrlChanged: true };
  const ledgerKeys = () => holder.store!.keys().filter((key) => key.startsWith('x402:hidden-url:'));

  it('公開中の掲載は hidden + 印になり、確認のカウンタを外し、一覧から消え、ID の照会と owner の一覧には出る', async () => {
    await createResource(input(DUMMY), 'live', 1);
    mark('live', { verification });
    expect(await updateResource('live', OWNER, input(TARGET), 2, PENDING))
      .toMatchObject({ ok: true, resource: { url: TARGET, hidden: true, pendingFirstVerification: true } });
    expect(stored('live')).toMatchObject({ url: TARGET, hidden: true, pendingFirstVerification: true });
    expect(stored('live')).not.toHaveProperty('verification');
    expect(holder.store!.strings.get(resourceUrlClaimKey(TARGET))).toBe('live');
    expect(holder.store!.strings.has(resourceUrlClaimKey(DUMMY))).toBe(false);
    expect(await listActiveResources()).toEqual([]);
    expect(await getPublicResource('live'))
      .toEqual({ ok: true, resource: expect.objectContaining({ id: 'live', pendingFirstVerification: true }) });
    expect(await listResourcesForMerchant(OWNER))
      .toEqual([expect.objectContaining({ id: 'live', hidden: true, pendingFirstVerification: true })]);
  });

  it('URL が変わらない編集 (説明・価格・payTo) は、指定があっても公開のまま・確認のカウンタも残す', async () => {
    await createResource(input(DUMMY), 'live', 1);
    mark('live', { verification });
    const edited = { ...input(DUMMY), description: 'updated', priceJpyc: '9', payTo: '0x2222222222222222222222222222222222222222' };
    expect(await updateResource('live', OWNER, edited, 2, PENDING))
      .toMatchObject({ ok: true, resource: { description: 'updated', priceJpyc: '9', payTo: edited.payTo, verification } });
    expect(stored('live')).not.toHaveProperty('hidden');
    expect(stored('live')).not.toHaveProperty('pendingFirstVerification');
    expect(await listActiveResources()).toEqual([expect.objectContaining({ id: 'live' })]);
  });

  it.each([undefined, {}, { pendingIfUrlChanged: false }])(
    '指定が無い (%o) URL 変更は従来どおり公開のまま (確認のカウンタだけ外す)',
    async (opts) => {
      await createResource(input(DUMMY), 'live', 1);
      mark('live', { verification });
      expect(await updateResource('live', OWNER, input(TARGET), 2, opts)).toMatchObject({ ok: true, resource: { url: TARGET } });
      expect(stored('live')).not.toHaveProperty('hidden');
      expect(stored('live')).not.toHaveProperty('pendingFirstVerification');
      expect(stored('live')).not.toHaveProperty('verification');
      expect(await listActiveResources()).toEqual([expect.objectContaining({ id: 'live' })]);
    },
  );

  // 印を付けると、隠された掲載が URL を替えるだけで ID の照会に返り、再検証でも違反に数えられなくなる。
  it('モデレーションで隠された掲載 (印なしの hidden) には印を付けない: ID の照会は 404 のまま・替えた先の台帳は立てない', async () => {
    await createResource(input(DUMMY), 'moderated', 1);
    mark('moderated', { hidden: true, verification: { ...verification, failures: 3 } });
    expect(await updateResource('moderated', OWNER, input(TARGET), 2, PENDING))
      .toMatchObject({ ok: true, resource: { url: TARGET, hidden: true } });
    expect(stored('moderated')).not.toHaveProperty('pendingFirstVerification');
    expect(await getPublicResource('moderated')).toEqual({ ok: true, resource: null });
    expect(await applyExternalReverify('moderated', TARGET, 'violation_gone', 't1', 'r1')).toMatchObject({ hiddenAfter: true });
    expect(await deactivateResource('moderated', OWNER)).toEqual({ ok: true });
    expect(ledgerKeys()).toEqual([]);
  });

  it('モデレーションで隠された掲載は、確かめていない URL との往復でも hidden を解除できず、印も得ない', async () => {
    await createResource(input(DUMMY), 'moderated', 1);
    mark('moderated', { hidden: true });
    await updateResource('moderated', OWNER, input(TARGET), 2, PENDING);
    await updateResource('moderated', OWNER, input(DUMMY), 3, PENDING);
    expect(stored('moderated')).toMatchObject({ url: DUMMY, hidden: true });
    expect(stored('moderated')).not.toHaveProperty('pendingFirstVerification');
    expect(await listActiveResources()).toEqual([]);
    expect(await getPublicResource('moderated')).toEqual({ ok: true, resource: null });
  });

  it('台帳済 URL への変更は台帳が勝つ (印なしの hidden・ID の照会も 404)', async () => {
    await createResource(input(DUMMY), 'live', 1);
    holder.store!.strings.set(hiddenUrlLedgerKey(TARGET), '1');
    expect(await updateResource('live', OWNER, input(TARGET), 2, PENDING))
      .toMatchObject({ ok: true, resource: { url: TARGET, hidden: true } });
    expect(stored('live')).not.toHaveProperty('pendingFirstVerification');
    expect(await getPublicResource('live')).toEqual({ ok: true, resource: null });
  });

  it('すでに公開待ちの掲載は、指定の有無によらず印と hidden のまま (編集では公開に戻らない)', async () => {
    await createResource(input(DUMMY), 'live', 1);
    await updateResource('live', OWNER, input(TARGET), 2, PENDING);
    // 元の URL に戻す編集 (呼び元が照合つきの 402 を確かめた = 指定なし) でも、公開に戻すのは再検証の ok だけ。
    expect(await updateResource('live', OWNER, input(DUMMY), 3))
      .toMatchObject({ ok: true, resource: { url: DUMMY, hidden: true, pendingFirstVerification: true } });
    expect(await updateResource('live', OWNER, input(TARGET + '?v=2'), 4, PENDING))
      .toMatchObject({ ok: true, resource: { hidden: true, pendingFirstVerification: true } });
    expect(await listActiveResources()).toEqual([]);
  });

  it('編集で公開待ちになった掲載は、再検証の ok で公開に戻り印が消える・違反の閾値では印のない hidden に移る', async () => {
    await createResource(input(DUMMY), 'live', 1);
    await updateResource('live', OWNER, input(TARGET), 2, PENDING);
    expect(await applyExternalReverify('live', TARGET, 'transient', 't0', 'r0'))
      .toMatchObject({ applied: true, hiddenBefore: true, hiddenAfter: true });
    expect(stored('live')).toMatchObject({ hidden: true, pendingFirstVerification: true });
    expect(ledgerKeys()).toEqual([]);
    expect(await applyExternalReverify('live', TARGET, 'ok_402_openpay', 't1', 'r1', 'clear', OWNER))
      .toMatchObject({ applied: true, hiddenBefore: true, hiddenAfter: false });
    expect(stored('live').hidden).toBe(false);
    expect(stored('live')).not.toHaveProperty('pendingFirstVerification');
    expect(await listActiveResources()).toEqual([expect.objectContaining({ id: 'live', url: TARGET })]);

    await createResource(input(DUMMY), 'gone', 5);
    await updateResource('gone', OWNER, input(DUMMY + '/moved'), 6, PENDING);
    for (let run = 1; run <= 3; run += 1) {
      await applyExternalReverify('gone', DUMMY + '/moved', 'violation_gone', `g${run}`, `gr${run}`);
    }
    expect(stored('gone')).toMatchObject({ hidden: true });
    expect(stored('gone')).not.toHaveProperty('pendingFirstVerification');
    expect(await getPublicResource('gone')).toEqual({ ok: true, resource: null });
  });

  it('編集で公開待ちになった掲載を削除しても URL 台帳を立てない (新規登録の公開待ちと同じ)', async () => {
    await createResource(input(DUMMY), 'live', 1);
    await updateResource('live', OWNER, input(TARGET), 2, PENDING);
    expect(await deactivateResource('live', OWNER)).toEqual({ ok: true });
    expect(ledgerKeys()).toEqual([]);
  });
});

// 台帳を書く・延ばすのは、今の URL が確かめ済み (confirmedUrl が url と同じ) の掲載だけ。
describe('confirmed URL and the hidden URL ledger (real Lua)', () => {
  const VARIANT = TARGET + '?v=2';
  const ledger = () => holder.store!.keys().filter((key) => key.startsWith('x402:hidden-url:'));
  let run = 0;
  const reverify = (id: string, url: string, verdict: Parameters<typeof applyExternalReverify>[2]) => {
    run += 1;
    return applyExternalReverify(id, url, verdict, `t${run}`, `run${run}`);
  };
  const violate = async (id: string, url: string) => { for (let i = 0; i < 3; i += 1) await reverify(id, url, 'violation_gone'); };

  it('公開待ちのまま違反が続いた掲載は台帳を立てず、同じ path の別の登録は公開待ちから公開まで進める', async () => {
    await createResource(input(VARIANT), 'first', 1, { pendingFirstVerification: true });
    await violate('first', VARIANT);
    expect(stored('first')).toMatchObject({ hidden: true });
    expect(stored('first')).not.toHaveProperty('confirmedUrl');
    expect(ledger()).toEqual([]);

    await createResource(input(TARGET), 'second', 2, { pendingFirstVerification: true });
    expect(await getPublicResource('second')).toEqual({ ok: true, resource: expect.objectContaining({ id: 'second' }) });
    await reverify('first', VARIANT, 'violation_gone');
    expect(await deactivateResource('first', OWNER)).toEqual({ ok: true });
    expect(ledger()).toEqual([]);
    expect(await reverify('second', TARGET, 'ok_402_openpay')).toMatchObject({ hiddenAfter: false });
    expect(stored('second').confirmedUrl).toBe(TARGET);
    expect((await listActiveResources())!.map((r) => r.id)).toEqual(['second']);
  });

  it('公開された掲載の違反は台帳を立て、削除 → 再登録 → 再検証でも hidden のまま。継いだ掲載は期限を延ばさない', async () => {
    await createResource(input(TARGET), 'old', 1);
    expect(stored('old').confirmedUrl).toBe(TARGET);
    await violate('old', TARGET);
    expect(ledger()).toEqual([hiddenUrlLedgerKey(TARGET)]);
    expect(await deactivateResource('old', OWNER)).toEqual({ ok: true });
    expect(holder.store!.getTtl(hiddenUrlLedgerKey(TARGET))).toBe(HIDDEN_URL_LEDGER_TTL_SEC);

    await createResource(input(TARGET), 'again', 2);
    expect(stored('again')).toMatchObject({ hidden: true });
    expect(stored('again')).not.toHaveProperty('confirmedUrl');
    // 残っている台帳の期限も延ばさない (再検証・削除・再 DELETE)。
    const remaining = 1000;
    holder.store!.setTtl(hiddenUrlLedgerKey(TARGET), remaining);
    await violate('again', TARGET);
    expect(holder.store!.getTtl(hiddenUrlLedgerKey(TARGET))).toBe(remaining);
    // 削除済みの元の掲載 (確かめ済み) への再 DELETE でも延びない。
    await deactivateResource('old', OWNER);
    expect(holder.store!.getTtl(hiddenUrlLedgerKey(TARGET))).toBe(remaining);
    await createResource(input(VARIANT), 'third', 3);
    expect(stored('third').hidden).toBe(true);
    expect(await deactivateResource('third', OWNER)).toEqual({ ok: true });
    expect(holder.store!.getTtl(hiddenUrlLedgerKey(TARGET))).toBe(remaining);
    holder.store!.strings.delete(hiddenUrlLedgerKey(TARGET)); // 期限切れ
    await violate('again', TARGET);
    expect(await deactivateResource('again', OWNER)).toEqual({ ok: true });
    expect(ledger()).toEqual([]);
  });

  it('URL を替えて公開のままなら替えた先が確かめ済み・確かめられず公開待ちになれば確かめ済みでない', async () => {
    await createResource(input(DUMMY), 'live', 1);
    await updateResource('live', OWNER, input(TARGET), 2);
    expect(stored('live').confirmedUrl).toBe(TARGET);
    await updateResource('live', OWNER, input(VARIANT), 3, { pendingIfUrlChanged: true });
    expect(stored('live')).toMatchObject({ hidden: true, confirmedUrl: TARGET });
    await violate('live', VARIANT);
    expect(ledger()).toEqual([]);
    // 確かめ済みの URL へ戻れば、その URL の台帳は書ける。
    await updateResource('live', OWNER, input(TARGET), 4);
    await reverify('live', TARGET, 'violation_gone');
    expect(ledger()).toEqual([hiddenUrlLedgerKey(TARGET)]);
  });

  it('ok を見たのに claim の競合で公開を保留した掲載は確かめ済み', async () => {
    await createResource(input(TARGET), 'held', 1, { pendingFirstVerification: true });
    await createResource(input(DUMMY), 'other', 1);
    mark('other', { url: TARGET });
    holder.store!.strings.set(resourceUrlClaimKey(TARGET), 'other');
    expect(await reverify('held', TARGET, 'ok_402_openpay')).toMatchObject({ hiddenAfter: true });
    expect(stored('held').confirmedUrl).toBe(TARGET);
    expect(ledger()).toEqual([]); // 公開待ちの印が残る間は書かない
    await violate('held', TARGET);
    expect(ledger()).toEqual([hiddenUrlLedgerKey(TARGET)]);
  });

  // 印の無い既存の record と、古い版が URL を替えて印が前の URL のまま残った record。
  it.each([
    ['公開中', { hidden: false }, true],
    ['hidden・この URL の ok がある', { hidden: true, verification: { ...verification, probedUrl: TARGET } }, true],
    ['hidden・ほかの URL の ok だけ', { hidden: true, verification }, false],
    ['hidden・ok の記録なし', { hidden: true }, false],
  ] as const)('confirmedUrl の無い record: %s', async (_label, state, confirmed) => {
    for (const stale of [undefined, DUMMY]) {
      holder.store = createFakeRedisStore();
      await createResource(input(TARGET), 'legacy', 1);
      mark('legacy', { ...state, confirmedUrl: stale } as Partial<X402Resource>);
      await violate('legacy', TARGET);
      expect(stored('legacy').hidden).toBe(true);
      expect(stored('legacy').confirmedUrl).toBe(confirmed ? TARGET : stale);
      expect(ledger()).toEqual(confirmed ? [hiddenUrlLedgerKey(TARGET)] : []);
    }
  });
});
