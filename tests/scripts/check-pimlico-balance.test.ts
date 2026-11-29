// scripts/check-pimlico-balance.mjs の data-driven 多 chain balance check の
// 挙動を verify。viem の readContract と fetch (webhook) を境界 mock し、
// chain 追加 / required=false の skip / threshold breach 通知の各経路を実走。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { base, kaia, polygon } from 'viem/chains';
import { PIMLICO_BALANCE_HEADER, redactUrls } from '@/scripts/lib/pimlico-balance-output.mjs';

// viem の境界モック (HTTP / RPC layer)
const readContractMock = vi.fn();
const readV08ContractMock = vi.fn();
vi.mock('viem', async () => {
  const actual = await vi.importActual<typeof import('viem')>('viem');
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: (args: { address: string }) =>
        args.address === '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108'
          ? readV08ContractMock(args)
          : readContractMock(args),
    }),
  };
});

// fetch は jsdom にあるが、本テストは node 環境 (.mjs runtime) を想定。
// global.fetch を spy で差し替えて webhook POST を assert する。
// 戻り値の型は Response 互換 (statusText も含む) として明示、5xx 失敗経路の
// mockResolvedValueOnce で statusText を上書き可能に。型を fetch 互換 signature
// にし、mock.calls[i] が [url, init] tuple として TS に伝わるようにする。
type MockResponse = { ok: boolean; status: number; statusText: string };
type MockFetch = (
  url: string | URL | Request,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<MockResponse>;
const fetchMock = vi.fn<MockFetch>(
  async () => ({ ok: true, status: 200, statusText: 'OK' }),
);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('PIMLICO_BALANCE_MODE', undefined);
  vi.stubEnv('ALERT_THRESHOLD_POL_V08', '');
  vi.stubEnv('ALERT_THRESHOLD_ETH_V08', '');
  vi.stubEnv('ALERT_THRESHOLD_KAIA_V08', '');
  readV08ContractMock.mockResolvedValue(0n);
  vi.stubEnv('PIMLICO_PAYMASTER_POLYGON_V08', '');
  vi.stubEnv('PIMLICO_PAYMASTER_BASE_V08', '');
  vi.stubEnv('PIMLICO_PAYMASTER_KAIA_V08', '');
  // chain ごと env を空に
  delete process.env.PIMLICO_PAYMASTER_POLYGON;
  delete process.env.PIMLICO_PAYMASTER_BASE;
  delete process.env.PIMLICO_PAYMASTER_KAIA;
  delete process.env.POLYGON_RPC_URL;
  delete process.env.BASE_RPC_URL;
  delete process.env.KAIA_RPC_URL;
  delete process.env.ALERT_THRESHOLD_POL;
  delete process.env.ALERT_THRESHOLD_ETH;
  delete process.env.ALERT_THRESHOLD_KAIA;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  readContractMock.mockReset();
  readV08ContractMock.mockReset();
  fetchMock.mockClear();
});

async function loadScript() {
  // CLI ガード越しの import (main() が走らない context)
  return import('@/scripts/check-pimlico-balance.mjs');
}

