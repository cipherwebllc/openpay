// 遅れて読み込む完了・確認待ちの欄を出せなかったときの、最小の表示 (components/safeDynamic.tsx の renderFallback)。
// 文言はどれも呼ぶ側が元の欄に渡しているもの。払い直しを防ぐ案内・Tx・リンク・操作を残す。
export function PlainPanel({
  title,
  lines,
  href,
  hrefLabel,
  actionLabel,
  actionDisabled,
  onAction,
}: {
  title: string;
  lines: Array<string | undefined>;
  href?: string;
  hrefLabel?: string;
  actionLabel?: string;
  actionDisabled?: boolean;
  onAction?: () => void;
}) {
  return (
    <div className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-800">
      <p className="font-semibold">{title}</p>
      {lines.map((line) => line && (
        <p key={line} className="mt-1 break-words">{line}</p>
      ))}
      {href && (
        <a href={href} target="_blank" rel="noreferrer noopener" className="underline">{hrefLabel}</a>
      )}
      {actionLabel && onAction && (
        <button type="button" disabled={actionDisabled} onClick={onAction} className="mt-3 block underline disabled:opacity-50">
          {actionLabel}
        </button>
      )}
    </div>
  );
}
