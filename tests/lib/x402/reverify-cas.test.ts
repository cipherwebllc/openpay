// @vitest-environment node
// このファイルは **本物の Lua を実行する**。vi.mock('@/lib/kv') の kvEval は
// tests/_helpers/redisLua.ts (wasmoon = C Lua 5.4) に script 文字列をそのまま渡すので、
// CAS_EXTERNAL_REVERIFY / CAS_FIRST_PARTY_REVERIFY の構文誤り・KEYS/ARGV のズレ・
// redis.call の綴り間違いはここで落ちる (以前は Lua を TypeScript で再実装していたため
// 実 Redis に当てるまで出なかった)。
// ⚠️ エミュレータであって Upstash 実機ではない。既知の差異は redisLua.ts の
// KNOWN DIVERGENCES を参照 — money-path の CAS は実機 smoke (掟 15) を省略しない。
// ⚠️ node 環境が必須 (wasmoon の WASM 初期化が jsdom では失敗する)。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeRedisLuaEngine,
  createFakeRedisStore,
  runRedisLua,
  type FakeRedisStore,
} from '../../_helpers/redisLua';

// vi.mock の factory は import より前に巻き上がるので、store の実体は holder 越しに渡す
// (factory 本体が走るのは '@/lib/kv' が最初に import された時点 = 下の代入より後)。
const holder = vi.hoisted(() => ({
  store: null as FakeRedisStore | null,
  // kvEval の応答の差し替え (kvEval の契約は Redis の値の形まで・script ごとの意味は呼出側が確かめる)。
  // run() を呼べば本物の Lua を実行した結果、呼ばなければ Lua を走らせずに返した値がそのまま ok:true で届く。
  reply: null as ((script: string, run: () => Promise<unknown>) => Promise<unknown>) | null,
}));

vi.mock('@/lib/kv', () => ({
  kvGet: async (key: string) => ({
    ok: true as const,
    value: holder.store!.strings.get(key) ?? null,
  }),
  kvLrange: async () => ({ ok: true as const, value: [] }),
  kvSet: async (key: string, value: string) => {
    holder.store!.strings.set(key, value);
    return { ok: true as const, value: 'OK' as const };
  },
  kvLpush: vi.fn(),
  // ここが本題: 受け取った script 文字列を **そのまま** Lua VM で実行する。
  kvEval: async (script: string, keys: string[], args: string[]) => {
    const run = () => runRedisLua(script, keys, args, holder.store!);
    return { ok: true as const, value: holder.reply ? await holder.reply(script, run) : await run() };
  },
}));

import {
  applyExternalReverify,
  applyFirstPartyReverify,
  firstPartyVerificationKey,
  readExternalReverifyTarget,
  CAS_EXTERNAL_REVERIFY,
  CAS_FIRST_PARTY_REVERIFY,
  REVERIFY_COUNTER_TRANSITION,
  REVERIFY_HIDDEN_URL_LEDGER,
  REVERIFY_LIST_MOVE,
  REVERIFY_LIST_STATE,
  REVERIFY_MARK_EVER_PUBLIC,
  REVERIFY_PENDING_FIRST_VERIFICATION,
} from '@/lib/x402/reverify';
import { resourceKey } from '@/lib/x402/registry';
import { hiddenUrlLedgerKey } from '@/lib/x402/hiddenUrlLedger';
import { resourceUrlClaimKey } from '@/lib/x402/resourceUrlClaim.mjs';

const URL = 'https://api.example.jp/paid';

let store: FakeRedisStore;

function seed(overrides: Record<string, unknown> = {}) {
  store.strings.set(
    resourceKey('r1'),
    JSON.stringify({
      id: 'r1',
      merchant: '0x1111111111111111111111111111111111111111',
      url: URL,
      description: 'paid API',
      priceJpyc: '1',
      category: 'api',
      payTo: '0x1111111111111111111111111111111111111111',
      network: 'eip155:80002',
      active: true,
      createdAt: 1,
      ...overrides,
    }),
  );
}

beforeEach(() => {
  store = createFakeRedisStore(1_700_000_000_000);
  holder.store = store;
  holder.reply = null;
});

afterAll(async () => {
  await closeRedisLuaEngine();
});