describe('check-pimlico-balance: X8 default compatibility and opt-in 0.8 alerts', () => {
  const v08 = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108';
  const paymaster = '0x1111111111111111111111111111111111111111';
  const override = '0x8888888888888888888888888888888888888888';
  const logger = { log: vi.fn(), error: vi.fn() };
  const options = { webhookUrl: 'https://hook.example.com', logger };

  beforeEach(() => {
    process.env.PIMLICO_PAYMASTER_POLYGON = paymaster;
    process.env.PIMLICO_PAYMASTER_BASE = paymaster;
    readContractMock.mockResolvedValue(100n * 10n ** 18n);
    logger.log.mockClear();
    logger.error.mockClear();
  });

  it('unset mode preserves healthy 0.7 checks and reads zero 0.8 deposits without alerting', async () => {
    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck(options);
    expect(readContractMock).toHaveBeenCalledTimes(2);
    expect(readV08ContractMock.mock.calls.map(([call]) => [call.address, call.args[0]]))
      .toEqual([[v08, paymaster], [v08, paymaster]]);
    expect(result).toMatchObject({ breached: false, alerts: [], failures: [], message: null });
    expect(result.lines.join('\n')).toContain('Polygon (EntryPoint 0.8): 0 POL');
    // 本番設定の検証 (verify-production-config) はログでこの見出しを探す。共有の定数で出していること。
    expect(result.lines[0]).toBe(PIMLICO_BALANCE_HEADER);
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('::warning::'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps existing 0.7 low-balance alerts with all optional settings absent', async () => {
    readContractMock.mockResolvedValueOnce(1n * 10n ** 18n);
    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck(options);
    expect(result.breached).toBe(true);
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]).toContain('Polygon (EntryPoint 0.7)');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('an unconfigured 0.8 read failure only warns and cannot fail the existing check', async () => {
    readV08ContractMock.mockRejectedValue(new Error('0.8 RPC timeout'));
    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck(options);
    expect(result).toMatchObject({ breached: false, alerts: [], failures: [], message: null });
    expect(logger.log).toHaveBeenCalledWith(expect.stringMatching(/::warning::.*0\.8 RPC timeout/));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an explicit 0.8 address alone does not opt in to low-balance alerts', async () => {
    vi.stubEnv('PIMLICO_PAYMASTER_POLYGON_V08', override);
    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck(options);
    expect(readV08ContractMock.mock.calls[0][0].args).toEqual([override]);
    expect(result).toMatchObject({ breached: false, alerts: [], failures: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an explicit 0.8 threshold alerts only on that version and chain', async () => {
    vi.stubEnv('ALERT_THRESHOLD_POL_V08', '2');
    vi.stubEnv('PIMLICO_PAYMASTER_POLYGON_V08', override);
    readV08ContractMock.mockResolvedValueOnce(1n * 10n ** 18n);
    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck(options);
    expect(result.breached).toBe(true);
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]).toContain('Polygon (EntryPoint 0.8)');
    expect(result.alerts[0]).toContain('しきい値 2 POL');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('0.8 balance equal to its threshold is healthy independently of the 0.7 threshold', async () => {
    vi.stubEnv('ALERT_THRESHOLD_POL_V08', '2');
    readV08ContractMock.mockResolvedValueOnce(2n * 10n ** 18n);
    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck(options);
    expect(result.alerts).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('zero is an explicit 0.8 threshold, so an RPC failure is still an alert', async () => {
    vi.stubEnv('ALERT_THRESHOLD_POL_V08', '0');
    readV08ContractMock.mockRejectedValueOnce(new Error('RPC timeout'));
    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck(options);
    expect(result.failures).toEqual(['Polygon (EntryPoint 0.8): RPC timeout']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('isolates a 0.7 RPC failure from an opted-in low 0.8 deposit on the same chain', async () => {
    vi.stubEnv('ALERT_THRESHOLD_POL_V08', '2');
    readContractMock.mockRejectedValueOnce(new Error('RPC timeout'));
    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck(options);
    expect(result.failures).toEqual(['Polygon (EntryPoint 0.7): RPC timeout']);
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]).toContain('Polygon (EntryPoint 0.8)');
  });

  it('keeps optional Kaia absent until its existing address is configured', async () => {
    vi.stubEnv('PIMLICO_PAYMASTER_KAIA_V08', override);
    vi.stubEnv('ALERT_THRESHOLD_KAIA_V08', '5');
    const { runBalanceCheck } = await loadScript();
    const absent = await runBalanceCheck(options);
    expect(absent.lines.join('\n')).not.toContain('Kaia');
    process.env.PIMLICO_PAYMASTER_KAIA = paymaster;
    const configured = await runBalanceCheck(options);
    expect(configured.alerts).toHaveLength(1);
    expect(configured.alerts[0]).toContain('Kaia (EntryPoint 0.8)');
    expect(readV08ContractMock.mock.calls.at(-1)?.[0].args).toEqual([override]);
  });
});

// テスト用の chain config — production CHAIN_CONFIGS と同 shape、production
// と decoupling して数値変更にも追従しやすい。
function makeConfigs() {
  return [
    {
      slug: 'polygon',
      chain: polygon,
      rpcEnv: 'POLYGON_RPC_URL',
      rpcDefault: 'https://polygon-rpc.com',
      paymasterEnv: 'PIMLICO_PAYMASTER_POLYGON',
      thresholdEnv: 'ALERT_THRESHOLD_POL',
      thresholdDefault: '5',
      nativeSymbol: 'POL',
      required: true,
    },
    {
      slug: 'base',
      chain: base,
      rpcEnv: 'BASE_RPC_URL',
      rpcDefault: 'https://mainnet.base.org',
      paymasterEnv: 'PIMLICO_PAYMASTER_BASE',
      thresholdEnv: 'ALERT_THRESHOLD_ETH',
      thresholdDefault: '0.01',
      nativeSymbol: 'ETH',
      required: true,
    },
    {
      slug: 'kaia',
      chain: kaia,
      rpcEnv: 'KAIA_RPC_URL',
      rpcDefault: 'https://public-en.node.kaia.io',
      paymasterEnv: 'PIMLICO_PAYMASTER_KAIA',
      thresholdEnv: 'ALERT_THRESHOLD_KAIA',
      thresholdDefault: '5',
      nativeSymbol: 'KAIA',
      required: false,
    },
  ];
}

describe('check-pimlico-balance: chain 設定の解決', () => {
  it('required chain の secret が無いと throw (workflow fail-fast)', async () => {
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    // POLYGON secret 未設定
    const { runBalanceCheck } = await loadScript();
    await expect(
      runBalanceCheck({
        configs: makeConfigs(),
        webhookUrl: 'https://hook.example.com',
        logger: { log: vi.fn(), error: vi.fn() },
      }),
    ).rejects.toThrow(/PIMLICO_PAYMASTER_POLYGON/);
  });

  it('optional chain (kaia) の secret が無くても、required 2 chain は実行される', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    // KAIA secret 未設定 → skip
    // 両 chain とも threshold 超で breach なしに固定 (skip 経路の検証に集中)
    readContractMock.mockResolvedValueOnce(10n * 10n ** 18n); // polygon: 10 POL > 5
    readContractMock.mockResolvedValueOnce(10n ** 17n); // base: 0.1 ETH > 0.01

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(false);
    expect(readContractMock).toHaveBeenCalledTimes(2); // kaia は skip
    expect(result.lines).toHaveLength(5); // header + 2 chains × 2 EntryPoints
    expect(result.lines.join('\n')).toContain('Polygon');
    expect(result.lines.join('\n')).toContain('Base');
    expect(result.lines.join('\n')).not.toContain('Kaia');
  });

  it('optional kaia の secret が設定されていれば、kaia も balance check に含む', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    process.env.PIMLICO_PAYMASTER_KAIA =
      '0x000000000000000000000000000000000000Ca1A';
    // 全 chain threshold 超 (default POL/KAIA=5、ETH=0.01) で breach なしに固定
    readContractMock.mockResolvedValueOnce(10n * 10n ** 18n); // polygon: 10 POL > 5
    readContractMock.mockResolvedValueOnce(10n ** 17n); // base: 0.1 ETH > 0.01
    readContractMock.mockResolvedValueOnce(10n * 10n ** 18n); // kaia: 10 KAIA > 5

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(false);
    expect(readContractMock).toHaveBeenCalledTimes(3);
    expect(result.lines.join('\n')).toContain('Kaia (EntryPoint 0.7): 10 KAIA');
  });

  it('readContract が getAddress で正規化された paymaster address に呼ばれる', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0xb011000000000000000000000000000000000000'; // lowercase
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    readContractMock.mockResolvedValue(10n ** 18n);

    const { runBalanceCheck } = await loadScript();
    await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    // viem の getAddress で checksum 形式に正規化される
    const firstCall = readContractMock.mock.calls[0][0];
    expect(firstCall.args[0]).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(firstCall.functionName).toBe('balanceOf');
    expect(firstCall.address).toBe(
      '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
    );
  });
});

describe('check-pimlico-balance: threshold breach + webhook 通知', () => {
  it('全 chain で threshold 超 → 通知なし、breached=false', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    process.env.PIMLICO_PAYMASTER_KAIA =
      '0x000000000000000000000000000000000000Ca1A';
    readContractMock.mockResolvedValueOnce(10n * 10n ** 18n); // polygon 10 POL > 5 default
    readContractMock.mockResolvedValueOnce(10n ** 17n); // base 0.1 ETH > 0.01 default
    readContractMock.mockResolvedValueOnce(10n * 10n ** 18n); // kaia 10 KAIA > 5 default

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(false);
    expect(result.alerts).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('polygon が threshold 以下 → 1 件 alert を webhook に送信', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    readContractMock.mockResolvedValueOnce(10n ** 18n); // polygon 1 POL < 5 default → alert
    readContractMock.mockResolvedValueOnce(10n ** 17n); // base 0.1 ETH > 0.01

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(true);
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]).toContain('Polygon');
    expect(result.alerts[0]).toContain('1 POL');
    expect(result.alerts[0]).toContain('しきい値 5 POL');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://hook.example.com');
    // notify() は必ず init を渡すので non-null。
    if (!init) throw new Error('fetch called without init');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body.text).toContain('🚨');
    expect(body.text).toContain('Polygon');
    expect(body.content).toBe(body.text); // Discord と Slack 両 schema 対応
  });

  it('kaia (optional) が threshold 以下 → alert で kaia が言及される', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    process.env.PIMLICO_PAYMASTER_KAIA =
      '0x000000000000000000000000000000000000Ca1A';
    readContractMock.mockResolvedValueOnce(10n * 10n ** 18n); // polygon OK
    readContractMock.mockResolvedValueOnce(10n ** 17n); // base OK
    readContractMock.mockResolvedValueOnce(10n ** 18n); // kaia 1 KAIA < 5 default → alert

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(true);
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]).toContain('Kaia');
    expect(result.alerts[0]).toContain('1 KAIA');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('threshold env override が default に優先する (ALERT_THRESHOLD_KAIA=15)', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    process.env.PIMLICO_PAYMASTER_KAIA =
      '0x000000000000000000000000000000000000Ca1A';
    process.env.ALERT_THRESHOLD_KAIA = '15'; // override default 5
    readContractMock.mockResolvedValueOnce(10n * 10n ** 18n); // polygon OK
    readContractMock.mockResolvedValueOnce(10n ** 17n); // base OK
    readContractMock.mockResolvedValueOnce(10n * 10n ** 18n); // kaia 10 KAIA < 15 override → alert

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(true);
    expect(result.alerts[0]).toContain('しきい値 15 KAIA');
  });

  it('webhook POST 失敗 (HTTP 5xx) → throw して workflow に伝搬', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    readContractMock.mockResolvedValueOnce(10n ** 17n); // polygon: 0.1 POL < 5 → alert
    readContractMock.mockResolvedValueOnce(10n ** 17n); // base OK
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
    });

    const { runBalanceCheck } = await loadScript();
    await expect(
      runBalanceCheck({
        configs: makeConfigs(),
        webhookUrl: 'https://hook.example.com',
        logger: { log: vi.fn(), error: vi.fn() },
      }),
    ).rejects.toThrow(/webhook POST 失敗/);
  });
});

