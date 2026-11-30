// @vitest-environment node
// 公開の検索 (app/api/shops/ の 2 本) の共有キャッシュと、「掲載が検索から消えるまで最大 90 秒ほど」と書いた文言を結ぶ
// (外部の監査 M-05)。Cache-Control を変えたら、プライバシーポリシー 3-2・掲載の同意の文・運営の画面・docs/API.md・
// お知らせが黙ってずれないように、ここが落ちる (文言は公開文言なので、直すときは user の承認を取る)。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SHOPS_CACHE_CONTROL } from '@/app/api/shops/_shared';
import ja from '@/messages/ja.json';
import en from '@/messages/en.json';
import { NEWS_ITEMS } from '@/lib/news';

function seconds(directive: string): number {
  const m = new RegExp(`(?:^|,)\\s*${directive}=(\\d+)\\s*(?:,|$)`).exec(SHOPS_CACHE_CONTROL);
  if (!m) throw new Error(`${directive} が SHOPS_CACHE_CONTROL に無い`);
  return Number(m[1]);
}

describe('公開の検索の共有キャッシュと「最大 90 秒ほど」の文言', () => {
  // 古い応答を返しうる最長 = 新しい間 (s-maxage) + 古いまま返しながら取り直す間 (stale-while-revalidate)。
  const worst = seconds('s-maxage') + seconds('stale-while-revalidate');

  it('Cache-Control の最長は 90 秒', () => {
    expect(worst).toBe(90);
  });

  it('文言の秒数がキャッシュの最長と同じ', () => {
    const jaText = `最大 ${worst} 秒ほど`;
    const enText = `about ${worst} seconds`;
    expect(ja.Privacy.sectionShops.body).toContain(jaText);
    expect(en.Privacy.sectionShops.body).toContain(enText);
    expect(ja.MobileOrder.agentListingConsent).toContain(jaText);
    expect(en.MobileOrder.agentListingConsent).toContain(enText);
    expect(ja.AdminShops.cacheNote).toContain(jaText);
    expect(en.AdminShops.cacheNote).toContain(enText);
    expect(readFileSync('docs/API.md', 'utf8')).toContain(`with shared-cache removal taking up to ${enText}.`);
    const news = NEWS_ITEMS.find((item) => item.id === 'privacy-agent-listing-2026-12-01');
    expect(news?.body.ja).toContain(jaText);
    expect(news?.body.en).toContain(enText);
  });
});