describe('CAS script の合成', () => {
  it('external / first-party とも共通のカウンタ遷移断片を含む', () => {
    expect(CAS_EXTERNAL_REVERIFY).toContain(REVERIFY_COUNTER_TRANSITION);
    expect(CAS_FIRST_PARTY_REVERIFY).toContain(REVERIFY_COUNTER_TRANSITION);
    // N-5 の URL 台帳は external 側にだけ足す。
    expect(CAS_EXTERNAL_REVERIFY).toContain(REVERIFY_HIDDEN_URL_LEDGER);
    expect(CAS_FIRST_PARTY_REVERIFY).not.toContain(REVERIFY_HIDDEN_URL_LEDGER);
  });

  // 監査 R2-H-01 の b: LIST の行き先の 3 つの断片は external にだけ 1 回ずつ、決まった順で入る (順を崩すと、印を外した後の
  // 状態で初めての公開を決める・保留した公開待ちに everPublic を付ける・保存の前に LIST を動かす)。
  it('external は LIST の行き先の断片を 1 回ずつ、決まった順で含み、first-party は含まない', () => {
    const at = (fragment: string) => {
      expect(CAS_EXTERNAL_REVERIFY.split(fragment), fragment).toHaveLength(2);
      return CAS_EXTERNAL_REVERIFY.indexOf(fragment);
    };
    for (const fragment of [REVERIFY_LIST_STATE, REVERIFY_MARK_EVER_PUBLIC, REVERIFY_LIST_MOVE]) {
      expect(CAS_FIRST_PARTY_REVERIFY).not.toContain(fragment);
    }
    const order = [
      "o.verification.lastRunId==ARGV[3] then return -4 end; ",
      REVERIFY_LIST_STATE,
      REVERIFY_COUNTER_TRANSITION,
      "restoreBlocked='url_taken' end; end; end; ",
      REVERIFY_PENDING_FIRST_VERIFICATION,
      REVERIFY_MARK_EVER_PUBLIC,
      "redis.call('SET',KEYS[1],cjson.encode(o)); ",
      "if before and not hidden then redis.call('SET',KEYS[3],ARGV[8]) end; ",
      // 台帳は LIST を動かす前 (LIST の型が壊れて止まっても、閾値で隠れた URL の台帳は立つ)。
      REVERIFY_HIDDEN_URL_LEDGER,
      REVERIFY_LIST_MOVE,
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // route が選んだ LIST (ARGV[10]) を読むのは移動の断片だけ。
    expect(CAS_EXTERNAL_REVERIFY.split('ARGV[10]')).toHaveLength(3);
    expect(REVERIFY_LIST_MOVE.split('ARGV[10]')).toHaveLength(3);
  });

  // 2026-09-03〜06 実害: Next.js の minifier が `+` 連結中のテンプレートリテラルの `${}` 以降と後続の
  // 文字列片を落とし、本番バンドルだけ Lua が壊れて EVAL が構文エラー (400) になった (3 日間 503)。
  // 実行テストはソースの文字列を使うので検出できない — **ソースにテンプレートリテラルが無い**ことを
  // フェンスする (ビルド成果物は scripts/check-lua-bundle.mjs が検査)。
  it('Lua 定数の定義にテンプレートリテラルを使わない (minifier が連結を壊す)', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'lib/x402/reverify.ts'),
      'utf8',
    );
    const start = src.indexOf('export const REVERIFY_COUNTER_TRANSITION');
    const end = src.indexOf('function verdictClass(');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    // コメント行 (説明にバッククォートを含む) は除いて、コードだけを見る。
    const luaDefinitions = src
      .slice(start, end)
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    expect(luaDefinitions).not.toContain('`');
    // 期待する完成形 (閾値込み) がソース上でも連続していること。
    expect(REVERIFY_COUNTER_TRANSITION).toContain(
      "and failures>=3 then hidden=true end; if ARGV[5]=='clear' then authFailures=0; " +
        "elseif ARGV[5]=='block' then authFailures=authFailures+1; end; " +
        "if ARGV[5]=='block' and authFailures>=6 then hidden=true end; ",
    );
  });

  it('CAS_FIRST_PARTY_REVERIFY を直接実行しても state を作る', async () => {
    const key = firstPartyVerificationKey('/api/paid/demo');
    const result = await runRedisLua(
      CAS_FIRST_PARTY_REVERIFY,
      [key],
      ['https://open-pay.jp/api/paid/demo', '2026-07-14T00:00:00.000Z', 'run1', 'violation', 'neutral'],
      store,
    );
    expect(JSON.parse(result as string)).toMatchObject({ failures: 1, after: false });
    expect(JSON.parse(store.strings.get(key)!)).toMatchObject({
      hidden: false,
      verification: { failures: 1, lastRunId: 'run1' },
    });
  });
});

