// コード出品クライアント: 出品フォームを開かずに、SIWE サインイン込みで AI ストアの
// 出品を登録・一覧・更新・無効化する (POST/GET/PATCH/DELETE /api/facilitator/resources)。
//
// 法的に重要: register には **attested: true の明示が必須** (自動付与しない)。これは
// 「登録するリソースを提供・課金する正当な権利を有し、支払い (HTTP 402 等) でゲートして
// いる」という出品者本人の表明であり、SDK が代わりに宣言してよいものではない。
//
// セッション: 初回操作時に SIWE (EIP-4361) でサインインし cookie を保持・再利用する。
// 鍵はメモリ内でのみ使用し、どこにも送信しない (署名のみ)。
//
// 編集: OpenPay の PATCH は編集できる項目を全部置き換える (省いた任意の項目は消えるか既定に戻る。payTo を省くと
// サインインしたウォレット、usdc.payTo を省くと JPYC の受取先)。update はその置き換えをそのまま送る (0.11 までと同じ)。
// patch は今の掲載を list で読み、渡した項目だけを替えて全部を送る = 省いた項目 (受取先を含む) は今の値のまま。

import { privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';

const DEFAULT_OPENPAY_ORIGIN = 'https://open-pay.jp';
const SIWE_MESSAGE_TTL_MS = 5 * 60_000;
const DEFAULT_SIWE_CHAIN_ID = 137; // Polygon (OpenPay の常時サポートチェーン)
const DEFAULT_STATEMENT = 'Sign in to OpenPay to manage your x402 listings.';
// 掲載の編集できる項目 (OpenPay の PATCH が置き換える項目と同じ)。
const EDITABLE_FIELDS = ['url', 'description', 'priceJpyc', 'category', 'title', 'trigger', 'docsUrl', 'license', 'payTo', 'usdc'];
const USDC_FIELDS = ['priceUsd', 'payTo', 'serviceName', 'arc'];
// 消せない項目 (OpenPay が必須とする)。patch で null を渡すと送る前に断る。
const REQUIRED_FIELDS = ['url', 'description', 'priceJpyc', 'category'];
const REQUIRED_USDC_FIELDS = ['priceUsd'];

// 素のオブジェクト (JSON の object・{} の literal・Object.create(null)) だけ。Promise や Map は列挙できる項目が無く、
// 渡した変更 (受取先を含む) が黙って落ちるので patch の changes では断る。
function isPlainObject(value) {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// patch の 1 つの値を確かめる。受取先を意図せず動かさないための防御: buildBody は偽の値 (false・'') を送らないので、
// そのまま通すと OpenPay は省いたとみなし、受取先をサインインしたウォレット (usdc.payTo は JPYC の受取先) に戻す。
// 受取先を既定に戻すのは null だけにする。
function checkChangeValue(name, value, { type, required, recipient }) {
  if (value === null) {
    if (required) throw new Error(`${name} cannot be cleared`);
    return;
  }
  if (typeof value !== type) {
    throw new Error(`${name} must be a ${type}${required ? '' : ' or null'}`);
  }
  if (recipient && value === '') {
    throw new Error(`${name} must not be empty; pass null to reset the recipient to its default`);
  }
}

// patch の変更を、最初の通信の前に確かめて写し取る (自分の項目だけ・undefined は除く)。知らない項目は打ち間違いとして
// 断る (黙って何も変えない編集を成功に見せない)。写すので、呼び出し側が通信中に changes を書き換えても送る内容は変わらない。
function snapshotListingChanges(changes) {
  if (!isPlainObject(changes)) throw new Error('changes must be an object');
  const snapshot = {};
  for (const key of Object.keys(changes)) {
    if (!EDITABLE_FIELDS.includes(key)) throw new Error(`unknown listing field: ${key}`);
    const value = changes[key];
    if (value === undefined) continue;
    if (key !== 'usdc') {
      checkChangeValue(key, value, { type: 'string', required: REQUIRED_FIELDS.includes(key), recipient: key === 'payTo' });
      snapshot[key] = value;
      continue;
    }
    if (value === null) {
      snapshot.usdc = null;
      continue;
    }
    if (!isPlainObject(value)) throw new Error('usdc must be an object or null');
    const usdc = {};
    for (const field of Object.keys(value)) {
      if (!USDC_FIELDS.includes(field)) throw new Error(`unknown usdc field: ${field}`);
      const fieldValue = value[field];
      if (fieldValue === undefined) continue;
      checkChangeValue(`usdc.${field}`, fieldValue, {
        type: field === 'arc' ? 'boolean' : 'string',
        required: REQUIRED_USDC_FIELDS.includes(field),
        recipient: field === 'payTo',
      });
      usdc[field] = fieldValue;
    }
    // 中身の無い usdc は「変更なし」(USDC 面の無い掲載に空の usdc を送ると、ほかの項目の編集まで 400 で止まる)。
    if (Object.keys(usdc).length > 0) snapshot.usdc = usdc;
  }
  return snapshot;
}

// patch の変更 (snapshotListingChanges の写し) を今の値に重ねる。書いていない項目 = 今のまま、null = 消す
// (usdc: null は USDC 面を外す)。usdc は 1 段だけ重ねる (priceUsd だけ替えても usdc.payTo は今のまま)。
// 今の値は編集できる項目だけを写す (一覧の id・hidden・paywallSnippet 等を送り返さない)。OpenPay は usdc.payTo を
// 必ず保存するので、payTo だけを替えても USDC の受取先は今のまま (両方を移すなら usdc.payTo も渡す)。
function mergeListing(current, changes) {
  const merged = {};
  for (const key of EDITABLE_FIELDS) {
    const value = current[key];
    if (value === undefined || value === null) continue;
    if (key === 'usdc') {
      if (!isPlainObject(value)) continue;
      const usdc = {};
      for (const field of USDC_FIELDS) {
        if (value[field] !== undefined && value[field] !== null) usdc[field] = value[field];
      }
      merged.usdc = usdc;
      continue;
    }
    merged[key] = value;
  }
  for (const key of EDITABLE_FIELDS) {
    if (!Object.hasOwn(changes, key)) continue;
    const value = changes[key];
    if (value === null) {
      delete merged[key];
      continue;
    }
    if (key === 'usdc') {
      const usdc = { ...(isPlainObject(merged.usdc) ? merged.usdc : {}) };
      for (const field of USDC_FIELDS) {
        if (!Object.hasOwn(value, field)) continue;
        if (value[field] === null) delete usdc[field];
        else usdc[field] = value[field];
      }
      // USDC 面の無い掲載で null だけを渡すと中身が空になる。空の usdc を送るとほかの項目の編集 (受取先を含む) まで
      // 400 で止まるので送らない (priceUsd は消せないので、USDC 面のある掲載では空にならない)。
      if (Object.keys(usdc).length > 0) merged.usdc = usdc;
      else delete merged.usdc;
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function createListingClient({
  privateKey,
  openpayOrigin = DEFAULT_OPENPAY_ORIGIN,
  fetchImpl = globalThis.fetch,
  chainId = DEFAULT_SIWE_CHAIN_ID,
  statement = DEFAULT_STATEMENT,
  now = Date.now,
}) {
  if (typeof privateKey !== 'string' || !privateKey.startsWith('0x')) {
    throw new Error('privateKey (0x...) is required');
  }
  const account = privateKeyToAccount(privateKey);
  const origin = openpayOrigin.replace(/\/+$/, '');
  let cookie = null;

  async function signIn() {
    const nonceResponse = await fetchImpl(`${origin}/api/auth/siwe/nonce`, {
      method: 'POST',
    });
    const nonceBody = await readJson(nonceResponse);
    if (!nonceResponse.ok || typeof nonceBody?.nonce !== 'string') {
      throw new Error(`siwe nonce failed: HTTP ${nonceResponse.status}`);
    }
    const issuedAt = new Date(now());
    const message = createSiweMessage({
      domain: new URL(origin).host,
      address: account.address,
      statement,
      uri: origin,
      version: '1',
      chainId,
      nonce: nonceBody.nonce,
      issuedAt,
      expirationTime: new Date(issuedAt.getTime() + SIWE_MESSAGE_TTL_MS),
    });
    const signature = await account.signMessage({ message });
    const verifyResponse = await fetchImpl(`${origin}/api/auth/siwe/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, signature }),
    });
    if (!verifyResponse.ok) {
      const body = await readJson(verifyResponse);
      throw new Error(`siwe verify failed: ${body?.error ?? `HTTP ${verifyResponse.status}`}`);
    }
    const setCookie = verifyResponse.headers.get('set-cookie') ?? '';
    const sessionCookie = setCookie.split(';')[0];
    if (!sessionCookie.includes('=')) {
      throw new Error('siwe verify returned no session cookie');
    }
    cookie = sessionCookie;
  }

  async function authedFetch(path, init = {}, retried = false) {
    if (cookie === null) await signIn();
    const response = await fetchImpl(`${origin}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), cookie },
    });
    // セッション失効 (401) は一度だけサインインし直して再試行する。
    if (response.status === 401 && !retried) {
      cookie = null;
      return authedFetch(path, init, true);
    }
    return response;
  }

  function buildBody(input) {
    const { url, description, priceJpyc, category, title, trigger, docsUrl, license, payTo, usdc } = input;
    return {
      url,
      description,
      priceJpyc,
      category,
      ...(title ? { title } : {}),
      ...(trigger ? { trigger } : {}),
      ...(docsUrl ? { docsUrl } : {}),
      ...(license ? { license } : {}),
      ...(payTo ? { payTo } : {}),
      ...(usdc ? { usdc } : {}),
    };
  }

  async function expectOk(response, okStatus) {
    const body = await readJson(response);
    if (response.status !== okStatus) {
      throw new Error(
        `openpay listing API failed: HTTP ${response.status} ${body?.error ?? ''}`.trim(),
      );
    }
    return body;
  }

  async function listResources() {
    const response = await authedFetch('/api/facilitator/resources');
    const body = await expectOk(response, 200);
    return body.resources ?? [];
  }

  async function sendPatch(id, input) {
    const response = await authedFetch(
      `/api/facilitator/resources/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildBody(input)),
      },
    );
    return expectOk(response, 200);
  }

  return {
    /** SIWE でサインインする出品者アドレス (checksum)。 */
    address: account.address,

    /**
     * 出品を登録する。attested: true の明示が必須 —
     * 「このリソースを提供・課金する正当な権利があり、402 等の支払いゲートを実装している」
     * という出品者本人の表明で、SDK は代行しない。
     * 戻り値: { resource, paywallSnippet } (usdc 面つきなら dual-rail スニペット)。
     */
    async register(input) {
      if (input?.attested !== true) {
        throw new Error(
          'attested: true is required — you must personally affirm that you have the right ' +
            'to provide and charge for this resource and that it is payment-gated (HTTP 402).',
        );
      }
      const response = await authedFetch('/api/facilitator/resources', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...buildBody(input), attested: true }),
      });
      return expectOk(response, 201);
    },

    /** 自分の出品一覧 (無効化していない掲載・paywallSnippet つき)。 */
    async list() {
      return listResources();
    },

    /**
     * 出品を全部置き換える。省いた任意の項目は消えるか既定に戻る (usdc を省くと USDC 面は外れ、payTo を省くと
     * サインインしたウォレットに戻る)。一部だけ替えるときは patch を使う。
     */
    async update(id, input) {
      return sendPatch(id, input);
    },

    /**
     * 出品の一部だけを替える。今の掲載を list で読み、渡した項目だけを替えて全部を送る。省いた項目 (受取先を含む) は
     * 今の値のまま。null は消すか既定に戻す (payTo はサインインしたウォレット、usdc.payTo は JPYC の受取先、usdc: null は
     * USDC 面を外す)。usdc は項目ごとに重ねる。読んでから送るまでの間の別の編集は、受取先を含めて上書きする。
     * 無効化した掲載や他人の掲載は list に無いので、PATCH を送らずに失敗する。
     */
    async patch(id, changes) {
      const snapshot = snapshotListingChanges(changes);
      const resources = await listResources();
      const current = resources.find((resource) => resource?.id === id);
      if (!current) {
        throw new Error(`listing not found among your active listings: ${id}`);
      }
      return sendPatch(id, mergeListing(current, snapshot));
    },

    /** 出品を無効化する (公開カタログから外す・履歴は残る)。 */
    async deactivate(id) {
      const response = await authedFetch(
        `/api/facilitator/resources/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      );
      await expectOk(response, 200);
      return true;
    },
  };
}
