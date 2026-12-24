'use client';

// @handle 恒久リンクの取得 UI。NEXT_PUBLIC_ENABLE_HANDLES OFF では何も描画しない。
// 親 (HandleProfileBuilder) の枠の中に描画される (枠と見出しは親が提供)。
// SIWE サインイン → 取得済み一覧 (編集/削除) → handle 入力 + 空き確認 →
// 現在のプロフィール設定を publish。親 (HandleProfileBuilder) が純関数で canonical 化した
// payload (config+profile) を受け取る (受取先/方法 未確定なら payload=null)。
// 公開の結果は 1 行で知らせる。開く・コピー・QR・X は「あなたのページ」の先頭 (PageLink・親が描く) に 1 か所だけ。
//
// 編集モードは親が所有 (editingHandle)。「編集」でフォームに prefill + モード開始、
// バナーで対象を明示し、編集中に**別名**で公開すると同内容の複製になることを事前警告する
// (静かに複製が生まれるのが最大の混乱源だったため)。公開/更新は成功メッセージを出す。

import { resolveTipCapability } from '@/lib/url/tip';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { env } from '@/lib/env';
import { useAccount } from 'wagmi';
import { shortAddress } from '@/lib/format';
import { useSiweSession } from '@/hooks/useSiweSession';
import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';
import { SignInGate } from '@/components/SignInGate';
import { useOrigin } from '@/hooks/useOrigin';
import {
  validateHandle,
  normalizeHandle,
  MAX_HANDLES_PER_WALLET,
  type HandleTipConfig,
  type HandleProfile,
} from '@/lib/handle';
import type {
  HandlePublishPayload,
  PublishedHandleSnapshot,
} from '@/lib/handlePublish';
import { MY_HANDLES_ROOT_KEY, fetchMyHandles, myHandlesQueryKey } from '@/lib/handleMine';
import { useModalFocus } from '@/hooks/useModalFocus';

// 削除確認の danger モーダル。他のモーダルと同じ a11y (共通の useModalFocus): 開いたらキャンセルへ
// フォーカス・Tab は背後へ抜けないようトラップ・閉じたら元の要素へ復元・ESC/背景で閉じる。
// window.confirm はブラウザ依存で文言制御もできず、削除という不可逆操作の警告に弱いため。
function ReleaseConfirmModal({
  open,
  handle,
  link,
  title,
  body,
  confirmLabel,
  cancelLabel,
  confirmDisabled,
  onConfirm,
  onClose,
}: {
  open: boolean;
  handle: string;
  link: string;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  confirmDisabled: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // 破壊的操作の確認なので初期フォーカスは安全側 (キャンセル) に置く (開いた直後の Enter 誤打で
  // 解放が確定しないように)。Tab は中だけ・Escape で閉じる・閉じたら「削除」へ戻す (共通の useModalFocus)。
  useModalFocus(dialogRef, { open, onEscape: onClose, initialFocusRef: cancelRef });

  if (!open) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-sm font-semibold text-slate-800">{title}</p>
        <p className="mt-2 text-xs leading-relaxed text-slate-500">{body}</p>
        <p className="mt-2 break-all font-mono text-xs text-slate-500">{link}</p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={confirmDisabled}
            className="rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// 行の操作のボタン (編集・削除・管理の中)。見た目は 36px、押せる範囲は上下に広げて 44px (スマホ)。
const ROW_ACTION =
  "relative inline-flex h-9 shrink-0 items-center justify-center rounded-lg px-3 text-xs transition after:absolute after:inset-x-0 after:-inset-y-1 after:content-['']";
// 文字だけの控えめな操作 (管理・やめる)。押せる高さは 44px。
const QUIET_ACTION = 'inline-flex min-h-11 items-center text-xs font-medium';

type Availability = { available: boolean; reason?: string };
type PublishMutationSnapshot = {
  handle: string;
  payload: HandlePublishPayload;
  expectedUpdatedAt?: number;
  /** 押したときの描画の、親の下書きの番号 (draftRevision.rendered)。届いた結果を今の下書きに当ててよいかを比べる。 */
  draftRevision?: number;
  /** 押された公開の通し番号 (publishSeqRef)。競合の「再読込」が、その後に押された公開を知るために使う。 */
  publishSeq: number;
  /** 押したときの画面の本人 (セッションのアドレス)。server がサインイン中の本人と照合する。 */
  wallet: string | null;
};

class HandlePublishError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = 'HandlePublishError';
  }
}

function isConflictError(error: unknown): boolean {
  return (
    error instanceof HandlePublishError &&
    error.status === 409 &&
    error.code === 'conflict'
  );
}

async function fetchJson(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, json };
}

