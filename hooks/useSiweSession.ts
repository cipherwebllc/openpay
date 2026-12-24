'use client';

// SIWE ログインの client hook。接続中の wallet で nonce を取得 → EIP-4361 message を
// 署名 → /verify でセッション cookie を確立する。現在のセッションは /me を React Query で
// 保持し、サインイン/アウト後に invalidate して再取得する。
//
// wallet 切替検知: セッションのアドレスと現在接続中アドレスが食い違う (mismatch) 場合、
// 呼出側 (WalletBadge) は「再ログイン」を促す。

import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAccount, useSignMessage } from 'wagmi';
import { createSiweMessage } from 'viem/siwe';
import type { Address } from 'viem';

const ME_KEY = ['siwe', 'me'] as const;
// nonce TTL (server: 10分) に合わせ message の有効期限も 10 分にする。
const MESSAGE_TTL_MS = 10 * 60_000;
// 認証状態が変わったら freee/entitlement/pro/csvpass/tip-messages のキャッシュも破棄する。
// これらは wallet 固有なので別 wallet へのログイン/ログアウト後に旧 wallet の
// status/mapping/inbox を再利用させない。
const AUTH_DEPENDENT_KEYS = [
  ['siwe', 'me'],
  ['freee'],
  ['entitlement'],
  ['pro'],
  ['csvpass'],
  ['tip-messages'],
] as const;

type MeResponse = {
  ok: boolean;
  address: Address | null;
  imageUpload?: boolean;
  imageUploadSignIn?: boolean;
  imageUploadOpen?: boolean;
};

/** /me の cache の値。画像の 3 つは server が true のときだけ送る (欠けていれば false)。 */
type MeData = { address: Address | null; imageUpload: boolean; imageUploadSignIn: boolean; imageUploadOpen: boolean };

async function fetchMe(): Promise<MeData> {
  const res = await fetch('/api/auth/siwe/me', { cache: 'no-store' });
  if (!res.ok) throw new Error(`siwe_me_http_${res.status}`);
  const json = (await res.json()) as MeResponse;
  return {
    address: json.address ?? null,
    imageUpload: json.imageUpload === true,
    imageUploadSignIn: json.imageUploadSignIn === true,
    imageUploadOpen: json.imageUploadOpen === true,
  };
}

