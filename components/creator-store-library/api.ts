// 購入済みライブラリの型と取得。画面 (CreatorStoreLibrary) と、行の中身 (LibraryContent) が使う。

import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';
import type { StoreLicenseProof, StoreLicenseSummary } from '@/lib/licenseUi';

export type LibraryRevision = {
  title: string;
  desc?: string;
  emoji?: string;
  priceJpyc: string;
  contentKind: 'url' | 'text';
  label: 'download' | 'pdf' | 'zip' | 'prompt' | 'api' | 'external';
  purchasedAt: number;
  contentRevision: number;
  payment?: unknown;
};

export type LibraryItem = LibraryRevision & {
  productKind?: 'license';
  tokenChainId?: number;
  nft?: StoreLicenseProof;
  entitled?: boolean | null;
  basis?: 'purchase' | 'holder' | null;
  resourceId: string;
  revisions: LibraryRevision[];
};

export type HeldLicense = {
  resourceId: string;
  title: string;
  license: StoreLicenseSummary;
  nft: StoreLicenseProof;
  entitled: boolean | null;
  basis: 'purchase' | 'holder' | null;
  state: 'ready' | 'provided-ended';
};

type LibraryPage<T> = { ok: true; items: T[]; nextCursor: string | null };

type ReadyContent = {
  ok: true;
  state: 'ready';
  delivery?: { mode: 'ticket'; href: string };
  resourceId: string;
  title: string;
  contentRevision: number;
  intentSalt: string;
  purchasedAt?: number;
  txHash?: string;
  kind: 'url' | 'text';
  value: string;
};

type EndedContent = {
  ok: true;
  state: 'provided-ended';
  resourceId: string;
  title: string;
  contentRevision: number;
  intentSalt: string;
};

// 受取の API は購入日時・購入 intent を持たない。購入の来歴を捏造しない別型にする。
type HeldContent = (Omit<ReadyContent, 'intentSalt' | 'purchasedAt' | 'txHash'> | Omit<EndedContent, 'intentSalt'>) & {
  productKind: 'license';
  basis: 'holder';
};
export type StoreContent = ReadyContent | EndedContent | HeldContent;

export class StoreLibraryRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = 'StoreLibraryRequestError';
  }
}

async function requestStoreJson<T>(url: string, wallet: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', headers: screenWalletHeaders(wallet), signal });
  // Proxy/障害時の非 JSON body が HTTP status を隠す波及だけを断ち、ok:true は必須にする。
  const body = (await response.json().catch(() => null)) as
    | { ok?: boolean; error?: string }
    | null;
  if (!response.ok || body?.ok !== true) {
    throw new StoreLibraryRequestError(
      response.status,
      typeof body?.error === 'string' ? body.error : `http_${response.status}`,
    );
  }
  return body as T;
}

export function fetchPurchases(cursor: string | null, wallet: string): Promise<LibraryPage<LibraryItem>> {
  return requestStoreJson(`/api/store/library${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, wallet);
}

export function fetchHeldLicenses(cursor: string | null, wallet: string): Promise<LibraryPage<HeldLicense>> {
  return requestStoreJson(`/api/store/library?source=holders${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, wallet);
}

export function fetchOwnedContent(resourceId: string, contentRevision: number, wallet: string, signal: AbortSignal): Promise<StoreContent> {
  return requestStoreJson(`/api/store/content/${encodeURIComponent(resourceId)}?revision=${contentRevision}`, wallet, signal);
}

export const isSignedOutError = (error: unknown) => error instanceof StoreLibraryRequestError && error.status === 401;

/** 401 (サインイン中の本人が替わった・切れた) は、やり直さずに画面の本人を取り直す (同じ本人の header では何度送っても通らない)。 */
export function refreshOn401<T>(request: Promise<T>, refreshSession: () => unknown): Promise<T> {
  return request.catch((error: unknown) => {
    if (isSignedOutError(error)) void refreshSession();
    throw error;
  });
}
