'use client';

// 出品者 (owner) の状態: 登録フォームの下書き・編集対象・結果/エラー表示と、自分の登録一覧 (SIWE 時のみ・
// wallet 単位の query key)・登録/編集/削除の mutation。成功時は公開カタログと owned の両方を invalidate する。
// X402DiscoveryView が 1 回だけ呼ぶ: 節の並び替えで状態を失わず、wallet 切替・サインアウトでは下書きを破棄する。

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';
import type { OwnedResource, RegisteredResource } from './discoveryTypes';

const EMPTY_FORM = {
  url: '',
  description: '',
  priceJpyc: '',
  category: '',
  payTo: '',
  title: '',
  trigger: '',
  docsUrl: '',
  license: '',
  // dual-rail USDC 面 (NEXT_PUBLIC_ENABLE_X402_DUAL_RAIL 点灯時のみ UI に出る)。
  usdcEnabled: false,
  usdcPriceUsd: '',
  usdcPayTo: '',
  usdcServiceName: '',
  usdcArc: false,
};

type Submission = { wallet: string; form: typeof EMPTY_FORM; editId: string | null; attested: boolean };

export function useDiscoveryOwner(address: string | undefined, isSignedIn: boolean) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [formOpen, setFormOpen] = useState<boolean | null>(null);
  const registrationRef = useRef<HTMLElement>(null);
  const [editId, setEditId] = useState<string | null>(null); // 非 null = 編集中 (PATCH)
  const [created, setCreated] = useState<{
    resource: RegisteredResource;
    paywallSnippet: string;
  } | null>(null);
  // updatedPending = 編集は保存したが、掲載は公開待ち (URL を替えた先のゲートを確かめられなかった・まだ最初の確認の前)。
  const [notice, setNotice] = useState<'updated' | 'updatedPending' | 'deleted' | null>(null);
  // USDC 面つきで登録/更新した直後の「サーバーのゲート貼り替え」リマインダー。
  // 貼り替えるまで実サーバーの 402 は JPYC のみ = USDC では買えない (実運用で発覚した期待違い)。
  const [usdcReminder, setUsdcReminder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorSnippet, setErrorSnippet] = useState('');
  // gate_accept_mismatch のときにサーバーが返す不一致の項目名 (payTo / network / asset / forwarder)。
  const [errorMismatch, setErrorMismatch] = useState('');
  // url_not_canonical のときにサーバーが返す、入れ直せば通る URL の形 (直しようがない書き方では空)。
  const [errorCanonical, setErrorCanonical] = useState('');
  // error を返した送信が編集 (PATCH) だったか。文言を送信の種類で選ぶ (編集の 422 は「掲載は変わっていない・もう一度保存」、
  // 新規登録の 422 は「もう一度登録」)。今の editId ではなく、送信したときの値で持つ。
  const [errorWasEdit, setErrorWasEdit] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // 登録時 1 回きりだったスニペット表示を owner 一覧から再表示するためのトグル。
  const [snippetOpenId, setSnippetOpenId] = useState<string | null>(null);
  // 出品の正当性表明 (新規登録のみ必須・編集では不要)。送信成功でリセット。
  const [attested, setAttested] = useState(false);
  // 旧 wallet の通信完了が現在の下書き・結果表示に波及するのを断つ。
  // 一度離れて同じ wallet に戻った場合も別の操作文脈として扱う。
  const walletScope = useRef({ address, isSignedIn });
  // lock/unlock の一時 disconnect → 自動再接続で下書き・送信結果を失わないため、未接続中は保留する。
  if (address !== undefined && (walletScope.current.address !== address || walletScope.current.isSignedIn !== isSignedIn)) {
    walletScope.current = { address, isSignedIn };
  }
  const scope = walletScope.current;

  const queryClient = useQueryClient();

  // owner の登録一覧 (SIWE 時のみ・編集/削除の対象)。未サインインは enabled:false で取得せず owned は空。
  const ownedQuery = useQuery({
    queryKey: ['x402', 'owned', address],
    enabled: isSignedIn,
    queryFn: async () => {
      const res = await fetch('/api/facilitator/resources', { cache: 'no-store', headers: screenWalletHeaders(address) });
      if (!res.ok) throw new Error(`http_${res.status}`);
      const body = (await res.json()) as { resources?: OwnedResource[] };
      return body.resources ?? [];
    },
    retry: false,
  });

  const owned = ownedQuery.data ?? [];

  const onEdit = useCallback((r: OwnedResource) => {
    setEditId(r.id);
    setForm({
      url: r.url,
      description: r.description,
      priceJpyc: r.priceJpyc,
      category: r.category,
      payTo: r.payTo,
      title: r.title ?? '',
      trigger: r.trigger ?? '',
      docsUrl: r.docsUrl ?? '',
      license: r.license ?? '',
      usdcEnabled: Boolean(r.usdc),
      usdcPriceUsd: r.usdc?.priceUsd ?? '',
      usdcPayTo: r.usdc?.payTo ?? '',
      usdcServiceName: r.usdc?.serviceName ?? '',
      usdcArc: r.usdc?.arc === true,
    });
    setCreated(null);
    setNotice(null);
    setError(null);
    setErrorSnippet('');
    setConfirmDeleteId(null);
    setFormOpen(true);
    registrationRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, []);

  const onCancelEdit = useCallback(() => {
    setFormOpen(null);
    setEditId(null);
    setForm(EMPTY_FORM);
    setError(null);
    setErrorSnippet('');
  }, []);

  // 旧 wallet の編集対象・下書き・正当性表明・完了表示・削除確認を別の session に持ち越さない。
  useEffect(() => {
    onCancelEdit();
    setAttested(false);
    setCreated(null);
    setNotice(null);
    setUsdcReminder(false);
    setConfirmDeleteId(null);
  }, [scope, onCancelEdit]);

  // 登録 (editId 無し → POST) / 編集 (editId 有り → PATCH) を出し分ける。成功後は catalog / owned を
  // invalidate して再取得する (従来の void loadCatalog(); void loadOwned(); の置換)。fetch/parse の
  // 例外・!ok・resource 欠落はいずれも {ok:false} を返し、従来と同じエラー文言 (error コード) を出す。
  // 送る値は、押したときのものを変数で受け取る (送信を待つ間の再描画で、別の本人や消した後の下書きに替わらない)。
  const submitMutation = useMutation({
    mutationFn: async ({ wallet, form, editId, attested }: Submission): Promise<
      | { ok: true; wasEdit: boolean; usdcEnabled: boolean; resource: RegisteredResource; paywallSnippet: string }
      | { ok: false; wasEdit: boolean; error: string; paywallSnippet: string; mismatch: string; canonical: string }
    > => {
      const wasEdit = Boolean(editId);
      const payload = {
        url: form.url,
        description: form.description,
        priceJpyc: form.priceJpyc,
        category: form.category,
        ...(form.payTo ? { payTo: form.payTo } : {}),
        ...(form.title ? { title: form.title } : {}),
        ...(form.trigger ? { trigger: form.trigger } : {}),
        ...(form.docsUrl ? { docsUrl: form.docsUrl } : {}),
        ...(form.license ? { license: form.license } : {}),
        // USDC 面は checkbox ON のときだけ送る (OFF = 編集で面を外す)。UI flag ではなく
        // form 状態で判定 — flag OFF 中の編集でも既存の USDC 面 (prefill) を黙って消さない。
        ...(form.usdcEnabled
          ? {
              usdc: {
                priceUsd: form.usdcPriceUsd.trim(),
                ...(form.usdcPayTo.trim() ? { payTo: form.usdcPayTo.trim() } : {}),
                ...(form.usdcServiceName.trim()
                  ? { serviceName: form.usdcServiceName.trim() }
                  : {}),
                // Arc 同意は true のときだけ送る (OFF = 編集で外す)。
                ...(form.usdcArc ? { arc: true } : {}),
              },
            }
          : {}),
        // 新規登録のみ正当性表明を送る (サーバは POST でのみ必須・編集では無視)。
        ...(editId ? {} : { attested }),
      };
      try {
        const res = editId
          ? await fetch(`/api/facilitator/resources/${editId}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            })
          : await fetch('/api/facilitator/resources', {
              method: 'POST',
              // 押したときの画面の本人。編集・削除は掲載の持ち主を server が確かめる。
              headers: { 'content-type': 'application/json', ...screenWalletHeaders(wallet) },
              body: JSON.stringify(payload),
            });
        const body = (await res.json().catch(() => ({}))) as {
          resource?: RegisteredResource;
          paywallSnippet?: string;
          error?: string;
          mismatch?: string;
          canonical?: string;
        };
        if (!res.ok || !body.resource) {
          return {
            ok: false,
            wasEdit,
            error: body.error ?? 'error',
            paywallSnippet: body.paywallSnippet ?? '',
            mismatch: body.mismatch ?? '',
            canonical: typeof body.canonical === 'string' ? body.canonical : '',
          };
        }
        return {
          ok: true,
          wasEdit,
          usdcEnabled: form.usdcEnabled,
          resource: body.resource,
          paywallSnippet: body.paywallSnippet ?? '',
        };
      } catch {
        return { ok: false, wasEdit, error: 'error', paywallSnippet: '', mismatch: '', canonical: '' };
      }
    },
    onMutate: () => {
      setError(null);
      setErrorSnippet('');
      setErrorMismatch('');
      setErrorCanonical('');
      setNotice(null);
      // 前の登録の完了表示を、次の送信の失敗と並べて残さない (スニペットは一覧から出し直せる)。
      setCreated(null);
      // 完了表示が消えて「自動で開く」条件が外れても、送信中のフォームを閉じない (次の失敗の理由が見えなくなる)。
      setFormOpen(true);
      setUsdcReminder(false);
      return { wallet: walletScope.current };
    },
    onSuccess: (result, _variables, onMutateResult) => {
      // サーバーで成功した変更は切替後も反映する。別 wallet の owned を余分に取得しない。
      if (result.ok) {
        void queryClient.invalidateQueries({ queryKey: ['x402', 'discovery'] });
        void queryClient.invalidateQueries({ queryKey: ['x402', 'owned', onMutateResult.wallet.address] });
      }
      if (onMutateResult.wallet !== walletScope.current) return;
      if (!result.ok) {
        setError(result.error);
        setErrorSnippet(result.paywallSnippet);
        setErrorMismatch(result.mismatch);
        setErrorCanonical(result.canonical);
        setErrorWasEdit(result.wasEdit);
        return;
      }
      // onSuccess の options は再描画で更新されるため、payload と同じ form から取得した値を使う。
      setUsdcReminder(result.usdcEnabled);
      if (result.wasEdit) {
        // 公開待ちの掲載を「更新しました。」だけで済ませない (編集の直後にカタログから消えた理由が伝わらない)。
        setNotice(result.resource.pendingFirstVerification === true ? 'updatedPending' : 'updated');
        setCreated(null);
      } else {
        setCreated({
          resource: result.resource,
          paywallSnippet: result.paywallSnippet,
        });
      }
      // 送信中は入力も別の編集も始められないので、ここで消えるのは送った内容だけ。
      setForm(EMPTY_FORM);
      setEditId(null);
      setAttested(false);
      setFormOpen(null);
    },
  });

  // この画面の本人が送信中 (切り替える前の本人の送信では、今の本人の入力を止めない)。
  // 押したときに state へ入れる: mutation の context は遅れて届くので、押した直後の操作を通してしまう。
  // 送信ごとに新しい object にする (同じ値だと、2 回目の送信で再描画が起きない)。
  const [sent, setSent] = useState<{ scope: typeof scope } | null>(null);
  const formLocked = submitMutation.isPending && sent?.scope === scope;

  const submit = () => {
    if (!address) return;
    setSent({ scope });
    submitMutation.mutate({ wallet: address, form, editId, attested });
  };

  // 無効化 (DELETE)。通信例外も登録/編集と同じエラー表示に流し、確認 UI から再試行できるようにする。
  // 成功後は catalog / owned を invalidate して再取得する。
  const deleteMutation = useMutation({
    mutationFn: async (id: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch(`/api/facilitator/resources/${id}`, { method: 'DELETE' });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          return { ok: false, error: body.error ?? 'error' };
        }
        return { ok: true };
      } catch {
        return { ok: false, error: 'error' };
      }
    },
    onMutate: () => {
      setError(null);
      setErrorSnippet('');
      setNotice(null);
      return { wallet: walletScope.current };
    },
    onSuccess: (result, id, onMutateResult) => {
      // 表示の抑止と一覧の鮮度を分離し、送信元 wallet に戻ったときも削除済みの掲載を残さない。
      if (result.ok) {
        void queryClient.invalidateQueries({ queryKey: ['x402', 'discovery'] });
        void queryClient.invalidateQueries({ queryKey: ['x402', 'owned', onMutateResult.wallet.address] });
      }
      if (onMutateResult.wallet !== walletScope.current) return;
      if (!result.ok) {
        setError(result.error ?? 'error');
        return;
      }
      setConfirmDeleteId(null);
      if (editId === id) onCancelEdit(); // 編集中の掲載を消したらフォームも閉じる
      setNotice('deleted');
    },
  });

  return {
    form, setForm, formOpen, setFormOpen, registrationRef, editId, created, notice, setNotice,
    usdcReminder, error, errorSnippet, errorMismatch, errorCanonical, errorWasEdit, confirmDeleteId, setConfirmDeleteId, snippetOpenId,
    setSnippetOpenId, attested, setAttested, ownedQuery, owned, onEdit, onCancelEdit,
    submitMutation, submit, formLocked, deleteMutation,
  };
}

export type DiscoveryOwner = ReturnType<typeof useDiscoveryOwner>;
