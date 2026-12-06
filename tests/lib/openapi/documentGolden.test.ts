// /openapi.json (と /api/openapi.json) の **バイト単位** の golden。
//
// OpenAPI 文書は x402 インデクサ・支払いエージェントが機械的に読む公開契約なので、
// lib/openapi/ の分割 (R9c) のような構造変更で key の挿入順・spread 順・flag の評価時点
// (import 時 / 文書生成時) が 1 つでもずれると、意味が同じでも契約面が変わる。既存の
// openapi-discovery.test.ts は構造と挙動を見るだけなので、ここで未整列の raw JSON
// (JSON.stringify そのまま) の sha256 を flag 構成ごとに固定する。
//
// 初期の期待値は分割前 (origin/main b13da8c2) のコードで採取した。B-R9d とレビュー指摘の
// 文言・example・Error schema の修正だけを raw JSON 比較で確認し、意図して再採取した。
// 文書の文言・構造を**意図して**
// 変えた PR では、差分を目視確認したうえでこの表を更新する (採取は
// `OPENAPI_GOLDEN_CAPTURE=1 CI=true npx vitest run tests/lib/openapi/documentGolden.test.ts` で
// hash と key 順を stdout に出す)。

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SELLER = '0x00000000000000000000000000000000000000A1';

// 文書に影響する env をすべて明示する (シェル由来の env が profile に漏れないように)。
const BASE_ENV: Record<string, string> = {
  NEXT_PUBLIC_NETWORK_ENV: 'testnet',
  NEXT_PUBLIC_ENABLE_X402_FACILITATOR: '',
  NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY: '',
  NEXT_PUBLIC_ENABLE_SHOPS_API: '',
  NEXT_PUBLIC_ENABLE_ORDER_RELAY: '',
  ENABLE_AGENT_ORDER: '',
  ENABLE_CREATOR_STORE: '',
  ENABLE_LICENSE_NFT: '',
  NEXT_PUBLIC_ENABLE_JPYC_AVALANCHE: '',
  NEXT_PUBLIC_ENABLE_JPYC_ETHEREUM: '',
  ENABLE_X402_ARC_GATEWAY: '',
  X402_NETWORK: '',
  X402_PAY_TO_ADDRESS: SELLER,
  X402_PRICE: '$0.01',
  X402_FEE_BPS: '',
  X402_FEE_FLOOR_JPYC: '',
};

const ALL_ON: Record<string, string> = {
  NEXT_PUBLIC_ENABLE_X402_FACILITATOR: '1',
  NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY: '1',
  NEXT_PUBLIC_ENABLE_SHOPS_API: '1',
  NEXT_PUBLIC_ENABLE_ORDER_RELAY: '1',
  ENABLE_AGENT_ORDER: '1',
  ENABLE_CREATOR_STORE: '1',
  ENABLE_LICENSE_NFT: '1',
};

const SHOPS_ON: Record<string, string> = {
  NEXT_PUBLIC_ENABLE_SHOPS_API: '1',
  NEXT_PUBLIC_ENABLE_ORDER_RELAY: '1',
  ENABLE_AGENT_ORDER: '1',
};

type Profile = { name: string; env: Record<string, string> };

const PROFILES: Profile[] = [
  { name: 'all-on', env: ALL_ON },
  { name: 'all-on+arc', env: { ...ALL_ON, ENABLE_X402_ARC_GATEWAY: '1' } },
  { name: 'all-on+mainnet', env: { ...ALL_ON, NEXT_PUBLIC_NETWORK_ENV: 'mainnet' } },
  {
    name: 'all-on+mainnet+avalanche+ethereum',
    env: {
      ...ALL_ON,
      NEXT_PUBLIC_NETWORK_ENV: 'mainnet',
      NEXT_PUBLIC_ENABLE_JPYC_AVALANCHE: '1',
      NEXT_PUBLIC_ENABLE_JPYC_ETHEREUM: '1',
    },
  },
  { name: 'all-on+fee', env: { ...ALL_ON, X402_FEE_BPS: '250', X402_FEE_FLOOR_JPYC: '3' } },
  // X402_PRICE 未設定は既定 $0.001 で hello を掲載、変換不能な価格は hello を載せない。
  { name: 'all-on+default-hello-price', env: { ...ALL_ON, X402_PRICE: '' } },
  { name: 'all-on+invalid-hello-price-unlisted', env: { ...ALL_ON, X402_PRICE: 'abc' } },
  { name: 'directory-only', env: { NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY: '1' } },
  { name: 'facilitator-only', env: { NEXT_PUBLIC_ENABLE_X402_FACILITATOR: '1' } },
  { name: 'facilitator+shops', env: { NEXT_PUBLIC_ENABLE_X402_FACILITATOR: '1', ...SHOPS_ON } },
  {
    name: 'directory+facilitator',
    env: { NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY: '1', NEXT_PUBLIC_ENABLE_X402_FACILITATOR: '1' },
  },
  { name: 'license-only', env: { ENABLE_CREATOR_STORE: '1', ENABLE_LICENSE_NFT: '1' } },
  // 親 flag なしの子 flag は license を載せない (licenseNftEnabled の AND)。
  { name: 'directory+license-child-only', env: { NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY: '1', ENABLE_LICENSE_NFT: '1' } },
];

