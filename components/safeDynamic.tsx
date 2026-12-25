'use client';

// 支払いを始めた後に初めて読み込む表示だけの部品 (完了・確認待ち・控え)・押すまで出ないモーダルの中身・無くても
// 支払える補助のリンク (OnrampCta) のための next/dynamic。App Router の next/dynamic は、
// 読み込みの失敗 (通信断や、デプロイ直後の ChunkLoadError) を描画の例外にする。受け止めないとページ全体がエラー画面に
// 置き換わり、送金の完了や「もう一度支払わないで」の案内が消える。その波及を断つため、失敗をこの部品の所だけで受け止めて
// renderFallback (追加の読み込みが要らない最小の表示・省くと何も出さない) を出し、warn (Sentry) に残す。
// 支払いの前に要る部品 (読めるまで送信を止める TipStandardEngine・CrossChainHint など) には使わない: 理由の出ないまま
// 押せないボタンだけが残る。

import { Component, useState, type ComponentType, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { logger } from '@/lib/logger';

class PartBoundary extends Component<
  { part: string; fallback: () => ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    // 例外の文には支払いの中身が入りうるので、記録するのは部品と例外の種類の名前だけ。
    logger.warn('payment.part.display_failed', {
      part: this.props.part,
      reason: error instanceof Error ? error.name : 'Unknown',
    });
  }

  render() {
    return this.state.failed ? this.props.fallback() : this.props.children;
  }
}

export function safeDynamic<P extends object>(
  part: string,
  load: () => Promise<ComponentType<P>>,
  renderFallback: (props: P) => ReactNode = () => null,
) {
  // 読めた部品は使い回す。React.lazy は失敗を覚えたままになるので、失敗した時点で (画面を離れた後でも) 作り直し、
  // 次に出すときに読み直す。
  const create = (): ComponentType<P> =>
    dynamic<P>(
      () =>
        load().catch((error) => {
          current = create();
          throw error;
        }),
      { ssr: false },
    );
  let current = create();

  function SafePart(props: P) {
    const [Part] = useState(() => current);
    return (
      <PartBoundary part={part} fallback={() => renderFallback(props)}>
        <Part {...props} />
      </PartBoundary>
    );
  }
  // 先読み。失敗 (同期の例外も) は呼び出し元 (支払いのボタンなど) に波及させず、出すときにもう一度読む。
  SafePart.preload = () => {
    void Promise.resolve().then(load).catch(() => undefined);
  };
  return SafePart;
}
