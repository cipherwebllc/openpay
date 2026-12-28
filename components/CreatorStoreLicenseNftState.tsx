import { useTranslations } from 'next-intl';
import { env } from '@/lib/env';
import { licenseMintTxUrl, licenseNftState, type StoreLicenseProof } from '@/lib/licenseUi';

export function CreatorStoreLicenseNftState({ nft, entitled, basis, chainId, received = false }: {
  nft?: StoreLicenseProof;
  entitled?: boolean | null;
  basis?: 'purchase' | 'holder' | null;
  chainId?: number;
  received?: boolean;
}) {
  const t = useTranslations('CreatorStoreLicense');
  if (!env.enableLicenseNftUi) return null;
  const state = licenseNftState(nft, entitled, basis);
  // 購入時のチェーンが不明な場合は、別チェーンの tx リンクを作らない。
  const txUrl = state === 'minted'
    ? licenseMintTxUrl(nft?.mintTxHash, chainId)
    : null;
  // 権利を確かめられていないとき (null) と、今の保有が根拠のとき (holder) に、「購入記録で有効です」と言わない。
  // 手放したときの説明は、行を開いた所に出ている。
  const rights = entitled === null ? null : received ? 'holderRights' : basis === 'holder' ? null : 'purchaseRights';
  return (
    <div className="mt-2 text-xs leading-relaxed text-slate-600">
      <p className="font-medium text-slate-800">{t('nftState', { state: t(`states.${state}`) })}</p>
      {txUrl ? <a href={txUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center font-medium text-brand underline-offset-2 hover:underline">{t('mintTransaction')}</a> : null}
      {rights ? <p>{t(rights)}</p> : null}
    </div>
  );
}