// B-R9d の文書修正後に再採取した sha256 (JSON.stringify の生出力・key 未整列)。
// 第 7 回レビュー E3 で Error の enum と 503 の説明に signer_unavailable を足したので全構成を再採取。
// 第 7 回レビュー B8 で license descriptor の productUrl を string | null・説明を 200 にしたので license を含む構成を再採取。
// 第 7 回レビュー E16 (user 裁定 R7) で directory の status クエリの enum を published だけにしたので、directory を
// 含む構成を再採取 (整形した JSON の差分は 3 つの operation の status enum から draft/review/rejected/archived が消えただけ)。
// 同レビュー E17 の follow-up で Payment Monitor の行に不変の slug を足し dedupe キーを改めたので、Monitor を含む構成を
// 再採取 (差分は 200 応答の schema/example への slug の追加と、x-agent-usage の dedupe キーの説明だけ)。
// 続けて x-agent-usage に slug が付く前に保存したイベントの照合手順を足したので再採取 (差分は Payment Monitor の x-agent-usage 2 本だけ)。
// さらに provider をイベントごとに固定したので、USDC 版の x-agent-usage の「改名で変わる」を直して再採取 (差分はその 1 文だけ)。
// USDC 版の 1 件 (/api/paid/usdc/japan-web3-directory/{slug}・2026-10-21) の operation を足したので、directory を含む構成を再採取。
// 同日、Directory のチェーン語彙に arc を足した (chain クエリの enum に arc が増えただけ) ので、directory を含む構成を再採取。
// 2026-10-30: DiscoveryItem.verifiedAt の説明を「最後に通った自動の再検証 (人の審査ではない)」に直したので、facilitator を含む構成
// (late-mutation を含む 11 個) を再採取。説明だけを main の文に戻すと全 17 件が旧 hash のまま通ることを確かめてから採り直した。
// 2026-11-03: /api/discovery/{id} の説明に「成功応答は edge に最大 5 分キャッシュ・エラーはキャッシュしない」の 1 文を
// 足したので、facilitator を含む構成 (late-mutation を含む 11 個) を再採取 (差分はその 1 文だけ)。
// 2026-11-29: JPYC Payment Attestation の 404 の説明に「組み替えで正規のチェーンから外れたと確認できたブロック」を
// 足したので、attest を含む構成を再採取 (差分はその 1 文だけ)。
// 2026-12-06: 出品者がコードで出品する面 (SIWE の nonce / verify と POST・GET /api/facilitator/resources)・
// その schema 3 つ・cookie の securitySchemes・tag「Seller Listings」を facilitator の flag の下に足したので、
// facilitator を含む構成 (late-mutation を含む 11 個) を再採取。facilitator を含まない構成の hash は変わらないことを確かめた。
// 2026-12-06: SDK 0.12.0 の公開に合わせて POST /api/facilitator/resources の説明の最後の文 (update は title と
// trigger を送らない) を、0.12.0 から送ることと patch の説明に直したので、facilitator を含む構成を再採取 (差分はその文だけ)。
const EXPECTED_SHA256: Record<string, string> = {
  'all-on':
    '0b482b7ad2a7eee63cfa80530f17cc1a53c6024debc59e7ebba2f0e89e685e88',
  'all-on+arc':
    'e3738989a95cc1de2a1616584623e22c81f98e1b69831b4a296cad3b1bb4be50',
  'all-on+mainnet':
    'bc07fafc836cae2f9648dedbea1855e7b0b694dc14d563e2337cd917f654d861',
  'all-on+mainnet+avalanche+ethereum':
    '5f900c9c7f744c461848a2260e39172a3a31eb0ca5c2c305c99edd4471902cd8',
  'all-on+fee':
    'fe51b1a27ad0593ef410111275bb66939dd3348d76ccf976510120049654ebd8',
  'all-on+default-hello-price':
    '860aad699db8794362cc1d7929c660c5fdfa6d8b09440ea5e835353f88ac6276',
  'all-on+invalid-hello-price-unlisted':
    '1286deb223e9eef361b120619c1fdceefd81babe3f1d9b225bfab442b0c0c039',
  'directory-only':
    '260370e3b9694d51ec16e4325c85ab1b7ab04f415ed9513f54d94f57de0f9c3d',
  'facilitator-only':
    'e3b2e0bca85f64515b1de3d70a165ecd7aceb945d1ffc832d52b57842885c809',
  'facilitator+shops':
    '7aba8f484c0946f56062e78b45476e0b5bbe435a23f01bdaa82bfb8f1ac03115',
  'directory+facilitator':
    '9b4a3ac846418bccb6832603bb3446318e144f3afb924b1e6ee313e7aa5483ee',
  'license-only':
    '5a23d16b0bd22157c5108164f8dbd18c78e40433a656c804bcb083c13113c5e8',
  'directory+license-child-only':
    '260370e3b9694d51ec16e4325c85ab1b7ab04f415ed9513f54d94f57de0f9c3d',
  'late-mutation':
    '67a4f34388f46757e480fe20c5b9a3f61607c7bfff5a62e1b7780f07b4b2921d',
  'late-facilitator':
    '4fc1bb2defe72596c1c35091fe6d3195b32885e1082ad7b8cc7c8ddfadf0e099',
};