describe('external reverify CAS', () => {
  it('probe 後に DELETE された record へは書かない', async () => {
    seed();
    const target = await readExternalReverifyTarget('r1');
    expect(target.ok && target.resource?.url).toBe(URL);
    seed({ active: false });

    const result = await applyExternalReverify(
      'r1',
      URL,
      'violation_gone',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
    );
    expect(result).toEqual({ applied: false, reason: 'inactive' });
    expect(JSON.parse(store.strings.get(resourceKey('r1'))!)).not.toHaveProperty(
      'verification',
    );
  });

  it('未存在 record は not_found・壊れた JSON は malformed', async () => {
    expect(
      await applyExternalReverify('missing', URL, 'violation_gone', 'now', 'run1'),
    ).toEqual({ applied: false, reason: 'not_found' });

    store.strings.set(resourceKey('r1'), '{broken');
    expect(await applyExternalReverify('r1', URL, 'violation_gone', 'now', 'run1')).toEqual({
      applied: false,
      reason: 'malformed',
    });
  });

  // N-5: hidden にした瞬間に URL 台帳を立てる (delete → 同一 URL 再登録で洗い流させない)。
  // first-party (path) 側は再登録できないので台帳を書かない。
  it('hidden にした URL は台帳に載り、hidden でない間は載らない', async () => {
    seed({
      verification: {
        failures: 2,
        lastCheckedAt: 'old',
        lastRunId: '2026071323',
        probedUrl: URL,
      },
    });
    const ledgerKey = hiddenUrlLedgerKey(URL);

    await applyExternalReverify(
      'r1',
      URL,
      'transient',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
    );
    expect(store.strings.get(ledgerKey)).toBeUndefined();

    await applyExternalReverify(
      'r1',
      URL,
      'violation_gone',
      '2026-07-14T01:00:00.000Z',
      '2026071401',
    );
    expect(store.strings.get(ledgerKey)).toBe('1');
    // 台帳は TTL つき (30 日) — Lua の SET ... 'EX' が効いていることを実測する。
    expect(store.getTtl(ledgerKey)).toBe(30 * 24 * 60 * 60);
  });

  it('first-party の hidden は URL 台帳を書かない', async () => {
    await applyFirstPartyReverify(
      '/api/paid/demo',
      'https://open-pay.jp/api/paid/demo',
      'violation_gone',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
    );
    expect(
      store.keys().filter((key) => key.startsWith('x402:hidden-url:')),
    ).toEqual([]);
  });

  it('probe 後に URL が変わった record へは旧 URL の結果を書かない', async () => {
    seed({ url: 'https://new.example.jp/paid' });
    const result = await applyExternalReverify(
      'r1',
      URL,
      'violation_gone',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
    );
    expect(result).toEqual({ applied: false, reason: 'url_changed' });
    expect(JSON.parse(store.strings.get(resourceKey('r1'))!)).not.toHaveProperty(
      'verification',
    );
  });

  it('同じ lastRunId は冪等、別 run の3回目違反で hidden、成功で復帰', async () => {
    seed({
      verification: {
        failures: 2,
        lastCheckedAt: 'old',
        lastRunId: '2026071323',
        probedUrl: URL,
      },
      hidden: false,
    });
    const hidden = await applyExternalReverify(
      'r1',
      URL,
      'violation_foreign_402',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
    );
    expect(hidden).toEqual({
      applied: true,
      failures: 3,
      authFailures: 0,
      hiddenBefore: false,
      hiddenAfter: true,
    });

    const duplicate = await applyExternalReverify(
      'r1',
      URL,
      'violation_gone',
      '2026-07-14T00:30:00.000Z',
      '2026071400',
    );
    expect(duplicate).toEqual({ applied: false, reason: 'duplicate' });
    expect(
      (JSON.parse(store.strings.get(resourceKey('r1'))!) as { verification: { failures: number } })
        .verification.failures,
    ).toBe(3);

    const restored = await applyExternalReverify(
      'r1',
      URL,
      'ok_402_openpay',
      '2026-07-14T01:00:00.000Z',
      '2026071401',
    );
    expect(restored).toMatchObject({
      applied: true,
      failures: 0,
      hiddenBefore: true,
      hiddenAfter: false,
    });
  });

  // B6: owner が URL を変えると verification (カウンタ) は消えるが hidden は残る。CAS は残った
  // hidden を出発点にし、transient/violation では解除しない — 復帰は ok の 1 経路のみ。
  it('URL 変更で verification が消えても hidden を引き継ぎ、成功だけが解除する', async () => {
    seed({ hidden: true }); // updateResource が verification を消し hidden を残した後の形

    const stillHidden = await applyExternalReverify(
      'r1',
      URL,
      'transient',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
    );
    expect(stillHidden).toMatchObject({
      applied: true,
      failures: 0,
      hiddenBefore: true,
      hiddenAfter: true,
    });

    const restored = await applyExternalReverify(
      'r1',
      URL,
      'ok_402_openpay',
      '2026-07-14T01:00:00.000Z',
      '2026071401',
    );
    expect(restored).toMatchObject({ hiddenBefore: true, hiddenAfter: false });
  });

  // B8: 403 を返し続ける cloaking 出品は verdict が常に transient なので failures では捕まらない。
  // authFailures が 6 連続で hidden になり、素の 402 が 1 回入れば 0 に戻る。
  it('auth block 6 連続で hidden、素の 402 で counter がリセットされる', async () => {
    seed();
    for (let run = 1; run <= 5; run += 1) {
      const result = await applyExternalReverify(
        'r1',
        URL,
        'transient',
        `2026-07-14T0${run}:00:00.000Z`,
        `202607140${run}`,
        'block',
      );
      expect(result).toMatchObject({
        applied: true,
        failures: 0,
        authFailures: run,
        hiddenAfter: false,
      });
    }

    const cleared = await applyExternalReverify(
      'r1',
      URL,
      'ok_402_openpay',
      '2026-07-14T06:00:00.000Z',
      '2026071406',
      'clear',
    );
    expect(cleared).toMatchObject({ authFailures: 0, hiddenAfter: false });
    // 0 のときは書かない = 既存レコードと同じ JSON 形 (後方互換)。
    expect(
      (JSON.parse(store.strings.get(resourceKey('r1'))!) as {
        verification: { authFailures?: number };
      }).verification.authFailures,
    ).toBeUndefined();

    for (let run = 1; run <= 5; run += 1) {
      await applyExternalReverify(
        'r1',
        URL,
        'transient',
        `2026-07-15T0${run}:00:00.000Z`,
        `202607150${run}`,
        'block',
      );
    }
    const hiddenByAuth = await applyExternalReverify(
      'r1',
      URL,
      'transient',
      '2026-07-15T06:00:00.000Z',
      '2026071506',
      'block',
    );
    expect(hiddenByAuth).toMatchObject({
      applied: true,
      failures: 0, // 契約違反は 1 度も観測していない
      authFailures: 6,
      hiddenBefore: false,
      hiddenAfter: true,
    });
  });

  // Lua は `tonumber(o.verification.failures) or 0` でカウンタを読む。旧 JS 模倣は
  // `verification.failures ?? 0` のまま加算していたので、値が文字列で保存されていた場合に
  // '2'+1='21' の文字列連結になり、本物の Lua (=3) と食い違っていた。
  it('failures が文字列で保存されていても tonumber で数値として加算する', async () => {
    seed({
      verification: {
        failures: '2',
        lastCheckedAt: 'old',
        lastRunId: '2026071323',
        probedUrl: URL,
      },
    });
    const result = await applyExternalReverify(
      'r1',
      URL,
      'violation_gone',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
    );
    expect(result).toMatchObject({ applied: true, failures: 3, hiddenAfter: true });
  });

  // 壊れたカウンタ (数値化できない値) は 0 起点に倒れる (`or 0`)。
  it('failures が数値化できない値なら 0 起点で数え直す', async () => {
    seed({
      verification: {
        failures: 'oops',
        lastCheckedAt: 'old',
        lastRunId: '2026071323',
        probedUrl: URL,
      },
    });
    const result = await applyExternalReverify(
      'r1',
      URL,
      'violation_gone',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
    );
    expect(result).toMatchObject({ applied: true, failures: 1, hiddenAfter: false });
  });

  // 5xx (neutral) は authFailures を動かさない = 一時障害で cloaking 扱いしない。
  it('5xx は authFailures を加算しない', async () => {
    seed();
    await applyExternalReverify(
      'r1',
      URL,
      'transient',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
      'block',
    );
    const neutral = await applyExternalReverify(
      'r1',
      URL,
      'transient',
      '2026-07-14T01:00:00.000Z',
      '2026071401',
      'neutral',
    );
    expect(neutral).toMatchObject({ authFailures: 1, hiddenAfter: false });
  });
});