export function HandleClaimPanel({
  payload,
  onEdit,
  publishBlockedReason,
  editingHandle = null,
  expectedUpdatedAt,
  isDirty = false,
  isClean = false,
  host = 'open-pay.jp',
  onStopEditing,
  onTargetHandleChange,
  onPublished,
  canAutoEdit,
  barSlots = [],
  onImageUploadChange,
  imageUploadBusy = false,
  missingMethods = false,
  draftRevision,
  draftSettled,
  onPublishStart,
  onPublishEnd,
}: {
  payload: HandlePublishPayload | null;
  publishBlockedReason?: string;
  onEdit?: (
    handle: string,
    config: HandleTipConfig,
    profile?: HandleProfile,
    updatedAt?: number,
  ) => void;
  /** 親 (builder) が保持する編集モード。null = 新規取得モード。 */
  editingHandle?: string | null;
  /** 現在編集中 handle の読込/直近保存 baseline。新規取得・別名取得では送らない。 */
  expectedUpdatedAt?: number;
  /** 読込/送信 snapshot と現在の canonical payload が異なる。 */
  isDirty?: boolean;
  /** 編集中の @handle が公開中の内容と同じ (読み込んだ基準があり、変更が無い)。更新するものが無いので公開を押せなくする。 */
  isClean?: boolean;
  /** @handle の欄の前に出すホスト名 (https:// は付けない)。 */
  host?: string;
  /** 公開の対象になる @handle (形式が正しいときだけ・それ以外は null) が変わったら知らせる (親がプレビューに見せる)。 */
  onTargetHandleChange?: (handle: string | null) => void;
  /** 編集をやめる (「管理」から)・編集中の handle を削除したときにも呼ぶ (親の編集モードを解除)。 */
  onStopEditing?: () => void;
  /** 持っている @handle が 1 つだけのとき、そのレコードの編集に確認なしで入ってよいか (親が下書きと比べて、失うものが
   *  無いとき・この端末でその @handle を公開して編集していたときだけ true)。戻ってきた人に空の新規取得画面を見せない。未指定 = 自動では入らない。 */
  canAutoEdit?: (config: HandleTipConfig, profile: HandleProfile | undefined, handle: string) => boolean;
  /** 公開ボタンの帯を描く場所 (スマホの下部バー・PC のプレビュー下)。同じ公開処理をどこからでも押せるように。 */
  barSlots?: ReadonlyArray<HTMLElement | null>;
  /** 公開成功後、mutation 変数の送信 snapshot を親の baseline にする。 */
  onPublished?: (snapshot: PublishedHandleSnapshot) => void;
  /**
   * プロフの画像の欄 (アップロード) を出してよいかを親へ知らせる (持ち主の GET /api/handle の imageUpload・この部品が
   * その GET を読むため)。値はアップロードに付ける本人 (セッションのアドレス)。出さないとき (サインインしていない・別のウォレットの
   * セッションを含む) は null。
   */
  onImageUploadChange?: (wallet: string | null) => void;
  /** 画像をアップロード中 (親の画像の欄)。届く前に公開すると画像が抜けるので、その間は公開を止める。 */
  imageUploadBusy?: boolean;
  /** 受取先は決まっているが、受け取る方法が 1 つも無い (payload が null の理由)。帯の理由を受取先と取り違えない。 */
  missingMethods?: boolean;
  /**
   * 親が下書きを丸ごと入れ替えた回数 (編集に入る・やめる)。rendered = この描画の値 (押したときに持つ)・latest = 最新の値
   * (入れ替えの中で同期に進む)。公開・競合の再読込を押したときの値と、結果が届いたときの最新の値が違えば、その結果を今の
   * 下書きに当てない (入れ替えた後の下書きの編集対象と基準を、別の @handle に戻さない)。未指定 = 比べない。
   */
  draftRevision?: { rendered: number; latest: { readonly current: number } };
  /**
   * 下書きの更新がすべて画面に出ているか (親の下書きの hook の settled)。false の間に押された公開・編集に入る・やめるは受け付けない。
   * 未指定 = 比べない。
   */
  draftSettled?: () => boolean;
  /** 公開を送る直前 (親は送る下書きを別のタブから切り離す)。onPublishEnd と対で呼ぶ。 */
  onPublishStart?: () => void;
  /** 公開の結果が届いた (成功は onPublished の後)。送った後に下書きを入れ替えていたら呼ばない (入れ替えた親が own を決めている)。 */
  onPublishEnd?: () => void;
}) {
  const { isConnected, address } = useAccount();
  const t = useTranslations('HandleClaim');
  const tp = useTranslations('HandleProfile');
  const { isSignedIn, sessionAddress } = useSiweSession();
  const origin = useOrigin();
  const qc = useQueryClient();
  const [input, setInput] = useState('');
  const [debounced, setDebounced] = useState('');
  // 直近の公開結果 (成功メッセージ用)。入力を変えたらクリア。
  const [published, setPublished] = useState<{
    handle: string;
    status: 'created' | 'updated';
  } | null>(null);
  // 削除確認モーダルの対象 handle (null = 閉)。window.confirm を置き換える danger 確認。
  const [releaseTarget, setReleaseTarget] = useState<string | null>(null);
  const config = payload?.config ?? null;
  // 編集中は @handle の入力欄を畳み (公開先は編集中の @handle)、「新しい @handle を取得」で開く。
  const [showNewHandle, setShowNewHandle] = useState(false);

  // 親が編集モードを解除したら入力欄も新規取得モードへ戻す。編集に入ったら入力欄は畳み、公開先 (入力値) を
  // 編集中の @handle に揃える (畳んだ入力欄に別の値が残ったまま公開しない)。
  useEffect(() => {
    setShowNewHandle(false);
    if (editingHandle === null) {
      setInput('');
      setPublished(null);
    } else {
      setInput(editingHandle);
    }
  }, [editingHandle]);

  // env は build 時定数なので hook 後に early-return しても hook 数は不変。
  const validation = useMemo(
    () => validateHandle(input, { allowReserved: normalizeHandle(input) === editingHandle }),
    [input, editingHandle],
  );
  const normalized = validation.ok ? validation.handle : '';
  // 入力の debounce (空き確認の過剰リクエスト抑制)。
  useEffect(() => {
    const id = setTimeout(() => setDebounced(normalized), 350);
    return () => clearTimeout(id);
  }, [normalized]);

  const availability = useQuery({
    queryKey: ['handle-availability', debounced],
    enabled: env.enableHandles && isSignedIn && debounced.length > 0,
    queryFn: async (): Promise<Availability> => {
      const { json } = await fetchJson(`/api/handle/${debounced}`);
      return {
        available: json.available === true,
        reason: typeof json.reason === 'string' ? json.reason : undefined,
      };
    },
  });

  const mine = useQuery({
    // 取得と返り値の形は lib/handleMine.ts に 1 つ (他の画面・トップと同じ cache を共有する)。
    queryKey: myHandlesQueryKey(sessionAddress),
    enabled: env.enableHandles && isSignedIn,
    queryFn: fetchMyHandles,
  });

  // 画像の欄を出すか。cache に残った別のセッションの値を、サインインしていない画面に使わない。今の取得が成功しているときだけ
  // (再取得が 401 などで失敗すると、react-query は前の成功の data も残すので、data だけでは見ない)。
  const imageUploadWallet = isSignedIn && mine.isSuccess && mine.data?.imageUpload === true ? sessionAddress : null;
  // 親へは描画の確定 (layout) で知らせる: effect まで待つと、null を読んだ描画の後に届いた古いアップロードの結果が、まだ
  // 画像の欄のままの親に入る (親は同じ確定の中で欄を外し、操作の番号を進める)。
  useLayoutEffect(() => {
    onImageUploadChange?.(imageUploadWallet);
  }, [onImageUploadChange, imageUploadWallet]);

  const publish = useMutation({
    mutationFn: async (snapshot: PublishMutationSnapshot) => {
      // サーバの寛容な method drop を公開成功へ波及させず、全方法を保存前に検証する。
      if (publishBlockedReason) throw new Error(publishBlockedReason);
      if (snapshot.payload.config.methods.some((m) => !resolveTipCapability(m.token, m.chain).ok)) {
        throw new Error(t('unsupportedMethod'));
      }
      const { ok, status, json } = await fetchJson('/api/handle', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...screenWalletHeaders(snapshot.wallet) },
        body: JSON.stringify({
          handle: snapshot.handle,
          ...snapshot.payload,
          expectedUpdatedAt: snapshot.expectedUpdatedAt,
        }),
      });
      if (!ok) {
        const code = typeof json.error === 'string' ? json.error : `http_${status}`;
        throw new HandlePublishError(status, code);
      }
      if (typeof json.updatedAt !== 'number' || !Number.isFinite(json.updatedAt)) {
        throw new Error('invalid_response');
      }
      return {
        status: json.status === 'created' ? ('created' as const) : ('updated' as const),
        updatedAt: json.updatedAt,
      };
    },
    onSuccess: (json, snapshot) => {
      qc.invalidateQueries({ queryKey: MY_HANDLES_ROOT_KEY });
      qc.invalidateQueries({ queryKey: ['handle-availability'] });
      // 送った後に親が下書きを入れ替えた (公開の途中に編集中の @handle を削除して編集をやめた等) なら、この結果は今の下書きの
      // ものではない。親へ渡すと、入れ替えた後の下書き (別の受取先) のまま編集対象と基準が公開した @handle に戻り、次の
      // 「公開を更新」がその @handle の受取先を書き換える。一覧は上で読み直す。
      if (draftRevision && snapshot.draftRevision !== draftRevision.latest.current) return;
      // 入力は消さず「いま @handle を編集している」状態に遷移する (続けて微調整できる)。
      setPublished({
        handle: snapshot.handle,
        status: json.status,
      });
      onPublished?.({
        handle: snapshot.handle,
        payload: snapshot.payload,
        updatedAt: json.updatedAt,
      });
      onPublishEnd?.();
    },
    onError: async (error, snapshot) => {
      if (!draftRevision || snapshot.draftRevision === draftRevision.latest.current) onPublishEnd?.();
      // 401 (本人が替わった・切れた) でもサインインの状態は取り直さない: 同じ画面の出品フォーム (CreatorStoreSellerPanel) が
      // 外れて、保存していない入力が消える。
      if (!isConflictError(error)) return;
      setPublished(null);
      // editor の baseline は進めず、一覧だけ最新 record へ更新する。ユーザが明示的に
      // 「再読込」を押したときだけ未保存 draft を置換する。
      await mine.refetch();
    },
  });

  const release = useMutation({
    mutationFn: async (handle: string) => {
      const { ok, status, json } = await fetchJson(`/api/handle/${handle}`, {
        method: 'DELETE',
      });
      if (!ok) throw new Error(typeof json.error === 'string' ? json.error : `http_${status}`);
      return json;
    },
    onSuccess: (_json, handle) => {
      qc.invalidateQueries({ queryKey: MY_HANDLES_ROOT_KEY });
      // 解放した handle を空き確認キャッシュからも無効化 (旧 'taken' を残さない)。
      qc.invalidateQueries({ queryKey: ['handle-availability'] });
      // 確認モーダルを閉じる (成功で消す。失敗時は開いたまま再試行できるよう残す)。
      setReleaseTarget(null);
      // 編集中の handle を解放したら編集モードを解除する (onEdit/onStopEditing と対称に)。
      // でないと「@x を編集中」バナー・input・publish ボタンが消えた handle を指し続け、
      // 1 クリックで削除したはずの handle を再作成してしまう。
      if (editingHandle === handle) {
        onStopEditing?.();
      }
    },
  });

  // 下書きの更新 (入れ替え・別のタブの取り込み・保存の完了・入力) が画面に出る前に押された古い画面のボタンか。公開と、下書きを
  // 入れ替える操作は、古い画面からは受け付けない: 公開は画面の下書きを送り、親は state の下書きをこのタブだけのものにして公開の後に
  // 結び付けるので、両者が違うと、送っていない受取先 (前面に戻って取り込んだ別のタブの受取先) のまま公開を更新する。編集に入る・
  // やめるは、入れ替えた後の下書きを前の画面の操作で入れ替え直す (戻した下書きが消える)。画面に出てから押し直せば受け付ける。
  const draftStale = () => !!draftSettled && !draftSettled();

  // 公開の失敗 (競合を含む) は、送ったときの下書きのものだけ出す。別の下書きに入れ替えた後も残すと、競合の「再読込」が
  // 前に送った @handle の内容で今の下書き (未保存の入力) を置き換える。
  const publishErrorShown =
    publish.isError && (!draftRevision || publish.variables?.draftRevision === draftRevision.rendered);

  // 押された公開の通し番号。競合の「再読込」は、競合した公開が最後に押された公開のときだけ一覧で編集に入り直す・編集を
  // 抜ける。その後に次の公開 (別の名前の取得など) が押されていたら何もしない (押す前でも、一覧を待つ間でも)。この関数は
  // 押したときの描画を見ているので、その後の公開を知らない。
  const publishSeqRef = useRef(0);

  const reloadConflictedHandle = async () => {
    const startedRevision = draftRevision?.rendered;
    const conflictedSeq = publish.variables?.publishSeq;
    if (conflictedSeq !== publishSeqRef.current) return;
    const refreshed = await mine.refetch();
    if (!refreshed.isSuccess) return;
    if (publishSeqRef.current !== conflictedSeq) return;
    // 読み直しを待つ間に親が下書きを入れ替えた (別の @handle の編集に入った等) なら、その下書きを競合した @handle の内容で
    // 黙って置き換えない (入れ替えた後の未保存の入力を消さない・届く順で編集対象と下書きをずらさない)。
    if (draftRevision && startedRevision !== draftRevision.latest.current) return;
    const conflictedHandle = publish.variables?.handle;
    const latest = refreshed.data?.handles.find(
      (ownedHandle) => ownedHandle.handle === conflictedHandle,
    );
    if (!latest) {
      // 競合した @handle がもう一覧に無い (別のタブや端末で削除した・サーバは作り直さず競合を返す): 編集を抜ける
      // (この画面で削除したときと同じ)。抜けないと「再読込」を押しても何も変わらず、消えた @handle の編集のまま残る。
      if (conflictedHandle === editingHandle) {
        publish.reset();
        onStopEditing?.();
      }
      return;
    }
    if (!onEdit) return;
    setInput(latest.handle);
    setPublished(null);
    onEdit(
      latest.handle,
      latest.config,
      latest.profile,
      latest.updatedAt,
    );
    publish.reset();
  };

  // 戻ってきた人: この端末がまだ手付かずで、持っている @handle が 1 つだけなら、その編集に入る (セッションごとに
  // 1 回だけ試す・再取得や下書きの変化で何度も走らせない)。2 つ以上なら一覧から選んでもらう。
  const autoEditTried = useRef<string | null>(null);
  useEffect(() => {
    // isSignedIn = セッションと接続中のウォレットが一致 (別のウォレットのセッション・キャッシュから編集に入らない)。
    if (!canAutoEdit || !onEdit || editingHandle !== null || !isSignedIn || !sessionAddress || !mine.isSuccess) return;
    if (autoEditTried.current === sessionAddress) return;
    autoEditTried.current = sessionAddress;
    // 一覧の取得を待つあいだに @handle を打ち始めた人は、新しく取ろうとしている。打った文字を上書きしない。
    if (input.trim() !== '') return;
    const handles = mine.data?.handles ?? [];
    if (handles.length !== 1) return;
    const only = handles[0];
    if (!canAutoEdit(only.config, only.profile, only.handle)) return;
    setInput(only.handle);
    setPublished(null);
    onEdit(only.handle, only.config, only.profile, only.updatedAt);
  }, [canAutoEdit, onEdit, editingHandle, isSignedIn, sessionAddress, mine.isSuccess, mine.data, input]);

  const max = mine.data?.max ?? MAX_HANDLES_PER_WALLET;
  const owned = mine.data?.handles ?? [];
  const ownedNames = owned.map((o) => o.handle);
  const atLimit = owned.length >= max;
  // 上限まで取得済みで、どれも編集していない (新しくは取れない・一覧の「編集」から更新する)。
  const limitOnly = atLimit && editingHandle === null;
  // @handle の入力欄を出すか (新規取得のとき・編集中に「新しい @handle を取得」を押したとき)。上限なら新規は出さない。
  const showHandleInput = editingHandle === null ? !limitOnly : showNewHandle;
  // 欄に打っている @handle を親 (ミニプレビュー) へ知らせる。欄を実際に出しているときだけ (サインインが外れた・
  // 上限で欄を隠した・「やめる」で畳んだ後に、前の候補名を残さない)。
  const typingHandle = isSignedIn && showHandleInput;
  useEffect(() => {
    onTargetHandleChange?.(typingHandle ? normalized || null : null);
  }, [typingHandle, normalized, onTargetHandleChange]);

  if (!env.enableHandles) return null;

  // 取得済みの一覧を出すか。持っているのが編集中の 1 つだけなら出さない (同じ @handle をカードの先頭の
  // リンクと 2 回見せない・削除は「管理」の中)。2 つ以上、または編集していないときは、選ぶために出す。
  const showList = owned.length > 0 && !(owned.length === 1 && owned[0].handle === editingHandle);
  // 公開 (取得/更新) を押せるか。
  const publishDisabled =
    !isSignedIn ||
    !!publishBlockedReason ||
    !config || // 受取先/方法 未確定では取得/更新できない
    !validation.ok ||
    publish.isPending ||
    // 画像のアップロード中 (届く前に公開すると、その画像が公開に入らない)。公開は帯のボタンだけ (form・Enter の送信は無い)。
    imageUploadBusy ||
    // 編集中の @handle が公開中の内容のまま (更新するものが無い)。別名を入れたとき (複製) は押せる。
    (isClean && normalized === editingHandle) ||
    // 他人が使用中なら不可。自分が所有する handle の更新は許可する。
    (availability.data?.available === false && !ownedNames.includes(normalized)) ||
    (atLimit && !ownedNames.includes(normalized));
  // 公開のボタンは帯 (スマホの画面下・PC のプレビューの下) の 1 つだけ。モバイル注文の帯と同じ「公開する / 公開を更新」。
  const barLabel = publish.isPending
    ? t('claiming')
    : ownedNames.includes(normalized)
      ? t('barUpdate')
      : t('barPublish');
  const onPublishClick = () => {
    if (!normalized || !payload || draftStale()) return;
    publishSeqRef.current += 1;
    onPublishStart?.();
    publish.mutate({
      handle: normalized,
      payload,
      expectedUpdatedAt: normalized === editingHandle ? expectedUpdatedAt : undefined,
      draftRevision: draftRevision?.rendered,
      publishSeq: publishSeqRef.current,
      wallet: sessionAddress,
    });
  };
  // 帯の左: 押せない理由を 1 行 (サインイン / 受取先 / @handle)、押せるときは対象の @handle と状態。
  const barReason = !isSignedIn
    ? t('barReasonSignIn')
    : limitOnly
      ? t('barReasonPick')
      : !config
      ? missingMethods
        ? tp('atLeastOneMethod')
        : t('barReasonReceiver')
      : !validation.ok
        ? t('barReasonHandle')
        : imageUploadBusy
          ? t('barReasonImageBusy')
          : null;
  const barStatus = editingHandle && normalized === editingHandle
    ? isDirty
      ? t('unpublishedChanges')
      : t('barStatusLive')
    : ownedNames.includes(normalized)
      ? t('barStatusLive')
      : t('barStatusNew');
  const bar = (
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        {publishErrorShown && !publish.isPending ? (
          // 帯から押して失敗したとき、理由 (競合・取得失敗) は「あなたのページ」のカードに出す。帯は気づける 1 行だけ。
          <p role="alert" className="line-clamp-2 text-sm font-medium text-red-600">{t('barError')}</p>
        ) : barReason ? (
          <p className="truncate text-sm font-medium text-slate-500">{barReason}</p>
        ) : (
          <>
            <p className="truncate text-[11px] text-slate-500">@{normalized}</p>
            <p className="truncate text-sm font-semibold text-slate-900">{barStatus}</p>
          </>
        )}
      </div>
      <button
        type="button"
        onClick={onPublishClick}
        disabled={publishDisabled}
        className="inline-flex shrink-0 items-center justify-center rounded-xl bg-brand px-5 py-3 text-base font-bold text-white transition-transform hover:bg-brand-dark active:scale-[0.98] disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400"
      >
        {barLabel}
      </button>
    </div>
  );

  return (
    <div>
      {/* 何のための @handle かの説明は、まだ 1 つも持っていない人にだけ。 */}
      {owned.length === 0 && <p className="text-xs text-slate-500">{t('description')}</p>}

      {!isSignedIn ? (
        // サインインは config の有無に関わらず出す (既存 handle の編集/削除を受取先未設定でも到達可能に)。
        <SignInGate
          className="mt-3"
          statement={t('signInStatement')}
          cta={t('signInButton')}
          // どのウォレットで取得するかを見せる (接続済みのときだけ)。
          prompt={isConnected && address ? t('statusConnected', { address: shortAddress(address) }) : undefined}
        />
      ) : null}
      {/* 編集中にサインインが外れても、編集をやめて元の下書きへ戻れるようにする (「管理」はサインイン中だけ出る)。 */}
      {!isSignedIn && editingHandle !== null && onStopEditing ? (
        <button
          type="button"
          onClick={() => {
            if (!draftStale()) onStopEditing();
          }}
          // 公開の応答を待つ間は押せない (遅れて届いた成功が編集に戻すと、退避した下書きはもう使い切っている)。
          disabled={publish.isPending}
          className={`${QUIET_ACTION} mt-1 text-slate-500 underline underline-offset-2 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-50`}
        >
          {t('stopEditing')}
        </button>
      ) : null}
      {!isSignedIn ? null : (
        <div className={`${owned.length === 0 ? 'mt-3 ' : ''}space-y-3`}>
          {/* 一覧の読み込み失敗は隠さない (KV 障害を「0件」と誤認させない)。 */}
          {mine.isError && (
            <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
              <span>{t('mineError')}</span>{' '}
              <button
                type="button"
                onClick={() => void mine.refetch()}
                className="font-semibold underline hover:text-red-900"
              >
                {t('retry')}
              </button>
            </div>
          )}
          {/* 公開の結果を 1 行で (無言で入力が消えるのは「何が起きたか」不明だった)。共有の操作はカードの先頭にある。 */}
          {published && !publish.isPending && (
            <p role="status" className="flex items-start gap-1.5 text-xs font-medium text-emerald-700">
              <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>
                {published.status === 'created'
                  ? t('publishedCreated', { handle: published.handle })
                  : t('publishedUpdated', { handle: published.handle })}
              </span>
            </p>
          )}
          {/* 取得済み handle 一覧 (2回目以降は編集が主動線なので先頭に置く) */}
          {showList && (
            <div>
              <h4 className="mb-2 text-xs font-semibold text-slate-500">
                {t('yourHandles', { count: owned.length, max })}
              </h4>
              <ul className="space-y-2">
                {owned.map((o) => {
                  const h = o.handle;
                  const isEditing = editingHandle === h;
                  return (
                    <li
                      key={h}
                      className={`flex items-center gap-1.5 rounded-xl py-1.5 pl-3 pr-1.5 ${
                        isEditing
                          ? 'bg-emerald-50 ring-1 ring-emerald-200'
                          : 'bg-slate-50'
                      }`}
                    >
                      {/* ハンドル名のみ (URL 全文は詰まって読めないため出さない — 開く/コピー/QR はカードの先頭)。 */}
                      <p className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="break-all text-sm font-semibold text-slate-800">@{h}</span>
                        {isEditing && (
                          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
                            {t('editingBadge')}
                          </span>
                        )}
                      </p>
                      {/* 編集中の @handle には「編集」を出さない (もう編集している)。 */}
                      {onEdit && !isEditing && (
                        <button
                          type="button"
                          // 公開の途中は別の @handle の編集に入らない (「編集をやめる」と同じ・結果が届く前に下書きを入れ替えない)。
                          disabled={publish.isPending}
                          onClick={() => {
                            if (draftStale()) return;
                            // 入力欄を編集対象 handle に合わせる (update が正しい handle を
                            // 狙うため)。同時に親へ config/profile の prefill を通知。
                            setInput(o.handle);
                            setPublished(null);
                            onEdit(o.handle, o.config, o.profile, o.updatedAt);
                          }}
                          className={`${ROW_ACTION} border border-slate-200 bg-white font-semibold text-slate-700 hover:border-brand hover:text-brand disabled:cursor-not-allowed disabled:opacity-50`}
                        >
                          {t('edit')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setReleaseTarget(h)}
                        className={`${ROW_ACTION} font-medium text-slate-500 hover:text-red-600`}
                      >
                        {t('delete')}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {/* 解放失敗を無言で握りつぶさない (リンクが生きているのに消えたと誤認させない)。 */}
          {release.isError && (
            <p className="text-xs text-red-600">
              {t('releaseError', { error: (release.error as Error).message })}
            </p>
          )}

          {/* 取得/更新フォーム */}
          <div className={showList && (showHandleInput || editingHandle !== null) ? 'border-t border-slate-100 pt-3' : ''}>
            {showHandleInput ? (
              <>
                {/* 編集中に開いた欄は、一覧が空になっても (ほかのタブで削除した等)「やめる」で戻れるように見出しを出す。 */}
                {(owned.length > 0 || editingHandle !== null) && (
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <h4 id="handle-claim-new-heading" className="text-xs font-semibold text-slate-500">
                      {t('newHandleTitle')}
                    </h4>
                    {editingHandle && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowNewHandle(false);
                          setInput(editingHandle);
                          setPublished(null);
                        }}
                        className={`${QUIET_ACTION} text-slate-500 hover:text-slate-700`}
                      >
                        {t('newHandleCancel')}
                      </button>
                    )}
                  </div>
                )}
              {/* 受取先/方法 未確定なら取得は不可 (理由は公開ボタンの横に 1 行出る)。サインイン + 取得済み一覧の編集は可能。 */}
              {/* ホスト名と欄を 1 つの枠にする (何が自分のリンクになるかが 1 目で分かる・https:// は付けない)。 */}
              <div className="flex h-11 items-center rounded-lg border border-slate-300 bg-white focus-within:border-brand">
                <span aria-hidden className="shrink-0 select-none pl-3 text-base text-slate-500 sm:text-sm">{host}/@</span>
                <input
                  type="text"
                  value={input}
                  onChange={(e) => {
                    setInput(e.target.value);
                    setPublished(null);
                  }}
                  placeholder={t('handlePlaceholder')}
                  maxLength={30}
                  // 見出し (「新しい @handle を取得」) が出ているときは、その見える言葉を欄の名前にする。
                  {...(owned.length > 0 || editingHandle !== null
                    ? { 'aria-labelledby': 'handle-claim-new-heading' }
                    : { 'aria-label': t('title') })}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="h-full min-w-0 flex-1 rounded-r-lg bg-transparent pr-3 text-base placeholder:text-slate-400 focus:outline-none sm:text-sm"
                />
              </div>
              <p className="mt-1 text-xs text-slate-500">{t('formatHint')}</p>
              {/* 入力検証 + 空き状態 */}
              {input.length > 0 && !validation.ok && (
                <p className="mt-1 text-xs text-red-600">
                  {validation.reason === 'reserved' ? t('reservedWord') : t('invalidFormat')}
                </p>
              )}
              {/* 自分が既に所有する handle は「使用済み」を出さない (更新フロー)。
                  KV 障害 (reason:'unavailable') は「使用済み」と偽らず「確認できない」と正直に出す。 */}
              {validation.ok &&
                debounced === normalized &&
                !ownedNames.includes(normalized) && (
                  <p className="mt-1 text-xs font-medium" aria-live="polite">
                    {availability.isFetching ? (
                      <span className="font-normal text-slate-500">{t('checking')}</span>
                    ) : availability.data?.available ? (
                      <span className="inline-flex items-center gap-1 text-emerald-700">
                        <Check className="h-3.5 w-3.5" aria-hidden />
                        {t('available')}
                      </span>
                    ) : availability.data?.reason === 'unavailable' ||
                      availability.isError ? (
                      <span className="text-amber-700">{t('availabilityUnknown')}</span>
                    ) : availability.data ? (
                      <span className="text-red-600">{t('taken')}</span>
                    ) : null}
                  </p>
                )}
              {/* 編集中に別名を入れた場合: 同内容の複製になることを事前警告。 */}
              {editingHandle &&
                validation.ok &&
                normalized !== editingHandle && (
                  <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">
                    {t('copyAsNewHint', { editing: editingHandle, name: normalized })}
                  </p>
                )}
              </>
            ) : editingHandle !== null ? (
              // 編集中の @handle の管理 (新しい @handle・編集をやめる・削除)。たまにしか使わないので畳む
              // (公開中のページのカードで、削除がいちばん目立つ操作にならないように)。
              <details className="group/manage -mb-3">
                <summary className={`${QUIET_ACTION} w-fit cursor-pointer list-none gap-1 text-slate-500 hover:text-slate-700 [&::-webkit-details-marker]:hidden`}>
                  {t('manage')}
                  <ChevronDown className="h-3.5 w-3.5 transition-transform group-open/manage:rotate-180" aria-hidden />
                </summary>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {!atLimit && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowNewHandle(true);
                        setInput('');
                        setPublished(null);
                      }}
                      className={`${ROW_ACTION} border border-slate-200 bg-white font-semibold text-slate-700 hover:border-brand hover:text-brand`}
                    >
                      {t('newHandleTitle')}
                    </button>
                  )}
                  {onStopEditing && (
                    <button
                      type="button"
                      onClick={() => {
                        if (!draftStale()) onStopEditing();
                      }}
                      disabled={publish.isPending}
                      className={`${ROW_ACTION} border border-slate-200 bg-white font-semibold text-slate-700 hover:border-brand hover:text-brand disabled:cursor-not-allowed disabled:opacity-50`}
                    >
                      {t('stopEditing')}
                    </button>
                  )}
                  {/* 一覧を出していないとき (持っているのが編集中の 1 つだけ) は、削除をここに置く。 */}
                  {!showList && (
                    <button
                      type="button"
                      onClick={() => setReleaseTarget(editingHandle)}
                      className={`${ROW_ACTION} font-medium text-slate-500 hover:text-red-600`}
                    >
                      {t('delete')}
                    </button>
                  )}
                </div>
              </details>
            ) : null}
            {limitOnly ? (
              <p className="text-xs text-slate-600">{t('limitReachedPick', { max })}</p>
            ) : null}
            {publishBlockedReason && (
              <p role="alert" className="mt-2 text-xs text-red-600">{publishBlockedReason}</p>
            )}
            {publishErrorShown && (
              isConflictError(publish.error) ? (
                <div className="mt-2 text-xs text-red-600">
                  <span>{t('conflictError')}</span>{' '}
                  {onEdit && (
                    <button
                      type="button"
                      onClick={() => void reloadConflictedHandle()}
                      className="font-semibold underline hover:text-red-800"
                    >
                      {t('reload')}
                    </button>
                  )}
                </div>
              ) : (
                <p className="mt-2 text-xs text-red-600">
                  {publish.error instanceof HandlePublishError &&
                  publish.error.code === 'audius resolve failed'
                    ? t('audiusResolveError')
                    : t('claimError', {
                        error: (publish.error as Error).message,
                      })}
                </p>
              )
            )}
          </div>
        </div>
      )}

      {/* 公開ボタンの帯 (スマホの下部バー・PC のプレビュー下)。同じ条件・同じ公開処理。 */}
      {barSlots.map((slot, i) => (slot ? <span key={i} hidden>{createPortal(bar, slot)}</span> : null))}

      {/* 削除 (解放) 確認モーダル。不可逆操作なので window.confirm でなく danger ダイアログで明示。 */}
      <ReleaseConfirmModal
        open={releaseTarget !== null}
        handle={releaseTarget ?? ''}
        link={
          releaseTarget
            ? origin
              ? `${origin}/@${releaseTarget}`
              : `open-pay.jp/@${releaseTarget}`
            : ''
        }
        title={t('releaseModalTitle', { handle: releaseTarget ?? '' })}
        body={t('releaseModalBody', { handle: releaseTarget ?? '' })}
        confirmLabel={t('releaseModalConfirm')}
        cancelLabel={t('releaseModalCancel')}
        confirmDisabled={release.isPending}
        onConfirm={() => releaseTarget && release.mutate(releaseTarget)}
        onClose={() => setReleaseTarget(null)}
      />
    </div>
  );
}