// all-on の paths の key 順 (spread 順の固定)。
const EXPECTED_ALL_ON_PATHS: string[] = [
  '/api/directory',
  '/api/directory/categories',
  '/api/directory/tags',
  '/api/paid/japan-web3-directory',
  '/api/paid/japan-web3-directory/search',
  '/api/paid/usdc/japan-web3-directory',
  '/api/paid/usdc/japan-web3-directory/licensed',
  '/api/paid/usdc/japan-web3-directory/search',
  '/api/paid/japan-web3-directory/{slug}',
  '/api/paid/usdc/japan-web3-directory/{slug}',
  '/api/shops',
  '/api/shops/find',
  '/api/paid/jpyc-shops/search',
  '/api/discovery/{id}',
  '/api/discovery',
  '/api/paid/demo',
  '/api/paid/stores',
  '/api/auth/siwe/nonce',
  '/api/auth/siwe/verify',
  '/api/facilitator/resources',
  '/api/license/metadata/{id}',
  '/api/license/products/{id}',
  '/api/license/verify',
  '/api/paid/usdc/jpyc/supply',
  '/api/paid/usdc/jpyc/balance',
  '/api/paid/usdc/jpyc/transfers',
  '/api/paid/usdc/jpyc/activity',
  '/api/paid/usdc/jpyc/attest',
  '/api/jpyc/activity/preview',
  '/api/paid/usdc/jpyc/services',
  '/api/jpyc/services/teaser',
  '/api/stablecoin-payments/teaser',
  '/api/paid/usdc/stablecoin-payments',
  '/api/paid/jpyc/services',
  '/api/paid/stablecoin-payments',
  '/api/paid/usdc/stores',
  '/api/paid/hello',
];

const EXPECTED_ALL_ON_SCHEMAS: string[] = [
  'DirectoryEntry',
  'DirectoryLicensedEnvelope',
  'DirectoryEnvelope',
  'Error',
  'ShopTeaser',
  'ShopFindItem',
  'ShopSearchItem',
  'ShopsTeaserEnvelope',
  'ShopsFindEnvelope',
  'ShopsSearchEnvelope',
  'ShopsEnvelopeBase',
  'DiscoveryItem',
  'DiscoveryEnvelope',
  'SellerListingInput',
  'SellerListing',
  'SellerListingError',
  'LicenseDescriptor',
  'LicenseVerification',
];

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function applyEnv(env: Record<string, string>): void {
  for (const [key, value] of Object.entries({ ...BASE_ENV, ...env })) vi.stubEnv(key, value);
}

type Served = { rootStatus: number; apiStatus: number; rootText: string; apiText: string; built: string };

