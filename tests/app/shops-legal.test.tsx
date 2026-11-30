import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { renderWithIntl } from '../_helpers/i18n';
import PrivacyPage from '@/app/[locale]/privacy/page';
import TermsPage from '@/app/[locale]/terms/page';
import { LEGAL_ENTITY } from '@/lib/legal';

describe('Shops API legal disclosure pack', () => {
  it('Privacy ja: 同意・目的・項目・電話除外・解除 90 秒ほど・index/summary削除・当社が外すときの保持と削除を表示', () => {
    renderWithIntl(<PrivacyPage />, { locale: 'ja' });
    const main = screen.getByRole('main').textContent ?? '';
    expect(main).toContain('明示的な同意');
    expect(main).toContain('店舗検索および注文支援');
    expect(main).toContain('電話番号は提供しません');
    expect(main).toContain('最大 90 秒ほど');
    expect(main).not.toContain('最大 60 秒');
    // 当社が掲載を外すとき (外部の監査 M-05): 保持するもの・Shops API で提供しないこと・写しを消す 3 つの場面・そのほかは取り消すまで。
    expect(main).toContain('店舗の掲載を AI エージェント検索から外すことがあります');
    expect(main).toContain('当該店舗の @handle、外した時点の店舗（@handle の持ち主）のウォレットアドレス、外した日時・理由・当社の対応メモ、ならびに外した時点の検索用 summary の写しを保持します');
    expect(main).toContain('これらは Shops API では提供しません');
    expect(main).toContain('当社が外した扱いを取り消したとき、店舗が掲載チェックを外して公開更新したとき、または店舗が @handle を手放したときに削除');
    // 同じ @handle を外し直すと記録 (日時・理由・メモ・持ち主) は上書きされる (lib/handleStore.ts の HSET) = 直近のものだけ。
    expect(main).toContain('そのほかの記録は、同じ @handle について直近に外したときのものを、当社が外した扱いを取り消すまで保持します');
    // 4. が指すのは 3-2 の記録だけ (運営の操作のサーバーログは 4. の 90 日)。
    expect(main).toContain('AI エージェント検索の掲載を当社が外したときに 3-2 のとおり保持する記録は、3-2 に定める間保管します');
    expect(main).toContain('掲載 index と検索用 summary を削除');
    expect(main).toContain(`施行日: ${LEGAL_ENTITY.privacyEffectiveDate}`);
  });

  it('Privacy en: same disclosure is rendered in English', () => {
    renderWithIntl(<PrivacyPage />, { locale: 'en' });
    const main = screen.getByRole('main').textContent ?? '';
    expect(main).toContain('explicit consent');
    expect(main).toContain('search and ordering assistance');
    expect(main).toContain('Phone numbers are not provided');
    expect(main).toContain('about 90 seconds at most');
    // 保護配布のチケットの 60 秒 (3.) は別の話なので、直した文だけを見る。
    expect(main).not.toContain('shared-cache maximum of 60 seconds');
    expect(main).toContain("remove a shop's listing from AI agent search under the Terms of Use");
    expect(main).toContain('These are not provided through the Shops API');
    expect(main).toContain(
      'the Company keeps the shop @handle, the wallet address of the shop (the @handle owner) at the time of removal, the date, reason and the Company\'s notes on the removal, and a copy of the search summary as of the removal',
    );
    expect(main).toContain(
      'The copy of the search summary is deleted when the Company cancels the removal, when the shop clears the listing option and republishes, or when the shop releases the @handle',
    );
    expect(main).toContain(
      'for the other records, those from the most recent removal of the same @handle are kept until the Company cancels the removal',
    );
    expect(main).toContain(
      'The records that the Company keeps under Section 3-2 when it removes a listing from AI agent search are retained for the periods stated in Section 3-2',
    );
    expect(main).toContain('listing index and search summary are deleted');
  });

  it('Terms ja/en: 目的限定許諾・再販/再配布制限・店舗由来/正確性を表示', () => {
    renderWithIntl(<TermsPage />, { locale: 'ja' });
    let main = screen.getByRole('main').textContent ?? '';
    expect(main).toContain('Shops API データの利用許諾');
    expect(main).toContain('検索および注文支援の目的に限り');
    expect(main).toContain('再販売');
    expect(main).toContain('一括で再配布');
    expect(main).toContain('各店舗が提供');

    renderWithIntl(<TermsPage />, { locale: 'en' });
    main = screen.getAllByRole('main')[1].textContent ?? '';
    expect(main).toContain('License for Shops API Data');
    expect(main).toContain('search and ordering assistance');
    expect(main).toContain('must not resell');
    expect(main).toContain('redistribute it in bulk');
    expect(main).toContain('supplied by');
  });

  it('docs/API.md / llms.txt は endpoint・2 JPYC・opt-in・三値/電話除外を同期', () => {
    const readme = readFileSync('docs/API.md', 'utf8');
    const llms = readFileSync('public/llms.txt', 'utf8');
    for (const text of [readme, llms]) {
      expect(text).toContain('/api/paid/jpyc-shops/search');
      expect(text).toContain('2 JPYC');
      expect(text.toLowerCase()).toContain('opt-in');
    }
    expect(readme).toContain('acceptingNow');
    expect(readme).toContain('`null`');
    expect(llms).toContain('電話番号は含まない');
  });
});
