'use client';

// @handle 公開ページの受取方法メニュー。複数・単一問わず初期状態は全て折りたたみ。
// 方法ボタンをクリックするとその直下に TipForm がアコーディオン展開する。
// 同じボタン再クリックで折りたたみ、別ボタンクリックで展開先が切り替わる。
// 同時 mount は 1 つだけ (wallet/relay の二重初期化を避けるため)。
// 全方法は同一受取アドレス (config.to) へ着金。TipForm 本体・決済規則には触れない。

import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { env } from '@/lib/env';
import { Heart } from 'lucide-react';
import { TipForm } from '@/components/TipForm';
import {
  methodToPublishableConfig,
  configToSearchParams,
  type HandleReceiveMethod,
  type HandleTipConfig,
} from '@/lib/handle';
import { parseTipParams } from '@/lib/url';
import { displaySymbolFor } from '@/lib/tokens';
import type { ChainSlug } from '@/lib/chains';
import { resolveHandleTheme, type HandleTheme } from '@/lib/handleTheme';

const CHAIN_LABEL: Record<ChainSlug, string> = {
  base: 'Base',
  arbitrum: 'Arbitrum',
  optimism: 'Optimism',
  polygon: 'Polygon',
  kaia: 'Kaia',
  ethereum: 'Ethereum',
  avalanche: 'Avalanche',
  arc: 'Arc',
};

export interface MethodLabelOptions {
  /** 着金チェーン名を併記する。同じトークンの受取方法が複数並んで区別が要るときだけ true。 */
  withChain?: boolean;
}

/** チェーン名を隠す表記 (USDC cross-chain) の受取方法が 2 つ以上あり、併記しないと
 *  同じラベルが並ぶか。(#511 以降ビルダーは USDC を 1 チェーンに限定するので通常は false。
 *  旧レコードで Base と Arc を両方公開したままの場合だけ true になる。) */
export function needsChainDisambiguation(methods: readonly HandleReceiveMethod[]): boolean {
  return methods.filter((m) => m.token === 'usdc' && m.crossChain).length > 1;
}

function methodParts(
  method: HandleReceiveMethod,
  crossChainText: string,
  opts?: MethodLabelOptions,
): { token: string; chain: string } {
  const token = displaySymbolFor(method.token);
  const chainName = CHAIN_LABEL[method.chain] ?? method.chain;
  // USDC の cross-chain は送る側に着金チェーン名を見せない (どのチェーンの USDC からでも
  // 払えるのに「Base の USDC が要る」と誤読されるため・2026-09-17 user 裁定)。着金先は
  // 受け取る側がビルダーで選んでおり、送る側はフォーム内の案内で足りる。
  // 同じトークンが複数並ぶとき (旧レコードの Base+Arc 両方公開) だけ withChain で併記する。
  const chain =
    method.token === 'usdc' && method.crossChain
      ? opts?.withChain
        ? `${chainName} · ${crossChainText}`
        : crossChainText
      : chainName;
  return { token, chain };
}

export function methodLabel(
  method: HandleReceiveMethod,
  crossChainText: string,
  opts?: MethodLabelOptions,
): string {
  const { token, chain } = methodParts(method, crossChainText, opts);
  return `${token} (${chain})`;
}

export function methodMetaLabel(
  method: HandleReceiveMethod,
  crossChainText: string,
  opts?: MethodLabelOptions,
): string {
  const { token, chain } = methodParts(method, crossChainText, opts);
  return `${token} · ${chain}`;
}

