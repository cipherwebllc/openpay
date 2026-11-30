'use client';

// 「表示をカスタマイズ」の「プロフのアバターを出す (任意)」の欄。@handle を入れると、そのプロフのチップの受取先が
// このリンクの受取先と同じときだけ、チップのページの丸にプロフのアバターを出す (lib/tipHandle.ts の handle=)。
// 状態は持たない (入力は親の設定・確かめは親の useTipHandleCard)。

import { useTranslations } from 'next-intl';
import { Field } from '@/components/Field';
import type { TipHandleCheck } from '@/hooks/useTipHandleCard';
import { TIP_INPUT_CLASS } from './shared';

export function HandleAvatarField({
  value,
  onChange,
  check,
  onRecheck,
  rechecking,
  profileNameToUse,
  onUseProfileName,
}: {
  value: string;
  onChange: (value: string) => void;
  check: TipHandleCheck;
  onRecheck: () => void;
  rechecking: boolean;
  /** 一致したプロフの名前が表示名と違うときだけ渡す (「プロフの名前を使う」を出す)。 */
  profileNameToUse?: string;
  onUseProfileName: () => void;
}) {
  const t = useTranslations('TipEmbedGenerator');
  const status = (() => {
    switch (check.state) {
      case 'idle':
        return null;
      case 'invalid':
        return t('handleAvatarInvalid');
      case 'needReceiver':
        return t('handleAvatarNeedReceiver');
      case 'checking':
        return t('handleAvatarChecking');
      case 'match':
        return check.avatar
          ? t('handleAvatarMatch', { handle: check.handle })
          : t('handleAvatarNoAvatar', { handle: check.handle });
      case 'mismatch':
        return t('handleAvatarMismatch', { handle: check.handle });
      case 'notFound':
        return t('handleAvatarNotFound', { handle: check.handle });
      case 'unavailable':
        return t('handleAvatarUnavailable');
    }
  })();
  const error = check.state === 'invalid';
  // 照会した後の状態だけ、確かめ直しのボタンを出す (照会しない状態で押しても何も起きないため)。
  const canRecheck =
    check.state === 'match' ||
    check.state === 'mismatch' ||
    check.state === 'notFound' ||
    check.state === 'unavailable';

  return (
    <Field label={t('handleAvatarLabel')} htmlFor="tip-handle">
      <div className="flex items-center gap-2">
        <span aria-hidden className="text-base font-semibold text-slate-500 sm:text-sm">
          @
        </span>
        <input
          id="tip-handle"
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t('handleAvatarPlaceholder')}
          maxLength={31}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-describedby="tip-handle-hint tip-handle-status"
          aria-invalid={error || undefined}
          className={`${TIP_INPUT_CLASS} min-w-0 flex-1 font-mono`}
        />
      </div>
      <p id="tip-handle-hint" className="mt-1 text-xs leading-relaxed text-slate-500">
        {t('handleAvatarHint')}
      </p>
      {/* 読み上げる状態は文だけ (ボタンの名前を状態や入力の説明に混ぜない)。live region は空でも置いておく。 */}
      <p
        id="tip-handle-status"
        role="status"
        className={`mt-1 text-xs leading-relaxed empty:hidden ${error ? 'text-red-600' : 'text-slate-600'}`}
      >
        {status}
      </p>
      {canRecheck || profileNameToUse ? (
        <div className="mt-1.5 flex flex-wrap gap-2">
          {canRecheck ? (
            // 確かめ直しの間も disabled にしない (キーボードで押した直後にフォーカスが外れないように)。押しても無視する。
            <button
              type="button"
              onClick={() => {
                if (!rechecking) onRecheck();
              }}
              aria-disabled={rechecking || undefined}
              className="min-h-11 rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 transition hover:border-brand hover:text-brand-dark aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {rechecking ? t('handleAvatarChecking') : t('handleAvatarRecheck')}
            </button>
          ) : null}
          {profileNameToUse ? (
            <button
              type="button"
              onClick={onUseProfileName}
              className="min-h-11 max-w-full break-words rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-left text-xs font-semibold text-slate-700 transition hover:border-brand hover:text-brand-dark"
            >
              {t('handleAvatarUseName', { name: profileNameToUse })}
            </button>
          ) : null}
        </div>
      ) : null}
    </Field>
  );
}