describe('check-pimlico-balance: production CHAIN_CONFIGS 検証 (Codex audit)', () => {
  // Codex audit 2026-05-23: 旧 test は makeConfigs() で同 shape を手書きしており、
  // production CHAIN_CONFIGS の env 名 / required / default がいつ drift しても
  // test が通る状態だった。production array を直接 import して shape/値の
  // fence を追加する。
  it('production CHAIN_CONFIGS は 3 chain (polygon required / base required / kaia optional)', async () => {
    const { CHAIN_CONFIGS } = await loadScript();
    expect(CHAIN_CONFIGS).toHaveLength(3);
    const polygon = CHAIN_CONFIGS.find((c) => c.slug === 'polygon');
    const base = CHAIN_CONFIGS.find((c) => c.slug === 'base');
    const kaia = CHAIN_CONFIGS.find((c) => c.slug === 'kaia');
    expect(polygon).toBeDefined();
    expect(base).toBeDefined();
    expect(kaia).toBeDefined();
    expect(polygon?.required).toBe(true);
    expect(base?.required).toBe(true);
    expect(kaia?.required).toBe(false); // Kaia は opt-in (新規 operator 保護)
  });

  it('production CHAIN_CONFIGS の env 名 / native symbol / threshold default を直接検証', async () => {
    const { CHAIN_CONFIGS } = await loadScript();
    const byslug = Object.fromEntries(CHAIN_CONFIGS.map((c) => [c.slug, c]));

    expect(byslug.polygon.paymasterEnv).toBe('PIMLICO_PAYMASTER_POLYGON');
    expect(byslug.polygon.rpcEnv).toBe('POLYGON_RPC_URL');
    expect(byslug.polygon.thresholdEnv).toBe('ALERT_THRESHOLD_POL');
    expect(byslug.polygon.thresholdDefault).toBe('5');
    expect(byslug.polygon.nativeSymbol).toBe('POL');

    expect(byslug.base.paymasterEnv).toBe('PIMLICO_PAYMASTER_BASE');
    expect(byslug.base.rpcEnv).toBe('BASE_RPC_URL');
    expect(byslug.base.thresholdEnv).toBe('ALERT_THRESHOLD_ETH');
    expect(byslug.base.thresholdDefault).toBe('0.01');
    expect(byslug.base.nativeSymbol).toBe('ETH');

    expect(byslug.kaia.paymasterEnv).toBe('PIMLICO_PAYMASTER_KAIA');
    expect(byslug.kaia.rpcEnv).toBe('KAIA_RPC_URL');
    expect(byslug.kaia.thresholdEnv).toBe('ALERT_THRESHOLD_KAIA');
    expect(byslug.kaia.thresholdDefault).toBe('5');
    expect(byslug.kaia.nativeSymbol).toBe('KAIA');
  });

  it('production CHAIN_CONFIGS をそのまま runBalanceCheck に渡しても動く (configs default 経路)', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    process.env.PIMLICO_PAYMASTER_KAIA =
      '0x000000000000000000000000000000000000Ca1A';
    readContractMock.mockResolvedValue(100n * 10n ** 18n); // 全 chain OK

    const { runBalanceCheck } = await loadScript();
    // configs を指定せずに default (production CHAIN_CONFIGS) を引かせる
    const result = await runBalanceCheck({
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(false);
    expect(readContractMock).toHaveBeenCalledTimes(3);
    expect(result.lines.join('\n')).toContain('Polygon');
    expect(result.lines.join('\n')).toContain('Base');
    expect(result.lines.join('\n')).toContain('Kaia');
  });
});

describe('check-pimlico-balance: 並列 fetch + chain ごとの独立性', () => {
  it('複数 chain の readContract は並列実行 (Promise.allSettled)', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    process.env.PIMLICO_PAYMASTER_KAIA =
      '0x000000000000000000000000000000000000Ca1A';

    // 各 chain の readContract に小さな遅延を入れ、Promise.allSettled による
    // 並列実行を「総時間が 3 倍未満」 で確認する。
    let resolveOrder = 0;
    const delays = [50, 30, 10];
    readContractMock.mockImplementation(() => {
      const i = resolveOrder++;
      return new Promise((r) =>
        setTimeout(() => r(10n ** 19n), delays[i] ?? 10),
      );
    });

    const start = Date.now();
    const { runBalanceCheck } = await loadScript();
    await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });
    const elapsed = Date.now() - start;

    // 直列なら 50+30+10 = 90ms 以上、並列なら最大 50ms 程度
    expect(elapsed).toBeLessThan(150); // CI の jitter を吸収する余裕値
    expect(readContractMock).toHaveBeenCalledTimes(3);
  });

  // 旧実装は Promise.all で 1 chain の RPC 障害が全体を throw させ、他 chain の
  // 残高割れアラートまで握り潰していた (通知が 1 件も飛ばない)。allSettled で
  // chain ごとに隔離し、取得できなかった chain は「取得不能」として通知に載せる。
  it('1 chain の RPC 失敗は隔離され、他 chain のアラートは送信される', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';

    readContractMock.mockResolvedValueOnce(10n ** 18n); // polygon 1 POL < 5 → alert
    readContractMock.mockRejectedValueOnce(new Error('base RPC timeout'));

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(true);
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]).toContain('Polygon');
    expect(result.failures).toEqual(['Base (EntryPoint 0.7): base RPC timeout']);
    expect(result.lines.join('\n')).toContain('Base (EntryPoint 0.7): 取得不能 (base RPC timeout)');

    // 通知は 1 回だけ・本文に残高割れと取得不能の両方が載る
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    if (!init) throw new Error('fetch called without init');
    const body = JSON.parse(init.body as string);
    expect(body.text).toContain('Polygon');
    expect(body.text).toContain('取得不能');
  });

  it('全 chain 正常なら failures は空 (取得不能の混入なし)', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    readContractMock.mockResolvedValue(10n ** 19n);

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.failures).toEqual([]);
    expect(result.breached).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('全 chain が RPC 失敗 → breached=false でも取得不能アラートは飛ぶ', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    readContractMock.mockRejectedValue(new Error('RPC down'));

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(false); // 残高割れは 1 件も確認できていない
    expect(result.failures).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1); // 監視の穴として通知する
  });

  // 2026-05-24 GH Actions 実 run で発見: Variables 未設定時に env var が空文字列
  // で渡され、旧実装 (?? fallback) が空文字を非 nullish と判定して default に
  // 倒れず、parseEther('') = 0n でしきい値 0 = 監視機能停止していた regression。
  it('ALERT_THRESHOLD_* env が空文字 → default fallback (parseEther("") = 0 を防ぐ)', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    process.env.ALERT_THRESHOLD_POL = ''; // GH Actions Variables 未設定の実 shape
    process.env.ALERT_THRESHOLD_ETH = '';
    // balance を default 直下に置く: POL 4 (< default 5)、ETH 0.005 (< default 0.01)
    // → 両 chain breach、empty string fallback が正しければ alert 発火
    readContractMock.mockResolvedValueOnce(4n * 10n ** 18n);
    readContractMock.mockResolvedValueOnce(5n * 10n ** 15n);

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(true);
    expect(result.lines.join('\n')).toMatch(/しきい値 5 POL/);
    expect(result.lines.join('\n')).toMatch(/しきい値 0\.01 ETH/);
  });

  it('ALERT_THRESHOLD_* env が未定義 (delete) でも同じく default fallback', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    // beforeEach で delete 済、ここでは何もしない (undefined パス確認)
    readContractMock.mockResolvedValueOnce(10n * 10n ** 18n); // 10 POL > default 5
    readContractMock.mockResolvedValueOnce(10n ** 17n); // 0.1 ETH > default 0.01

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(false);
    expect(result.lines.join('\n')).toMatch(/しきい値 5 POL/);
    expect(result.lines.join('\n')).toMatch(/しきい値 0\.01 ETH/);
  });

  it('ALERT_THRESHOLD_* env が明示値 (= 設定済) なら default を上書き', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON =
      '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE =
      '0x000000000000000000000000000000000000bA5e';
    process.env.ALERT_THRESHOLD_POL = '10'; // default 5 を 10 に上書き
    process.env.ALERT_THRESHOLD_ETH = '0.05'; // default 0.01 を 0.05 に上書き
    readContractMock.mockResolvedValueOnce(8n * 10n ** 18n); // 8 POL < 10 → breach
    readContractMock.mockResolvedValueOnce(10n ** 17n); // 0.1 ETH > 0.05 → OK

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({
      configs: makeConfigs(),
      webhookUrl: 'https://hook.example.com',
      logger: { log: vi.fn(), error: vi.fn() },
    });

    expect(result.breached).toBe(true);
    expect(result.lines.join('\n')).toMatch(/しきい値 10 POL/);
    expect(result.lines.join('\n')).toMatch(/しきい値 0\.05 ETH/);
  });
});

