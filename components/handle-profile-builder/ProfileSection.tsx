'use client';

// 「プロフィール」のカード: 表示名・ひとこと・アバターは常に出し、見た目・SNS・リンク・高度な設定は任意なので
// 畳む (各まとまりは同じフォルダの *Group)。状態は持たない — 下書きとその更新、並べ替え、検証の結果は
// 親の HandleProfileBuilder が持ち、ここは入れた数の集計と各まとまりへの受け渡しだけを行う。

import { UserRound } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { ImageField } from '@/components/ImageField';
import { SectionCard } from '@/components/SectionCard';
import { nextImageOperation } from '@/hooks/useImageUpload';
import { MAX_AVATAR_URL_LEN, MAX_BIO_LEN } from '@/lib/handle';
import { IMAGE_MAX_EDGE } from '@/lib/images/purpose';
import { DEFAULT_PROFILE_DRAFT, type HandleProfileDraft } from '@/hooks/useHandleProfileDraft';
import { AdvancedGroup } from './AdvancedGroup';
import { Field, inputClass, textareaClass, type DraftUpdate, type RowReorder } from './fields';
import type { ProfileImageUploads } from './imageUploads';
import { LinksGroup } from './LinksGroup';
import { LookGroup } from './LookGroup';
import { SocialsGroup } from './SocialsGroup';

export function ProfileSection({
  draft,
  update,
  colorValid,
  pickerAccent,
  socialsReorder,
  linksReorder,
  hasInsecure,
  invalidThanksUrl,
  callbackUrlError,
  images,
}: {
  draft: HandleProfileDraft;
  update: DraftUpdate;
  colorValid: boolean;
  pickerAccent: string;
  socialsReorder: RowReorder;
  linksReorder: RowReorder;
  hasInsecure: boolean;
  invalidThanksUrl: boolean;
  callbackUrlError: string | undefined;
  /** 画像の欄 (アップロード) の状態。enabled が false なら今の URL の欄のまま。 */
  images: ProfileImageUploads;
}) {
  const t = useTranslations('HandleProfile');
  const tImage = useTranslations('ImageField');

  // 任意のまとまりに入っている項目の数 (見出しの右に出す)。見た目は既定から変えたものを数える。
  const filledLook = [
    draft.theme !== DEFAULT_PROFILE_DRAFT.theme,
    draft.color !== DEFAULT_PROFILE_DRAFT.color,
    draft.font !== DEFAULT_PROFILE_DRAFT.font,
    draft.cover.trim() !== '',
  ].filter(Boolean).length;
  const filledSocials = draft.socials.filter((v) => v.trim()).length;
  const filledLinks = draft.links.filter((l) => l.kind !== 'heading' && l.url.trim()).length;
  const filledAdvanced = [draft.message, draft.thanks, draft.thanksUrl].filter((v) => v?.trim()).length;
  const filledLabel = (count: number) => t('optionalFilled', { count });

  // 並べ替えハンドル/▲▼ の i18n ラベル (socials/links 共通・既存キーを流用)。
  const reorderLabels = {
    dragToReorder: t('dragToReorder'),
    moveUp: t('moveUp'),
    moveDown: t('moveDown'),
  };

  return (
    <SectionCard title={t('stepProfileTitle')} headingId="handle-profile-heading" icon={UserRound}>
      <div className="space-y-4">
        <Field label={t('nameLabel')}>
          <input
            type="text"
            value={draft.name}
            maxLength={60}
            onChange={(e) => update({ name: e.target.value })}
            className={inputClass}
          />
        </Field>
        <Field
          label={t('bioLabel')}
          hint={`${draft.bio.trim().length}/${MAX_BIO_LEN}`}
        >
          <textarea
            value={draft.bio}
            maxLength={MAX_BIO_LEN}
            rows={2}
            onChange={(e) => update({ bio: e.target.value })}
            className={textareaClass}
          />
        </Field>
        {images.enabled ? (
          // 画像の欄。下書きが丸ごと入れ替わったら作り直す (前の下書きに向けたアップロードの応答を入れない)。
          <ImageField
            key={images.session}
            wallet={images.wallet}
            id="handle-profile-avatar"
            label={t('avatarImageLabel')}
            urlLabel={t('avatarLabel')}
            value={draft.avatar}
            onChange={(avatar) => update({ avatar })}
            purpose="avatar"
            onBusyChange={images.avatar.onBusyChange}
            operation={images.avatar.operation}
            urlMaxLength={MAX_AVATAR_URL_LEN}
            hint={
              <p className="text-xs leading-relaxed text-slate-500">
                {t('avatarImageHint')} {tImage('hint', { max: IMAGE_MAX_EDGE.avatar })}
              </p>
            }
            urlHint={<p className="mt-1 text-xs text-slate-500">{t('avatarHint')}</p>}
            previewClassName="h-20 w-20 rounded-full"
          />
        ) : (
        // images.enabled が false の画面は今のまま (DOM は変えない)。手入力はアバターの操作の番号を進める (画像の欄から
        // URL の欄へ切り替わる前に始まったアップロードの結果で、手で入れた値を上書きしない)。
        <Field label={t('avatarLabel')} hint={t('avatarHint')}>
          <input
            type="url"
            value={draft.avatar}
            placeholder="https://"
            onChange={(e) => {
              nextImageOperation(images.avatar.operation);
              update({ avatar: e.target.value });
            }}
            className={inputClass}
          />
        </Field>
        )}
        <LookGroup
          draft={draft}
          update={update}
          colorValid={colorValid}
          pickerAccent={pickerAccent}
          filledLook={filledLook}
          filledLabel={filledLabel}
          images={images}
        />
        <SocialsGroup
          draft={draft}
          update={update}
          socialsReorder={socialsReorder}
          reorderLabels={reorderLabels}
          filledSocials={filledSocials}
          filledLabel={filledLabel}
        />
        <LinksGroup
          draft={draft}
          update={update}
          linksReorder={linksReorder}
          reorderLabels={reorderLabels}
          filledLinks={filledLinks}
          filledLabel={filledLabel}
          hasInsecure={hasInsecure}
          images={images}
        />
        <AdvancedGroup
          draft={draft}
          update={update}
          invalidThanksUrl={invalidThanksUrl}
          callbackUrlError={callbackUrlError}
          filledAdvanced={filledAdvanced}
          filledLabel={filledLabel}
        />
      </div>
    </SectionCard>
  );
}