async function postJson(url: string, body?: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

export function useSiweSession() {
  const { address, chainId, status: accountStatus } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const qc = useQueryClient();
  const refreshSession = useCallback(() => qc.invalidateQueries({ queryKey: ME_KEY }), [qc]);

  const me = useQuery({
    queryKey: ME_KEY,
    queryFn: fetchMe,
    staleTime: 60_000,
    retry: 1,
  });

  const invalidateAuthScoped = (signedOut: boolean) => {
    for (const key of AUTH_DEPENDENT_KEYS) {
      // 応援メッセージは、サインアウトの直後に取り直しても 401 になるだけなので、失効の印だけを付け、次にサインインしたときに取り直す。
      void qc.invalidateQueries({ queryKey: key, ...(signedOut && key[0] === 'tip-messages' ? { refetchType: 'none' as const } : {}) });
    }
  };

  const signIn = useMutation({
    // statement は wallet の署名プロンプトに表示される文言 (呼出側で i18n を渡す)。
    mutationFn: async (statement: string) => {
      if (!address || !chainId) throw new Error('wallet_not_connected');
      const nonceRes = await postJson('/api/auth/siwe/nonce');
      if (!nonceRes.ok) throw new Error('nonce_failed');
      const { nonce } = (await nonceRes.json()) as { nonce: string };
      const issuedAt = new Date();
      const message = createSiweMessage({
        domain: window.location.host,
        address,
        statement,
        uri: window.location.origin,
        version: '1',
        chainId,
        nonce,
        issuedAt,
        expirationTime: new Date(issuedAt.getTime() + MESSAGE_TTL_MS),
      });
      const signature = await signMessageAsync({ message });
      const verifyRes = await postJson('/api/auth/siwe/verify', { message, signature });
      if (!verifyRes.ok) {
        const err = (await verifyRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error ?? 'verify_failed');
      }
    },
    onSuccess: () => invalidateAuthScoped(false),
  });

  const signOut = useMutation({
    mutationFn: async () => {
      const res = await postJson('/api/auth/siwe/logout');
      // 失効の失敗を成功扱いにして、セッションが残った端末を安全だと誤認させない。
      if (!res.ok) throw new Error(`siwe_logout_http_${res.status}`);
    },
    onSuccess: async () => {
      // 失効したことは確かなので、先に未サインインにする (続く /me の取り直しに失敗しても、本人だけの内容を出し続けない)。
      // 送ってある応援メッセージの取得も取り消す (同じ本人でサインインし直した後に、その 401 が届いて失敗と出さない)。
      await Promise.all([qc.cancelQueries({ queryKey: ME_KEY }), qc.cancelQueries({ queryKey: ['tip-messages'] })]);
      qc.setQueryData<MeData>(ME_KEY, (old) => old && { ...old, address: null, imageUpload: false });
      invalidateAuthScoped(true);
    },
  });

  const sessionAddress = me.data?.address ?? null;
  const sameAddress =
    !!sessionAddress &&
    !!address &&
    sessionAddress.toLowerCase() === address.toLowerCase();

  // サインインの判定 (isSignedIn) がどこまで決まったか。isSignedIn は /me の取得とウォレットの復元が
  // 終わるまで false なので、false だけでは「未サインイン」と「まだ決まっていない」を区別できない。
  //  - resolving: 決まる途中。  - failed: /me を取れなかった (セッションの有無が分からない)。
  //  - settled: 決まった。セッションが無ければウォレットの状態によらず未サインインで決まり。
  // 2 つの見方を返す:
  //  - signInLastKnown: 最後に取れた /me (cache) で見た判定。/me を取り直している間・取り直しに失敗した
  //    後も、前に取れた結果があればそれで決まりとする。画面の表示に使う (取り直しのたびに表示を変えない)。
  //  - signInCheck: いまの取得まで含めた判定。cache に前の結果があっても、/me の取得が終わっていなければ
  //    resolving、最後の取得が失敗なら failed。前回の「セッションなし」の cache を信じてはいけない処理
  //    (店員用リンクのトークンの保存) の判定に使う。「終わっていない」は fetchStatus で見る: 通信断で
  //    取得が一時停止 (paused) の間は isFetching も isError も false なので、isFetching だけでは cache の
  //    判定に戻ってしまう。
  const walletRestoring = accountStatus === 'connecting' || accountStatus === 'reconnecting';
  type SignInCheck = 'resolving' | 'failed' | 'settled';
  const signInLastKnown: SignInCheck =
    me.data === undefined
      ? me.isError
        ? 'failed'
        : 'resolving'
      : sessionAddress && !sameAddress && walletRestoring
        ? 'resolving' // セッションはあるがウォレットの接続 / 復元の途中 (終わると isSignedIn が true になりうる)
        : 'settled';
  const signInCheck: SignInCheck =
    me.fetchStatus !== 'idle' ? 'resolving' : me.isError ? 'failed' : signInLastKnown;

  return {
    sessionAddress,
    /** セッションが現在接続中の wallet と一致してログイン済か。 */
    isSignedIn: sameAddress,
    /**
     * isSignedIn の判定がどこまで決まったか・いまの取得まで含めた見方 (上のコメント)。「未サインインが確定」=
     * !isSignedIn かつ 'settled'。サインイン中かもしれない間にしてはいけない処理の判定に使う。
     */
    signInCheck,
    /** 同じ判定の、最後に取れた /me で見た見方 (上のコメント)。画面の表示に使う。 */
    signInLastKnown,
    /**
     * サインイン済みの本人が画像のアップロード・一覧・削除を使えるか (/me の imageUpload)。今の取得が成功していて、
     * セッションが接続中の wallet と一致しているときだけ true (取り直しの失敗中・別の wallet に切り替えた後は、前の true を使わない)。
     */
    imageUpload: sameAddress && me.isSuccess && me.data.imageUpload,
    /** サインインすると画像の機能を使えるかもしれない (/me の imageUploadSignIn・ヘッダのサインインの導線 = 掟 7)。 */
    imageUploadSignIn: me.isSuccess && me.data.imageUploadSignIn,
    /**
     * サインインすれば誰でも画像をアップロードできる段階か (/me の imageUploadOpen・段階 all)。レジの商品・モバイル注文の店の
     * 「サインインすると画像をアップロードできます」の 1 行に使う (admin の段階では運営者でない人にできないことを言わない)。
     */
    imageUploadOpen: me.isSuccess && me.data.imageUploadOpen,
    /**
     * /me を取り直す (画面の API が 401 session_mismatch・403 などで「本人が替わった・権限が無くなった」と分かったとき)。
     * 結果は sessionAddress・isSignedIn・imageUpload に反映される。
     */
    refreshSession,
    /** セッションは在るが接続中 wallet と別アドレス (要再ログイン)。 */
    mismatch: !!sessionAddress && !!address && !sameAddress,
    isLoading: me.isLoading,
    signIn: (statement: string) => signIn.mutateAsync(statement),
    isSigningIn: signIn.isPending,
    signInError: signIn.error as Error | null,
    signOut: () => signOut.mutateAsync(),
    isSigningOut: signOut.isPending,
    signOutError: signOut.error as Error | null,
  };
}