// PR-09b: 登録の probe が判定不能だった新規掲載 (hidden + pendingFirstVerification)。既存の hidden の遷移に乗り、
// 最初の ok で hidden と一緒に印が消える。一度も公開されていないので URL 台帳は立てない。
describe('external reverify CAS: first verification pending', () => {
  const ledgerKeys = () => store.keys().filter((key) => key.startsWith('x402:hidden-url:'));
  const record = () => JSON.parse(store.strings.get(resourceKey('r1'))!) as Record<string, unknown>;
  function seedPending() {
    seed({ hidden: true, pendingFirstVerification: true });
    store.strings.set(resourceUrlClaimKey(URL), 'r1');
  }

  it('transient と閾値前の確定違反では hidden と印のまま・URL 台帳を立てない', async () => {
    seedPending();
    expect(await applyExternalReverify('r1', URL, 'transient', 't0', '2026103000'))
      .toMatchObject({ applied: true, hiddenBefore: true, hiddenAfter: true });
    for (let run = 1; run <= 2; run += 1) {
      expect(await applyExternalReverify('r1', URL, 'violation_gone', `t${run}`, `202610300${run}`))
        .toMatchObject({ applied: true, failures: run, hiddenBefore: true, hiddenAfter: true });
    }
    expect(record()).toMatchObject({ hidden: true, pendingFirstVerification: true });
    expect(ledgerKeys()).toEqual([]);
  });

  // 公開中の掲載なら hidden になる閾値に達したら、通常のモデレーションの hidden に移す (印を外し台帳を立てる)。
  // 以後は ID の照会も 404 (印の例外が外れる)・削除 → 再登録は台帳を継承する。
  it('確定違反が閾値 (3 連続) に達すると印が外れ、URL 台帳が立つ', async () => {
    seedPending();
    for (let run = 1; run <= 3; run += 1) {
      await applyExternalReverify('r1', URL, 'violation_200_ungated', `t${run}`, `202610300${run}`, 'clear');
    }
    expect(record()).toMatchObject({ hidden: true, verification: { failures: 3 } });
    expect(record()).not.toHaveProperty('pendingFirstVerification');
    expect(ledgerKeys()).toEqual([hiddenUrlLedgerKey(URL)]);
  });

  it('締め出しが閾値 (6 連続) に達しても同じく印が外れ、URL 台帳が立つ', async () => {
    seedPending();
    for (let run = 1; run <= 5; run += 1) {
      await applyExternalReverify('r1', URL, 'transient', `t${run}`, `202610300${run}`, 'block');
    }
    expect(record()).toMatchObject({ pendingFirstVerification: true });
    expect(ledgerKeys()).toEqual([]);
    await applyExternalReverify('r1', URL, 'transient', 't6', '2026103006', 'block');
    expect(record()).toMatchObject({ hidden: true, verification: { authFailures: 6 } });
    expect(record()).not.toHaveProperty('pendingFirstVerification');
    expect(ledgerKeys()).toEqual([hiddenUrlLedgerKey(URL)]);
  });

  it('最初の ok で hidden が解け、印が消え、URL claim は自分のまま', async () => {
    seedPending();
    expect(await applyExternalReverify('r1', URL, 'ok_402_openpay', 't1', '2026103001', 'clear'))
      .toEqual({ applied: true, failures: 0, authFailures: 0, hiddenBefore: true, hiddenAfter: false });
    expect(record().hidden).toBe(false);
    expect(record()).not.toHaveProperty('pendingFirstVerification');
    expect(record()).toMatchObject({ verification: { lastOkAt: 't1' } });
    expect(store.strings.get(resourceUrlClaimKey(URL))).toBe('r1');
    expect(ledgerKeys()).toEqual([]);

    // 公開された後の違反は従来どおり (印のない hidden・URL 台帳あり)。
    for (let run = 2; run <= 4; run += 1) {
      await applyExternalReverify('r1', URL, 'violation_gone', `t${run}`, `202610300${run}`);
    }
    expect(record()).toMatchObject({ hidden: true });
    expect(record()).not.toHaveProperty('pendingFirstVerification');
    expect(ledgerKeys()).toEqual([hiddenUrlLedgerKey(URL)]);
  });

  it('ok でも claim の競合で解除が保留された回は印を残す (次の ok で戻れる)', async () => {
    seedPending();
    store.strings.set(resourceUrlClaimKey(URL), 'r2');
    store.strings.set(resourceKey('r2'), JSON.stringify({ id: 'r2', url: URL, active: true }));
    expect(await applyExternalReverify('r1', URL, 'ok_402_openpay', 't1', '2026103001', 'clear'))
      .toMatchObject({ applied: true, hiddenAfter: true, restoreBlocked: 'url_taken' });
    expect(record()).toMatchObject({ hidden: true, pendingFirstVerification: true });
  });
});