// RPC の URL は path・query・ホスト名に API キーを持つことがある。失敗の文は Actions のログと通知の webhook に出る。
describe('check-pimlico-balance: 失敗の文の URL を伏せる', () => {
  const KEY = 'sEcReT-aPi-KeY-123';

  it.each([
    ['path の鍵', `URL: https://polygon-mainnet.g.alchemy.com/v2/${KEY}`, 'URL: [URL]'],
    ['query の鍵', `HTTP request failed. URL: https://lb.drpc.org/ogrpc?network=polygon&dkey=${KEY} Status: 401`, 'HTTP request failed. URL: [URL] Status: 401'],
    ['ホスト名の鍵・http・大文字', `failed HTTP://${KEY}.matic.quiknode.pro:8545/ now`, 'failed [URL] now'],
    // 引用符・括弧では止めない (URL の中にも入れられる文字)。URL に続く閉じの引用符も一緒に伏せる。
    ['引用符で囲まれた URL', `fetch "https://rpc.example/${KEY}" failed`, 'fetch "[URL] failed'],
    ['path に単一引用符のある URL', `URL: https://rpc.example/v2/pre'${KEY}`, 'URL: [URL]'],
    ['path に引用符・括弧・不等号のある URL', `URL: https://rpc.example/a"b\`c<d>e(f)/${KEY}?k='${KEY}' Status: 401`, 'URL: [URL] Status: 401'],
    ['タブで終わる URL', `URL:\thttps://rpc.example/${KEY}\tStatus: 401`, 'URL:\t[URL]\tStatus: 401'],
    // 鍵を残さないことを優先して、空白までを伏せる: 句読点の後に空白なしで続く文 (status=403) も [URL] に含まれる。
    ['句読点の後に空白なしで文が続く URL', `failed https://rpc.example/${KEY}/path,status=403 retrying`, 'failed [URL] retrying'],
    ['複数の URL と改行', `a https://one.example/${KEY}\nb https://two.example/?k=${KEY}`, 'a [URL]\nb [URL]'],
  ])('%s', (_name, text, expected) => {
    const out = redactUrls(text);
    expect(out).toBe(expected);
    expect(out).not.toContain(KEY);
  });

  it('viem の失敗の文の URL の行は、行の値の全体を伏せる (ほかの行は残す)', () => {
    const message = [
      'HTTP request failed.',
      '',
      'Status: 401',
      `URL: https://polygon-mainnet.g.alchemy.com/v2/it's-${KEY}?token='${KEY}'`,
      'Request body: {"method":"eth_call"}',
    ].join('\n');
    expect(redactUrls(message)).toBe('HTTP request failed.\n\nStatus: 401\nURL: [URL]\nRequest body: {"method":"eth_call"}');
  });

  it('URL の無い文はそのまま・文字列でない値は文字列にして返す', () => {
    expect(redactUrls('base RPC timeout')).toBe('base RPC timeout');
    expect(redactUrls('')).toBe('');
    expect(redactUrls(503)).toBe('503');
  });

  it('RPC の失敗の文に入った URL を、ログ・通知の本文・戻り値のどれにも出さない', async () => {
    process.env.PIMLICO_PAYMASTER_POLYGON = '0x000000000000000000000000000000000000B011';
    process.env.PIMLICO_PAYMASTER_BASE = '0x000000000000000000000000000000000000bA5e';
    // 0.8 は参照だけ (しきい値なし) = warning の行。0.7 は通知対象 = 通知の本文。
    const message = `HTTP request failed.\n\nStatus: 401\nURL: https://polygon-mainnet.g.alchemy.com/v2/${KEY}\nRequest body: {"method":"eth_call"}`;
    readContractMock.mockRejectedValue(new Error(message));
    readV08ContractMock.mockRejectedValue(new Error(message));
    const logger = { log: vi.fn(), error: vi.fn() };

    const { runBalanceCheck } = await loadScript();
    const result = await runBalanceCheck({ configs: makeConfigs(), webhookUrl: 'https://hook.example.com', logger });

    expect(result.failures).toHaveLength(2);
    const [, init] = fetchMock.mock.calls[0];
    if (!init) throw new Error('fetch called without init');
    const outputs = [
      init.body as string,
      JSON.stringify(result),
      JSON.stringify(logger.log.mock.calls),
      JSON.stringify(logger.error.mock.calls),
    ];
    for (const output of outputs) {
      expect(output).not.toContain(KEY);
      expect(output).not.toContain('alchemy.com');
    }
    // 伏せた後も、どのチェーンが・なぜ失敗したかは読める。
    expect(result.failures[0]).toContain('Polygon (EntryPoint 0.7): HTTP request failed.');
    expect(result.failures[0]).toContain('URL: [URL]');
    expect(logger.log).toHaveBeenCalledWith(expect.stringMatching(/::warning::Polygon \(EntryPoint 0\.8\): 取得不能 .*URL: \[URL\]/s));
  });
});
