// /guide/wallet「ウォレットを選ぶ」を実描画で検証する: h1 (目次の名前)・節の見出しの順・ウォレット 5 つ・
// QR の読み取り方 2 つと注意 (ウォレットのアプリでは開かないものがある)・WalletConnect の 4 手順 (お客様の番号 = blue)・
// リンク先 (/scan・関連ガイド)・目次の現在地・aria-label を使わないこと (掟 8)・お店の受け取り用の節 (#store-wallet)。

import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import GuideWalletPage from '@/app/[locale]/guide/wallet/page';
import { guideNavFor } from '@/lib/guideNav';
import { payGuideContentFor } from '@/lib/payGuide';
import { walletGuideContentFor } from '@/lib/walletGuide';
import { env } from '@/lib/env';

vi.mock('next-intl/server', () => ({ setRequestLocale: vi.fn() }));
// 売上の移動の案内は flag (NEXT_PUBLIC_ENABLE_SALES_MOVE) で出し分ける。既定は OFF・テストごとに切り替える。
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, enableSalesMove: false } };
});
vi.mock('@/components/AppShell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));

describe('/guide/wallet', () => {
  it.each(['ja', 'en'] as const)('%s: 頭・節・ウォレット・読み取り方・つなぎ方・リンク', async (locale) => {
    const c = walletGuideContentFor(locale);
    const nav = guideNavFor(locale);
    const { container } = render(await GuideWalletPage({ params: Promise.resolve({ locale }) }));
    const article = container.querySelector('article')!;

    expect(screen.getByRole('heading', { level: 1, name: nav.items.wallet.label })).toBeInTheDocument();
    expect(screen.getByText(c.subtitle)).toBeInTheDocument();
    expect(screen.getByText(c.lead)).toBeInTheDocument();
    // 「スキャンして支払う」は頭と末尾の帯 (「JPYC で支払う」と同じ帯) の 2 か所・どちらも /{locale}/scan。
    const scanLinks = within(article).getAllByRole('link', { name: c.scanCta.label });
    expect(scanLinks).toHaveLength(2);
    for (const link of scanLinks) expect(link).toHaveAttribute('href', `/${locale}/scan`);

    expect(within(article).getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      c.walletsTitle,
      c.storeTitle,
      c.scanTitle,
      c.wcTitle,
      payGuideContentFor(locale).ctaTitle,
    ]);

    const wallets = screen.getByRole('heading', { level: 2, name: c.walletsTitle }).closest('section')!;
    for (const w of c.wallets) {
      expect(within(wallets).getByText(w.name)).toBeInTheDocument();
      expect(within(wallets).getByText(w.body)).toBeInTheDocument();
      // 使い方の補足 (UPBOND Wallet) は本文の下の別の段落。
      if (w.howTo) expect(within(wallets).getByText(w.howTo).tagName).toBe('P');
    }
    // カードの左のマーク: MetaMask は同梱の公式 SVG・ほかは一般のアイコン (飾りなので読み上げない)。
    const walletCards = within(wallets).getAllByRole('listitem');
    expect(walletCards).toHaveLength(c.wallets.length);
    expect(walletCards[0].querySelector('img')).toHaveAttribute('src', '/wallets/MetaMask.svg');
    for (const card of walletCards) {
      const mark = card.querySelector('img, svg')!;
      expect(mark).not.toBeNull();
      expect(mark.getAttribute('aria-hidden')).toBe('true');
    }
    // 節の下部に note 記事 (別タブ・noopener)。
    const note = within(wallets).getByRole('link', { name: c.noteLink.label });
    expect(note).toHaveAttribute('href', 'https://note.com/masia02/n/ned04a4cdb00a');
    expect(note).toHaveAttribute('target', '_blank');
    expect(note.getAttribute('rel')).toContain('noopener');

    // お店の受け取り用: /create の受取先の欄 (空のとき) から #store-wallet で飛んでくる。本文 → 注意 → 外のリンク (別タブ) の順
    // (注意を読んでから UPBOND Wallet を開く)。
    const storeHeading = screen.getByRole('heading', { level: 2, name: c.storeTitle });
    expect(storeHeading).toHaveAttribute('id', 'store-wallet');
    const store = storeHeading.closest('section')!;
    const storeBody = within(store).getByText(c.storeBody);
    const storeNote = within(store).getByText(c.storeNote);
    const upbond = within(store).getByRole('link', { name: c.storeLink.label });
    expect(upbond).toHaveAttribute('href', 'https://wallet.upbond.io/');
    expect(upbond).toHaveAttribute('target', '_blank');
    expect(upbond.getAttribute('rel')).toContain('noopener');
    expect(storeBody.compareDocumentPosition(storeNote) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(storeNote.compareDocumentPosition(upbond) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 支払い用の一覧では UPBOND Wallet は最後のカード (マークは一般のアイコン)。外のサイトへのリンクは一覧に置かず、
    // 受け取り用の節にだけ置く (一覧の節のリンクは note 記事だけ)。
    expect(within(walletCards[walletCards.length - 1]).getByText('UPBOND Wallet')).toBeInTheDocument();
    expect(within(wallets).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([c.noteLink.href]);

    const scan = screen.getByRole('heading', { level: 2, name: c.scanTitle }).closest('section')!;
    for (const way of c.scanWays) expect(within(scan).getByText(way.body)).toBeInTheDocument();
    expect(within(scan).getByText(c.scanNote)).toBeInTheDocument();

    const wc = screen.getByRole('heading', { level: 2, name: c.wcTitle }).closest('section')!;
    const badges = within(wc).getAllByRole('listitem').map((li) => li.querySelector('span')!);
    expect(badges.map((b) => b.textContent)).toEqual(['1', '2', '3', '4']);
    for (const badge of badges) expect(badge.className).toContain('bg-blue-600');
    expect(within(wc).getByText(c.wcTip)).toBeInTheDocument();

    // 関連ガイド (JPYC で支払う・モバイルオーダー) は、すぐ下の「前へ / 次へ」と同じ行き先なので 1 行を出さない。
    expect(within(article).queryByRole('heading', { level: 2, name: nav.relatedGuidesTitle })).toBeNull();
    const pagerHrefs = [...container.querySelectorAll('a')]
      .filter((a) => a.textContent?.startsWith(nav.prevLabel) || a.textContent?.startsWith(nav.nextLabel))
      .map((a) => a.getAttribute('href'));
    expect(pagerHrefs).toEqual([`/${locale}/guide/pay`, `/${locale}/guide/mobile-order`]);

    // 目次の現在地はこのページ (PC・スマホの 2 つの nav で 1 個ずつ)。
    const current = container.querySelectorAll('nav a[aria-current="page"]');
    expect([...current].map((a) => a.getAttribute('href'))).toEqual([`/${locale}/guide/wallet`, `/${locale}/guide/wallet`]);
    expect(article.querySelectorAll('[aria-label]')).toHaveLength(0);
  });

  // flag を外したら、見えない機能へのリンクを残さない (案内の文もリンクも描かない)。2026-12-04 に戻した (UPBOND Wallet から移せた)。
  it.each(['ja', 'en'] as const)('%s: 売上の移動の案内は flag ON のときだけ (注意の囲みの中・UPBOND Wallet のリンクの前)', async (locale) => {
    const c = walletGuideContentFor(locale);
    const mutable = env as { enableSalesMove: boolean };
    try {
      mutable.enableSalesMove = false;
      const off = render(await GuideWalletPage({ params: Promise.resolve({ locale }) }));
      expect(within(off.container).queryByText(c.storeMoveNote)).toBeNull();
      expect(within(off.container).queryByRole('link', { name: c.storeMoveLink.label })).toBeNull();
      off.unmount();

      mutable.enableSalesMove = true;
      const on = render(await GuideWalletPage({ params: Promise.resolve({ locale }) }));
      const store = within(on.container).getByRole('heading', { level: 2, name: c.storeTitle }).closest('section')!;
      const note = within(store).getByText(c.storeMoveNote);
      const link = within(store).getByRole('link', { name: c.storeMoveLink.label });
      expect(link).toHaveAttribute('href', `/${locale}/create`);
      expect(link).not.toHaveAttribute('target');
      expect(link).not.toHaveAttribute('aria-label');
      // ガス代の注意 (storeNote) と同じ囲みの中で、その後ろ。UPBOND Wallet を開くリンクより前。
      const storeNote = within(store).getByText(c.storeNote);
      expect(storeNote.parentElement).toBe(note.parentElement);
      expect(storeNote.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const upbond = within(store).getByRole('link', { name: c.storeLink.label });
      expect(link.compareDocumentPosition(upbond) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      on.unmount();
    } finally {
      mutable.enableSalesMove = false;
    }
  });
});