describe('first-party reverify CAS', () => {
  it('初回 violation から state を作り、同じ run は冪等、3回で hidden・成功で復帰', async () => {
    const path = '/api/paid/demo';
    const url = 'https://open-pay.jp/api/paid/demo';
    const first = await applyFirstPartyReverify(
      path,
      url,
      'violation_200_ungated',
      '2026-07-14T00:00:00.000Z',
      '2026071400',
    );
    expect(first).toMatchObject({
      applied: true,
      failures: 1,
      hiddenAfter: false,
    });
    expect(
      await applyFirstPartyReverify(
        path,
        url,
        'violation_gone',
        '2026-07-14T00:30:00.000Z',
        '2026071400',
      ),
    ).toEqual({ applied: false, reason: 'duplicate' });
    await applyFirstPartyReverify(
      path,
      url,
      'violation_gone',
      '2026-07-14T01:00:00.000Z',
      '2026071401',
    );
    const hidden = await applyFirstPartyReverify(
      path,
      url,
      'violation_foreign_402',
      '2026-07-14T02:00:00.000Z',
      '2026071402',
    );
    expect(hidden).toMatchObject({ failures: 3, hiddenAfter: true });

    const restored = await applyFirstPartyReverify(
      path,
      url,
      'ok_402_openpay',
      '2026-07-14T03:00:00.000Z',
      '2026071403',
    );
    expect(restored).toMatchObject({
      failures: 0,
      hiddenBefore: true,
      hiddenAfter: false,
    });
    expect(JSON.parse(store.strings.get(firstPartyVerificationKey(path))!)).toMatchObject({
      hidden: false,
      verification: { failures: 0, lastOkAt: '2026-07-14T03:00:00.000Z' },
    });
  });

  it('壊れた JSON は malformed (external と同じ -2)', async () => {
    const path = '/api/paid/demo';
    store.strings.set(firstPartyVerificationKey(path), 'not json');
    expect(
      await applyFirstPartyReverify(
        path,
        'https://open-pay.jp/api/paid/demo',
        'violation_gone',
        'now',
        'run1',
      ),
    ).toEqual({ applied: false, reason: 'malformed' });
  });
});

