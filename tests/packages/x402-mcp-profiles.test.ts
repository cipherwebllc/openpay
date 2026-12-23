import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  profiles?: unknown;
};

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};

type ToolRuntime = {
  tools: Tool[];
  callTool: (name: string, args: unknown) => Promise<ToolResult>;
};

type ToolsModule = {
  TOOLS: Tool[];
  createToolRuntime: (options?: {
    profile?: string;
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
  }) => ToolRuntime;
};

const X402_TOOL_NAMES = [
  'discovery_search',
  'x402_quote',
  'x402_pay',
  'order_menu',
  'order_quote',
  'order_summary',
  'createOrderLink',
  'find_shops',
  'search_shops',
  'wallet_init',
  'wallet_status',
  'wallet_history',
  'wallet_prove',
];
const ORDER_TOOL_NAMES = [
  'order_menu',
  'order_summary',
  'createOrderLink',
  'find_shops',
];
const X402_ONLY_TOOL_NAMES = [
  'x402_pay',
  'order_quote',
  'discovery_search',
  'x402_quote',
  'search_shops',
  'wallet_init',
  'wallet_status',
  'wallet_history',
  'wallet_prove',
];
// 0.17.2 は order_summary の説明だけ更新。既存ツールの名前/schema/他の説明は個別 JSON byte で固定する。
// 0.21.0 は discovery_search と x402_pay の説明に、審査済みの掲載の型 (pathRule) の文を足した (名前・inputSchema は同じ)。
// その 2 つと、2 つを含む並びの hash だけを採り直した (x402_quote・order 系・wallet 系の hash は変わらない)。
// 0.22.0 は x402_pay の説明に、結果の分からない支払いを払い直さない文を足した (名前・inputSchema は同じ)。採り直したのは同じ考え方。
const TOOL_WIRE_SHA256_BY_NAME: Record<string, string> = {
  discovery_search: 'e510933f1ef307368f80dd116ed323d5ced89b37a76ab93abdd995a99f4fcb79',
  x402_quote: 'bb80a4c7bdaa1751437ad8d7cd86268091a23becac5a06001cbaa6fcd149c6f4',
  x402_pay: '8ed17d1874bf36890eb90b42077234ae9ebe4ddfc3d9e5c96231f933c5941db5',
  order_menu: '673539c538de4eeba81d58b515bbbcf370b56b8fad26b036c4a0cfd2495a23bb',
  order_quote: 'a0f961d3da2f0eaea6b6c52716eacd4203d27da74663617321315826a25e6c00',
  order_summary: 'f987d2d6fa521dd2ea0e0249d802e16007a237db1da4404bab5f615c87444795',
  createOrderLink: 'b11cc5e7b90aa7454c5c98863f328aec1751bdc116cab6ff4d3b3911cb5d3747',
};
const X402_FIRST_NINE_TOOLS_WIRE_SHA256 =
  'ddb4e4ec796e1a3884d380930d00ff467ae4be59852d0d04e09e6171716a6dcd';
const V0150_WALLET_WIRE_SHA256_BY_NAME: Record<string, string> = {
  wallet_init: '2da9fbf1180d4659b6aec499c97fa62d26c96f8a3ee348a4b751b1891c5ff616',
  wallet_status: '8471c1a7a5ae8a7c810c58312df9ce41d8ca07d1ac7f9a95fab7155c99cf8907',
};

async function loadTools(): Promise<ToolsModule> {
  return (await import(
    pathToFileURL(resolve(process.cwd(), 'packages/x402-mcp/src/tools.mjs')).href
  )) as ToolsModule;
}

function parsedText(result: ToolResult): unknown {
  return JSON.parse(result.content[0].text);
}