// 展開アニメ: mount 直後は grid-rows-[0fr] で挿入し、次フレームで grid-rows-[1fr] へ遷移。
// max-height ハックを避け CSS grid-template-rows transition で実装。
// 折りたたみは unmount で即時、展開のみアニメーション。
// jsdom では requestAnimationFrame が同期的でないため、テストはクラス値を assert しない。
function ExpandOnMount({ children }: { children: React.ReactNode }) {
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setOpened(true));
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <div
      className={`grid transition-[grid-template-rows] duration-300 ease-out ${opened ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

// 単一メソッドの展開コンテンツ: hooks を正しく呼べるようコンポーネントに分離。
// (map コールバック内での useMemo 使用を避けるため)
function MethodForm({
  config,
  method,
  avatar,
}: {
  config: HandleTipConfig;
  method: HandleReceiveMethod;
  avatar?: string;
}) {
  const parsed = useMemo(() => {
    const pc = methodToPublishableConfig(config, method);
    return parseTipParams(pc.to, configToSearchParams(pc));
  }, [config, method]);
  const tu = useTranslations('UrlErrors');

  if (!parsed.ok) {
    return (
      <div className="rounded-2xl border border-red-200 bg-red-50 p-5 text-sm text-red-700">
        {tu(parsed.urlError.code, parsed.urlError.values)}
      </div>
    );
  }
  // key で token:chain ごとに remount。TipForm は preset/金額を mount 時の params から
  // 初期化するため、key 無しだと JPYC の 300 が USDC 300 として残る (金額誤り) のを防ぐ。
  // 受取先 (config.to) は URL でなく handle の設定で決まり、後から変えられる。TipForm は復元した前の支払いの確定の判定で
  // 受取先を比べない (recipientFromHandleConfig・第 10 回レビュー H-S)。
  return (
    <TipForm
      key={`${method.token}:${method.chain}`}
      params={parsed.params}
      recipientFromHandleConfig
      avatarUrl={avatar}
    />
  );
}

const DEFAULT_ACCENT = '#2563eb';

export function ReceiveMethodPicker({
  config,
  theme,
  avatar,
}: {
  config: HandleTipConfig;
  // 着せ替えテーマ (任意)。既定 (未指定/clean) は現行の見た目で完全に不変。決済動作には一切
  // 影響しない — night のときだけ見出し/説明文の色を暗背景でも読める明色に切替える (掟12: 追加のみ)。
  theme?: HandleTheme;
  // プロフのアバター (https・任意)。開いた TipForm のヘッダーの丸に出す (無ければ今までどおり頭文字)。見た目だけ。
  avatar?: string;
}) {
  const t = useTranslations('HandleProfile');
  // null = どれも未展開 (初期状態はスッキリ表示)
  const [selected, setSelected] = useState<number | null>(null);
  const methods = config.methods;
  const accent =
    config.color && /^#[0-9a-fA-F]{6}$/.test(config.color)
      ? config.color
      : DEFAULT_ACCENT;
  const dark = resolveHandleTheme(theme) === 'night';
  const labelWithChain = needsChainDisambiguation(methods);
  const multipleMethods = methods.length > 1;

  return (
    // 応援 (= OpenPay の核) はアクセントの専用カードで他のリンクと差別化し、ページの主役にする。
    <section
      className="rounded-3xl border p-4 sm:p-5"
      style={{ backgroundColor: `${accent}0d`, borderColor: `${accent}30` }}
    >
      <div className="flex items-center justify-center gap-1.5">
        <Heart className="h-[1.05rem] w-[1.05rem]" style={{ color: accent }} aria-hidden />
        <h2 className={`text-base font-bold ${dark ? 'text-slate-100' : 'text-slate-900'}`}>
          {t('supportHeading')}
        </h2>
      </div>
      <p
        className={`mt-1 text-center text-xs leading-relaxed ${
          dark ? 'text-slate-300' : 'text-slate-500'
        }`}
      >
        {t('supportSubtext')}
      </p>
      {/* 質問箱 (flag 連動): JPYC 方法があるときだけ出す — composer は JPYC gasless 経路
          でのみ現れるため、USDC 単独プロフで過剰約束しない。 */}
      {env.enableTipMessage && methods.some((m) => m.token === 'jpyc') && (
        <p
          className={`mx-auto mt-1 max-w-xs text-center text-[11px] leading-relaxed ${
            dark ? 'text-slate-400' : 'text-slate-400'
          }`}
        >
          {t('supportQuestionHint')}
        </p>
      )}
      {multipleMethods && (
        <h3
          className={`mt-4 text-center text-xs font-semibold ${
            dark ? 'text-slate-300' : 'text-slate-500'
          }`}
        >
          {t('selectCurrencyChain')}
        </h3>
      )}
      <div className="mt-4 flex flex-col gap-2.5">
        {methods.map((m, i) => {
          const label = methodMetaLabel(m, t('crossChain'), { withChain: labelWithChain });
          const isActive = i === selected;

          return (
            <div key={`${m.token}:${m.chain}:${i}`}>
              <button
                type="button"
                onClick={() => setSelected(isActive ? null : i)}
                aria-expanded={isActive}
                style={
                  isActive
                    ? { backgroundColor: `${accent}1a`, borderColor: accent, color: accent }
                    : { borderColor: `${accent}59`, color: accent }
                }
                className={`w-full rounded-2xl border px-4 py-3 text-sm font-bold transition-all duration-200 ${
                  isActive
                    ? 'border-2'
                    : `${
                        // night 等の暗色プロフでは白ボタンが浮きすぎる (P2 の tip
                        // カードと同じパッチワーク)。地色だけ暗色に寄せ、accent の
                        // 文字/枠 (inline style) は共通のまま。
                        dark ? 'bg-slate-900/60' : 'bg-white'
                      } hover:-translate-y-0.5 hover:shadow-[0_8px_20px_-10px_rgba(15,23,42,0.25)]`
                }`}
              >
                {multipleMethods ? (
                  <span>{label}</span>
                ) : (
                  <span className="flex flex-col items-center gap-0.5">
                    <span>♡ {t('supportHeading')}</span>
                    <span
                      className={`text-xs font-medium ${
                        dark ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      {label}
                    </span>
                  </span>
                )}
              </button>
              {isActive && (
                <ExpandOnMount>
                  <div className="pt-3">
                    <MethodForm config={config} method={m} avatar={avatar} />
                  </div>
                </ExpandOnMount>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