// kvEval は Redis の値の形 (配列を含む) までしか確かめない。external / first-party 共通のパーサーが、Lua を走らせていない
// (掲載は hidden のまま) のに届いた想定外の応答を、hidden からの復帰 (applied:true・hiddenAfter:false) と読まないことを固定する。
describe('想定外の応答は適用済みにしない', () => {
  const restored = JSON.stringify({ failures: 0, authFailures: 0, before: true, after: false });
  it.each([
    ['[JSON 文字列] の配列', [restored]],
    ['真偽値の欠けた JSON', JSON.stringify({ failures: 0, authFailures: 0 })],
    ['負の件数', JSON.stringify({ failures: -1, authFailures: 0, before: true, after: false })],
  ])('external: %s は storage・掲載は hidden のまま', async (_name, reply) => {
    seed({ hidden: true, verification: { failures: 3, lastCheckedAt: 'old', lastRunId: 'r0', probedUrl: URL } });
    holder.reply = async (script, run) => script === CAS_EXTERNAL_REVERIFY ? reply : run();
    expect(await applyExternalReverify('r1', URL, 'ok_402_openpay', 'now', 'run1'))
      .toMatchObject({ applied: false, reason: 'storage' });
    expect(JSON.parse(store.strings.get(resourceKey('r1'))!)).toMatchObject({ hidden: true });
  });

  it('first-party: [JSON 文字列] の配列は storage', async () => {
    holder.reply = async (script, run) => script === CAS_FIRST_PARTY_REVERIFY ? [restored] : run();
    expect(await applyFirstPartyReverify('/api/paid/demo', 'https://open-pay.jp/api/paid/demo', 'ok_402_openpay', 'now', 'run1'))
      .toMatchObject({ applied: false, reason: 'storage' });
  });
});
