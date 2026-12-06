'use client';

// プロフィールの任意のまとまり「SNS」: アイコンで並ぶ SNS の URL (追加・並べ替え・削除)。
// 状態は持たない (下書きと並べ替えは親の HandleProfileBuilder が持つ)。

import { Share2, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { OptionalGroup } from '@/components/OptionalGroup';
import { ReorderableRow } from '@/components/ReorderableRow';
import { SocialIcon } from '@/components/SocialIconLinks';
import { MAX_SOCIAL_LINKS } from '@/lib/handle';
import type { HandleProfileDraft } from '@/hooks/useHandleProfileDraft';
import {
  addButtonClass,
  iconButtonClass,
  inputClass,
  type DraftUpdate,
  type ReorderLabels,
  type RowReorder,
} from './fields';

export function SocialsGroup({
  draft,
  update,
  socialsReorder,
  reorderLabels,
  filledSocials,
  filledLabel,
}: {
  draft: HandleProfileDraft;
  update: DraftUpdate;
  socialsReorder: RowReorder;
  reorderLabels: ReorderLabels;
  filledSocials: number;
  filledLabel: (count: number) => string;
}) {
  const t = useTranslations('HandleProfile');
  return (
    <OptionalGroup icon={Share2} title={t('groupSns')} filled={filledSocials} filledLabel={filledLabel} groupId="handle-group-socials">
      {/* SNS アイコンリンク (URL のみ・アイコンはドメイン自動判定) */}
      <div role="group" aria-labelledby="handle-group-socials">
        <div className="space-y-2">
          {draft.socials.map((s, i) => (
            <ReorderableRow
              key={i}
              {...socialsReorder.rowProps(i, draft.socials.length)}
              labels={reorderLabels}
              touch
            >
              {/* 欄の中の左に、URL から決まるアイコンを重ねる (どの SNS として出るかが欄を見るだけで分かる)。 */}
              <span className="relative min-w-0 flex-1">
                <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate-500">
                  <SocialIcon url={s.trim()} className="h-4 w-4" />
                </span>
                <input
                  type="url"
                  value={s}
                  placeholder="https://x.com/yourname"
                  onChange={(e) => {
                    const next = [...draft.socials];
                    next[i] = e.target.value;
                    update({ socials: next });
                  }}
                  className={`${inputClass} pl-9`}
                />
              </span>
              <button
                type="button"
                onClick={() =>
                  update({ socials: draft.socials.filter((_, j) => j !== i) })
                }
                className={iconButtonClass}
                aria-label={t('removeSocial')}
                title={t('removeSocial')}
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </ReorderableRow>
          ))}
          {draft.socials.length < MAX_SOCIAL_LINKS && (
            <button
              type="button"
              onClick={() => update({ socials: [...draft.socials, ''] })}
              className={addButtonClass}
            >
              ＋ {t('addSocial')}
            </button>
          )}
        </div>
        <p className="text-xs text-slate-500">{t('socialsHint')}</p>
      </div>
    </OptionalGroup>
  );
}