describe('x402-mcp tool profiles', () => {
  it('pins wallet tool names, descriptions, and input schemas byte-for-byte', async () => {
    const { TOOLS } = await loadTools();
    const wallets = TOOLS.filter((tool) => tool.name in V0150_WALLET_WIRE_SHA256_BY_NAME);
    expect(wallets.map((tool) => tool.name)).toEqual(Object.keys(V0150_WALLET_WIRE_SHA256_BY_NAME));
    for (const tool of wallets) {
      expect(createHash('sha256').update(JSON.stringify(tool)).digest('hex')).toBe(V0150_WALLET_WIRE_SHA256_BY_NAME[tool.name]);
    }
  });
  it('profile 未指定 / x402 は 0.17.2 の説明更新を含め全ツールの wire を固定する', async () => {
    const { TOOLS, createToolRuntime } = await loadTools();
    const implicit = createToolRuntime({ env: {} });
    const explicit = createToolRuntime({ profile: 'x402', env: {} });

    expect(implicit.tools.map((tool) => tool.name)).toEqual(X402_TOOL_NAMES);
    expect(explicit.tools).toEqual(implicit.tools);
    expect(implicit.tools).toEqual(TOOLS);
    // 0.17.2 changes only order_summary guidance. Pin that intentional change in each
    // prefix and retain the independent wallet/history/prove fences unchanged.
    expect(createHash('sha256').update(JSON.stringify(TOOLS.slice(0, 11))).digest('hex'))
      .toBe('7ae70be13223ed1a66843439c3ce8bd5aaf135efa4dbfef5ab17d233fb590c14');
    expect(createHash('sha256').update(JSON.stringify(TOOLS.slice(0, 12))).digest('hex'))
      .toBe('bdbf7db52531edbf8a34be03fb4e0110665ff9f81e24acb9d5cdf2310dbabd31');
    expect(createHash('sha256').update(JSON.stringify(TOOLS.find((tool) => tool.name === 'wallet_history'))).digest('hex'))
      .toBe('0281e2104895945e15138517ed8ac86bcdbc89bf87ffc62d0cb0c88bf7fe8ab8');
    expect(createHash('sha256').update(JSON.stringify(TOOLS)).digest('hex'))
      .toBe('ccdcc7717e230c2fe31657907dca8dd171b4c27903a9ce4e6c68032756209412');
    expect(createHash('sha256').update(JSON.stringify(TOOLS.at(-1))).digest('hex'))
      .toBe('6bba82553811e02d8d9165419cd8614bf39e4ff2d3237a0f4860eb0fc42bfa9e');
    expect(
      createHash('sha256').update(JSON.stringify(implicit.tools.slice(0, 9))).digest('hex'),
    ).toBe(X402_FIRST_NINE_TOOLS_WIRE_SHA256);
    for (const tool of implicit.tools.slice(0, 7)) {
      expect(
        createHash('sha256').update(JSON.stringify(tool)).digest('hex'),
      ).toBe(TOOL_WIRE_SHA256_BY_NAME[tool.name]);
    }
    for (const tool of [...TOOLS, ...implicit.tools, ...explicit.tools]) {
      expect(tool).not.toHaveProperty('profiles');
    }
  });

  it('order は鍵なしで起動し、find を末尾追加した4ツールを同順で公開する', async () => {
    const { createToolRuntime } = await loadTools();
    const runtime = createToolRuntime({ profile: 'order', env: {} });

    expect(runtime.tools.map((tool) => tool.name)).toEqual(ORDER_TOOL_NAMES);
    for (const tool of runtime.tools) expect(tool).not.toHaveProperty('profiles');
  });

  it('不正 profile は起動時に throw する', async () => {
    const { createToolRuntime } = await loadTools();
    expect(() => createToolRuntime({ profile: 'invalid', env: {} })).toThrow(
      /invalid profile/,
    );
  });

  it.each(X402_ONLY_TOOL_NAMES)(
    'order の callTool(%s) は dispatch 前に拒否し fetch / 署名処理へ到達しない',
    async (name) => {
      const fetchImpl = vi.fn(async () => {
        throw new Error('profile 外の tool は fetch してはならない');
      });
      const { createToolRuntime } = await loadTools();
      const runtime = createToolRuntime({
        profile: 'order',
        env: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

      const result = await runtime.callTool(name, {});

      expect(result.isError).toBe(true);
      expect(parsedText(result)).toEqual({
        ok: false,
        error: 'tool_not_in_profile',
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('未知 tool は既存 unknown tool エラーを維持する', async () => {
    const { createToolRuntime } = await loadTools();
    const runtime = createToolRuntime({ profile: 'order', env: {} });

    const result = await runtime.callTool('not_a_tool', {});

    expect(result.isError).toBe(true);
    expect(parsedText(result)).toEqual({
      ok: false,
      error: 'unknown tool: not_a_tool',
    });
  });
});