async function serve(profile: Profile): Promise<Served> {
  applyEnv(profile.env);
  vi.resetModules();
  const root = (await import('@/app/openapi.json/route')) as { GET: () => Promise<Response> };
  const api = (await import('@/app/api/openapi.json/route')) as { GET: () => Promise<Response> };
  const { buildOpenApiDocument } = await import('@/lib/openapi/document');
  const rootRes = await root.GET();
  const apiRes = await api.GET();
  return {
    rootStatus: rootRes.status,
    apiStatus: apiRes.status,
    rootText: await rootRes.text(),
    apiText: await apiRes.text(),
    built: JSON.stringify(buildOpenApiDocument()),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const CAPTURE = process.env.OPENAPI_GOLDEN_CAPTURE === '1';
const captured: Record<string, unknown> = {};

describe('OpenAPI 文書のバイト golden (R9c)', () => {
  it.each(PROFILES.map((p) => [p.name, p] as const))('%s: 両 endpoint が同一バイトで sha256 が固定値', async (name, profile) => {
    const served = await serve(profile);
    expect(served.rootStatus).toBe(200);
    expect(served.apiStatus).toBe(200);
    expect(served.apiText).toBe(served.rootText);
    // route は builder の結果をそのまま JSON.stringify で返す (加工しない)。
    expect(served.rootText).toBe(served.built);
    const hash = sha256(served.rootText);
    if (CAPTURE) {
      captured[name] = hash;
      if (name === 'all-on') {
        const doc = JSON.parse(served.rootText) as { paths: object; components: { schemas: object } };
        captured.paths = Object.keys(doc.paths);
        captured.schemas = Object.keys(doc.components.schemas);
      }
      return;
    }
    expect(hash).toBe(EXPECTED_SHA256[name]);
  });

  it('all-on の paths / components.schemas の key 順が固定値', async () => {
    const served = await serve(PROFILES[0]);
    const doc = JSON.parse(served.rootText) as { paths: object; components: { schemas: object } };
    if (CAPTURE) return;
    expect(Object.keys(doc.paths)).toEqual(EXPECTED_ALL_ON_PATHS);
    expect(Object.keys(doc.components.schemas)).toEqual(EXPECTED_ALL_ON_SCHEMAS);
  });

  it('全機能 OFF は両 endpoint とも 404 で builder は null', async () => {
    const served = await serve({ name: 'all-off', env: {} });
    expect(served.rootStatus).toBe(404);
    expect(served.apiStatus).toBe(404);
    expect(served.built).toBe('null');
    expect(served.rootText).toBe(served.apiText);
    if (CAPTURE) captured['all-off-body'] = served.rootText;
    else expect(served.rootText).toBe('{"ok":false,"error":"not_found"}');
  });

  // 評価時点の固定: module 読み込み後に設定 object を書き換え、文書生成時に読むもの
  // (env の機能 flag・hello の価格と Arc 判定) だけが反映され、読み込み時に確定するもの
  // (JPYC 価格の手数料・hello 以外の USDC 支払い情報) は反映されないことを hash で固定する。
  it('late-mutation: import 時 / 生成時の評価の区別が変わらない', async () => {
    applyEnv(ALL_ON);
    vi.resetModules();
    const { buildOpenApiDocument } = await import('@/lib/openapi/document');
    const { env } = await import('@/lib/env');
    const { x402Config } = await import('@/lib/x402/config');
    const { x402FacilitatorConfig } = await import('@/lib/x402/facilitatorConfig');
    const mutableEnv = env as unknown as Record<string, unknown>;
    mutableEnv.enableWeb3Directory = false;
    mutableEnv.enableLicenseNft = false;
    const mutableX402 = x402Config as unknown as Record<string, unknown>;
    mutableX402.arcGateway = { enabled: true };
    mutableX402.defaultPrice = '$0.05';
    (x402FacilitatorConfig as unknown as Record<string, unknown>).feeBps = 9999;
    const text = JSON.stringify(buildOpenApiDocument());
    const hash = sha256(text);
    if (CAPTURE) {
      captured['late-mutation'] = hash;
      console.log(`OPENAPI_GOLDEN_CAPTURE ${JSON.stringify(captured, null, 2)}`);
      return;
    }
    expect(hash).toBe(EXPECTED_SHA256['late-mutation']);
  });

  // facilitator の flag は shops/facilitator の path 群の有無を決める。import 時に読む実装に変わると
  // ここが落ちる (レビュー S1: 上の case は enableX402Facilitator を触らず検出できなかった)。
  it('late-facilitator: enableX402Facilitator を import 後に切っても生成時に評価される', async () => {
    applyEnv(ALL_ON);
    vi.resetModules();
    const { buildOpenApiDocument } = await import('@/lib/openapi/document');
    const { env } = await import('@/lib/env');
    (env as unknown as Record<string, unknown>).enableX402Facilitator = false;
    const hash = sha256(JSON.stringify(buildOpenApiDocument()));
    if (CAPTURE) {
      captured['late-facilitator'] = hash;
      console.log(`OPENAPI_GOLDEN_CAPTURE ${JSON.stringify(captured, null, 2)}`);
      return;
    }
    expect(hash).toBe(EXPECTED_SHA256['late-facilitator']);
  });
});
