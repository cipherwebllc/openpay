import { NextResponse } from 'next/server';
import { requireCronAuth } from '@/lib/cronAuth';
import { kvEndpointInfo } from '@/lib/kv';
import { DIRECTORY_ENTRIES } from '@/lib/directory/data';
import { publishedDirectoryEntries } from '@/lib/directory/query';
import {
  probeDirectorySource,
  writeDirectoryVerificationSnapshot,
} from '@/lib/directory/verification';
import type { DirectoryVerificationSnapshot } from '@/lib/directory/types';
import { logger } from '@/lib/logger';
import {
  FIRST_PARTY_RESOURCES,
  firstPartyResourceUrl,
  type FirstPartyResource,
} from '@/lib/x402/firstParty';
import {
  acquireReverifyLock,
  applyExternalReverify,
  applyFirstPartyReverify,
  countStartedPublic,
  dropDeadReverifyId,
  isViolationVerdict,
  listExternalReverifyIds,
  mapWithDeadline,
  nextReverifyOffset,
  orderReverifyTargets,
  planPendingTargets,
  readExternalReverifyTarget,
  readFirstPartyVerification,
  readReverifyCursor,
  probeForPendingFirstVerification,
  probeForReverifyDetailed,
  releaseReverifyLock,
  reverifyProbeDeadlineMs,
  rotatePendingReverifyIds,
  REVERIFY_CONCURRENCY,
  REVERIFY_DIRECTORY_BUDGET_MS,
  REVERIFY_DIRECTORY_PROBE_CAP_MS,
  REVERIFY_PENDING_BATCH_LIMIT,
  REVERIFY_PROBE_CAP_MS,
  REVERIFY_RUN_SOFT_LIMIT_MS,
  REVERIFY_STORAGE_ERROR_QUARANTINE,
  REVERIFY_BATCH_LIMIT,
  selectReverifyBatch,
  sendReverifyAlert,
  utcDateId,
  utcHourRunId,
  withCap,
  writeReverifyCursor,
  type ReverifyApplyResult,
  type ReverifyListSource,
  type ReverifyProbe,
  type ReverifyTarget,
  type ReverifyVerdict,
  type ScheduledReverifyTarget,
} from '@/lib/x402/reverify';
import type { GateAcceptMismatch } from '@/lib/x402/registrationGateMatch';
import { REVERIFY_MAINNET_TARGETS } from '@/lib/x402/reverifyScope';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

type ProbeOutcome = {
  target: ReverifyTarget;
  /** どの枠で選んだか (公開中の cursor の凍結・quarantine は 'public' の storage エラーだけで決める)。 */
  pool: ScheduledReverifyTarget['pool'];
  checked: boolean;
  verdict?: ReverifyVerdict;
  apply?: ReverifyApplyResult;
  storageError?: boolean;
  /** storageError の要約 (KV の reason/status/文言)。cron 応答と warn ログに載せる。 */
  storageDetail?: string;
  /**
   * storageError が、削除済み・record なしの id を LIST から消す掃除 (REVERIFY_DROP_DEAD_PENDING) の失敗だった。503・warn・
   * lastOkAt には数えるが、公開中の cursor の凍結・quarantine には数えない (公開中の側の扱いは今と同じに終わっていて、
   * 凍結しても掃除のやり直しにならない・やり直しは次に回された回)。
   */
  cleanupError?: boolean;
};

// storage 失敗の内訳 (503 応答・x402.reverify.storage_error warn)。操作者だけが読む
// (cron 認証の内側) ので Upstash のエラー文言をそのまま載せる。値 (record 本体) は載せない。
type StorageFailure = {
  target: string;
  stage: 'read' | 'apply' | 'write' | 'cleanup';
  detail: string | null;
};

function targetLabel(target: ReverifyTarget): string {
  return target.kind === 'external'
    ? `external:${target.id}`
    : `first-party:${target.path}`;
}

type ReverifySummary = {
  runId: string;
  checked: number;
  ok: number;
  violations: number;
  transient: number;
  hidden: number;
  restored: number;
  skippedDuplicate: number;
  urlTaken: number;
  directory: {
    checked: number;
    ok: number;
    failed: number;
    unknown: number;
    ran: boolean;
  };
  // 公開待ちの LIST (監査 R2-H-01 の b)。length = 回す前の長さ (読めなかった回は null)・selected = pending の枠で確かめた数
  // (この数は締め切りによらず必ず始まる。公開中の batch に入った重なりは数えない)。
  pending: { length: number | null; selected: number };
  // 締め切り。cutPublic = 始めなかった公開中の数 (cursor で次の run の最初に回る)・directorySkipped = directory の日なのに
  // 始める時刻を過ぎて始めなかった・directoryIncomplete = 始めたが 15 秒で全部の件を始められず保存しなかった。
  deadline: { cutPublic: number; directorySkipped: boolean; directoryIncomplete: boolean };
};

const firstPartyByPath = new Map<string, FirstPartyResource>(
  FIRST_PARTY_RESOURCES.map((resource) => [resource.path, resource]),
);

// 照合が合わない 402 を受け取った公開中・モデレーションの hidden の掲載が、この回にどうなったか (warn 用)。
//   counted     = 確定違反に数えた (公開のまま・あと何回で hidden かは failures)
//   hidden      = この回で確定違反が閾値に達して hidden になった
//   kept_hidden = モデレーションの hidden のまま (照合が合わないので復帰しない)
//   not_applied = CAS が結果を捨てた (reason: probe の間の payTo / URL の編集・重複・storage 等)
function gateMismatchOutcome(
  apply: ReverifyApplyResult,
): { outcome: 'counted' | 'hidden' | 'kept_hidden'; failures: number } | { outcome: 'not_applied'; reason: string } {
  if (!apply.applied) return { outcome: 'not_applied', reason: apply.reason };
  const outcome = apply.hiddenBefore ? 'kept_hidden' : apply.hiddenAfter ? 'hidden' : 'counted';
  return { outcome, failures: apply.failures };
}

// 掲載の見え方 (公開か hidden か) がこの回にどう変わったか。CAS が結果を反映した回 (applied) で、hidden の前後が違うときだけ。
// CAS の結果 (hiddenBefore / hiddenAfter) で確かに言える 2 つだけにする (公開待ちだったかは warn の pendingAtRead で別に残す)。
//   hidden   = 公開 → hidden (確定違反 3 回連続・締め出し 6 回連続が閾値に達した)
//   restored = hidden → 公開 (ok_402_openpay で戻った・外部は照合が合う 402。公開待ちが最初の確認を通って公開に進んだ回もこれ)
function visibilityChange(
  apply: Extract<ReverifyApplyResult, { applied: true }>,
): 'hidden' | 'restored' | null {
  if (apply.hiddenBefore === apply.hiddenAfter) return null;
  return apply.hiddenAfter ? 'hidden' : 'restored';
}

// 掲載の見え方が変わった回に warn を 1 件残す (外部の掲載・first-party の両方)。どの掲載が・いつ・どの判定で一覧から消えた /
// 出たかを、本番のログ (Vercel の Logs・Sentry) で読めるようにするための warn。本番の logger は warn 以上しか出さず、集計
// (x402.reverify.completed の hidden / restored) は info なので本番のログに残らない。警報 (ALERT_WEBHOOK_URL) は任意の env で、
// 届いても件数だけでどの掲載かは載らない。2026-11-08 に外部の掲載の URL が 410 になり violation_gone が閾値に達して hidden に
// なったが、どの掲載がいつ hidden になったかを後から読めなかった。遷移した回だけなので量は少ない (変わらない回・CAS が結果を
// 捨てた回は出さない)。照合の不一致で hidden になった回は gate_mismatch (outcome: hidden) とこれの両方が出る: gate_mismatch は
// 不一致の記録 (数えた・hidden のまま・捨てたも出す)、こちらは理由を問わず見え方の変化だけを 1 つのイベント名で拾うためのもの。
// host の new URL は throw しない: 外部は applied = CAS の前に URL claim の key を導けた回 (normalizeResourceUrl が
// URL.canParse を通している)、first-party は正規の origin + path。
function warnVisibilityChanged(
  runId: string,
  target: ReverifyTarget,
  probedUrl: string,
  verdict: ReverifyVerdict,
  apply: ReverifyApplyResult,
  pendingAtRead: boolean,
): void {
  if (!apply.applied) return;
  const change = visibilityChange(apply);
  if (!change) return;
  logger.warn('x402.reverify.visibility_changed', {
    runId,
    target: targetLabel(target),
    host: new URL(probedUrl).host,
    verdict,
    change,
    // probe の前に掲載を読んだとき公開待ち (pendingFirstVerification) だったか。読取時の事実で、CAS の時点の状態ではない。
    // 公開待ちが最初の確認を通って公開に進んだ回は restored + pendingAtRead: true になる。ただし probe の間に URL を台帳済みの
    // URL へ変えて元に戻した稀な場合 (印はその PATCH で外れ、戻しても付かない・CAS は今の URL が probe の URL と同じかしか
    // 見ないので往復を検出できない) は、CAS の時点で印が無くても true になる。ログの分類のために CAS の戻り値は変えない。
    pendingAtRead,
    failures: apply.failures,
    // 締め出し (401/403 等) の閾値で hidden になった回は verdict が transient で failures も動かないので、理由を読むのに要る。
    authFailures: apply.authFailures,
  });
}

// probe が REVERIFY_PROBE_CAP_MS で返らなかった回の結果 = fetch の失敗と同じ (照合も閾値も動かさない・締め出しにも数えない)。
// 掟 13: 遅い DNS (fetch の 10 秒の timeout の外) が run を関数の 60 秒の外へ押し出すのを断つ。
function probeCapped(): ReverifyProbe & { mismatch?: GateAcceptMismatch } {
  return { verdict: 'transient', authClass: 'neutral' };
}

async function processTarget(
  scheduled: ScheduledReverifyTarget,
  checkedAt: string,
  runId: string,
): Promise<ProbeOutcome> {
  const outcome = await processTargetInner(scheduled.target, scheduled.source, checkedAt, runId);
  return { ...outcome, pool: scheduled.pool };
}

async function processTargetInner(
  target: ReverifyTarget,
  source: ReverifyListSource,
  checkedAt: string,
  runId: string,
): Promise<Omit<ProbeOutcome, 'pool'>> {
  if (target.kind === 'external') {
    const read = await readExternalReverifyTarget(target.id);
    if (!read.ok) {
      return { target, checked: false, storageError: true, storageDetail: read.detail };
    }
    if (!read.resource) {
      // 公開待ちの LIST から回した id (source が pending か both) が削除済み・record なしなら、両方の LIST から消す
      // (Lua が record を読み直し、無いか active が false のときだけ)。index だけから選んだ id は今までどおり何もしない
      // (削除の CAS が index から消す・公開中の巡回は L5 の範囲)。
      if (source !== 'index') {
        const dropped = await dropDeadReverifyId(target.id);
        if (!dropped.ok) {
          return { target, checked: false, storageError: true, cleanupError: true, storageDetail: dropped.detail };
        }
      }
      return { target, checked: false };
    }
    if (read.resource.verification?.lastRunId === runId) {
      return {
        target,
        checked: false,
        apply: { applied: false, reason: 'duplicate' },
      };
    }
    const probedUrl = read.resource.url;
    const { payTo } = read.resource;
    // 外部の掲載は、どの状態でも登録と同じ照合 (受取先・チェーン・JPYC・forwarder・掲載の payTo が期待値) を通った 402 だけを
    // ok にする (E-3・2026-10-30 user 裁定 (b) の「強制」の段・docs/DEPLOY_CHECKLIST.md §14.5)。照合に使った受取先を CAS に
    // 渡し、probe の間にそれが編集されていたら結果を捨てる。
    //   公開待ち (pendingFirstVerification) = 合わなければ pending_gate_mismatch (違反に数えない・#957 のまま)。
    //     新規登録の判定不能と、URL を替える編集で替えた先を確かめられなかった掲載 (B3-3) の両方がこの印を持つ
    //   公開中・モデレーションの hidden    = 合わなければ violation_gate_mismatch (確定違反・閾値で hidden・hidden は戻らない)
    const pending = read.resource.pendingFirstVerification === true;
    const probe = await withCap(
      pending
        ? probeForPendingFirstVerification(probedUrl, payTo)
        : probeForReverifyDetailed(probedUrl, {}, payTo),
      REVERIFY_PROBE_CAP_MS,
      probeCapped,
    );
    const { verdict, authClass } = probe;
    if (pending && probe.mismatch) {
      logger.warn('x402.reverify.pending_gate_mismatch', {
        runId,
        target: targetLabel(target),
        mismatch: probe.mismatch,
      });
    }
    const apply = await applyExternalReverify(
      target.id,
      probedUrl,
      verdict,
      checkedAt,
      runId,
      authClass,
      payTo,
      source,
    );
    const storageError = apply.applied
      ? apply.restoreBlocked === 'storage'
      : apply.reason === 'storage';
    if (apply.applied && apply.restoreBlocked === 'url_taken') {
      logger.warn('x402.reverify.url_taken', { runId, target: targetLabel(target) });
    }
    if (!pending && probe.mismatch) {
      // CAS の後に出すのは、この回に掲載がどうなったか (数えた・hidden になった・hidden のまま・捨てた) を一緒に残すため。
      // host は mismatch がある = SSRF-safe fetch がこの URL を new URL で読めて 402 を受け取った回なので、ここで読み直しても
      // throw しない。
      logger.warn('x402.reverify.gate_mismatch', {
        runId,
        target: targetLabel(target),
        host: new URL(probedUrl).host,
        mismatch: probe.mismatch,
        visibility: read.resource.hidden === true ? 'hidden' : 'visible',
        ...gateMismatchOutcome(apply),
      });
    }
    warnVisibilityChanged(runId, target, probedUrl, verdict, apply, pending);
    return {
      target,
      checked: true,
      verdict,
      apply,
      storageError,
      ...(storageError ? { storageDetail: apply.applied ? 'url claim unavailable' : apply.detail } : {}),
    };
  }

  const resource = firstPartyByPath.get(target.path);
  if (!resource) return { target, checked: false };
  const read = await readFirstPartyVerification(target.path);
  if (!read.ok) {
    return { target, checked: false, storageError: true, storageDetail: read.detail };
  }
  if (read.state?.verification?.lastRunId === runId) {
    return {
      target,
      checked: false,
      apply: { applied: false, reason: 'duplicate' },
    };
  }
  const probedUrl = firstPartyResourceUrl(resource);
  const { verdict, authClass } = await withCap(
    probeForReverifyDetailed(probedUrl),
    REVERIFY_PROBE_CAP_MS,
    probeCapped,
  );
  const apply = await applyFirstPartyReverify(
    target.path,
    probedUrl,
    verdict,
    checkedAt,
    runId,
    authClass,
  );
  // first-party に公開待ちは無い (印は外部の掲載の登録と URL を替える編集だけが付ける) ので pendingAtRead は常に false。
  warnVisibilityChanged(runId, target, probedUrl, verdict, apply, false);
  const storageError = !apply.applied && apply.reason === 'storage';
  return {
    target,
    checked: true,
    verdict,
    apply,
    storageError,
    ...(storageError && !apply.applied ? { storageDetail: apply.detail } : {}),
  };
}

function summarize(
  runId: string,
  outcomes: readonly ProbeOutcome[],
  directory: ReverifySummary['directory'],
  pending: ReverifySummary['pending'],
  deadline: ReverifySummary['deadline'],
): ReverifySummary {
  const summary: ReverifySummary = {
    runId,
    checked: 0,
    ok: 0,
    violations: 0,
    transient: 0,
    hidden: 0,
    restored: 0,
    skippedDuplicate: 0,
    urlTaken: 0,
    directory,
    pending,
    deadline,
  };
  for (const outcome of outcomes) {
    if (!outcome.checked) {
      if (!outcome.apply?.applied && outcome.apply?.reason === 'duplicate') {
        summary.skippedDuplicate += 1;
      }
      continue;
    }
    summary.checked += 1;
    if (outcome.verdict === 'ok_402_openpay') summary.ok += 1;
    else if (outcome.verdict && isViolationVerdict(outcome.verdict)) {
      summary.violations += 1;
    } else summary.transient += 1;

    if (outcome.apply?.applied) {
      if (outcome.apply.restoreBlocked === 'url_taken') summary.urlTaken += 1;
      if (!outcome.apply.hiddenBefore && outcome.apply.hiddenAfter) {
        summary.hidden += 1;
      }
      if (outcome.apply.hiddenBefore && !outcome.apply.hiddenAfter) {
        summary.restored += 1;
      }
    }
  }
  return summary;
}

function alertMessage(
  summary: ReverifySummary,
  outcomes: readonly ProbeOutcome[],
): string {
  const firstPartyViolations = outcomes.filter(
    (outcome) =>
      outcome.target.kind === 'first-party' &&
      outcome.apply?.applied &&
      outcome.verdict &&
      isViolationVerdict(outcome.verdict),
  ).length;
  return [
    `[OpenPay reverify ${summary.runId}] checked=${summary.checked} ok=${summary.ok}`,
    `violations=${summary.violations} transient=${summary.transient}`,
    `hidden=${summary.hidden} restored=${summary.restored}`,
    `FIRST_PARTY_VIOLATIONS=${firstPartyViolations}`,
    `directory_failed=${summary.directory.failed} directory_unknown=${summary.directory.unknown}`,
  ].join(' ');
}

const DIRECTORY_NOT_RUN: ReverifySummary['directory'] = {
  checked: 0,
  ok: 0,
  failed: 0,
  unknown: 0,
  ran: false,
};

// directory の検査。件数によらず REVERIFY_DIRECTORY_BUDGET_MS で終わる: 1 件は REVERIFY_DIRECTORY_PROBE_CAP_MS で切り (切れたら
// 判定不能 = null・掟 13: 遅い DNS が run を関数の 60 秒の外へ押し出すのを断つ)、始めるのは開始から (予算 − 1 件の上限) まで。
// 戻りの 3 つの終わり方: 書けた (ran・directoryDate を進める) / snapshot の KV の書込の失敗 (saved: false → 今までどおり 503) /
// 全部の件を始められなかった (incomplete・保存しない・storage エラーにしない・summary は全部 0 = 途中の failed で警報を毎時
// 鳴らさない・次の時間にやり直す)。
async function runDirectoryVerification(
  checkedAt: string,
  runId: string,
): Promise<{ summary: ReverifySummary['directory']; saved: boolean; incomplete: boolean }> {
  const entries = publishedDirectoryEntries(DIRECTORY_ENTRIES);
  const directoryStartedAtMs = Date.now();
  const startWindowMs = REVERIFY_DIRECTORY_BUDGET_MS - REVERIFY_DIRECTORY_PROBE_CAP_MS;
  const { results, started } = await mapWithDeadline(
    entries,
    REVERIFY_CONCURRENCY,
    async (entry) => ({
      entry,
      ok: await withCap(
        probeDirectorySource(entry.sourceUrl),
        REVERIFY_DIRECTORY_PROBE_CAP_MS,
        () => null,
      ),
    }),
    () => Date.now() - directoryStartedAtMs < startWindowMs,
  );
  if (started < entries.length) {
    logger.warn('x402.reverify.directory_incomplete', {
      runId,
      started,
      total: entries.length,
    });
    return { summary: DIRECTORY_NOT_RUN, saved: true, incomplete: true };
  }
  const snapshot: DirectoryVerificationSnapshot = Object.fromEntries(
    results.map(({ entry, ok }) => [
      entry.slug,
      { checkedAt, ok, sourceUrl: entry.sourceUrl },
    ]),
  );
  const saved = await writeDirectoryVerificationSnapshot(snapshot);
  const ok = results.filter((result) => result.ok === true).length;
  // failed=確定消滅 (404/410) のみ。判定不能 (null) を failed に混ぜると alert が常時鳴る +
  // sourceOk:false の誤情報配信になる (2026-07-14 実害)。
  const failed = results.filter((result) => result.ok === false).length;
  return {
    summary: {
      checked: results.length,
      ok,
      failed,
      unknown: results.length - ok - failed,
      ran: true,
    },
    saved,
    incomplete: false,
  };
}

export async function GET(req: Request): Promise<NextResponse> {
  // 締め切りの起点 (reverifyProbeDeadlineMs・directory を始める条件)。入口の KV の往復もこの中に数える。
  const startedAtMs = Date.now();
  // cron 認証は lib/cronAuth に集約 (CRON_SECRET は server 専用・比較は timing-safe)。
  if (!requireCronAuth(req)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const now = new Date();
  const runId = utcHourRunId(now);
  const lock = await acquireReverifyLock(runId);
  if (lock === 'storage') {
    return NextResponse.json({ error: 'storage_unavailable' }, { status: 503 });
  }
  if (lock === 'locked') {
    return NextResponse.json({ runId, skipped: 'locked' });
  }

  try {
    const [cursor, externalIds] = await Promise.all([
      readReverifyCursor(),
      listExternalReverifyIds(),
    ]);
    if (cursor === null || externalIds === null) {
      return NextResponse.json({ error: 'storage_unavailable' }, { status: 503 });
    }
    // 公開待ちの LIST (hidden の掲載・監査 R2-H-01 の b) の末尾から 5 件を先頭へ回して、この run で確かめる。回すのは cursor と
    // index が読めた後 (読めずに 503 で返る回に回すと、回した id が確かめられないまま 1 周待つ)。
    // 回せない回は、公開中の掲載の再検証と cursor の保存を今までどおり続ける (公開待ちは選ばない)。ここで止めると、公開待ちの
    // LIST の 1 回の失敗が、公開中の掲載の巡回を止める。失敗は下で 503 と warn に出し、lastOkAt を進めない。
    const rotated = await rotatePendingReverifyIds(REVERIFY_PENDING_BATCH_LIMIT);
    const pendingListFailed = rotated === null;
    const plan = planPendingTargets(rotated?.ids ?? [], externalIds);
    if (plan.overlapIds.length > 0) {
      // 両方の LIST にいる id (古い版の跡・L12)。source 'both' で確かめ、CAS があるべき LIST の 1 つに直す。
      logger.warn('x402.reverify.list_overlap', { runId, count: plan.overlapIds.length });
    }

    // 回した分だけ公開中の枠を減らす (合計は REVERIFY_BATCH_LIMIT のまま)。公開待ちが無ければ、公開中の選び方と cursor は
    // 今までと同じ。
    const selected = selectReverifyBatch(
      externalIds,
      // 自社商品 (本番の origin に固定) はテストネットでは見に行かない (lib/x402/reverifyScope.ts)。
      REVERIFY_MAINNET_TARGETS ? FIRST_PARTY_RESOURCES.map((resource) => resource.path) : [],
      cursor,
      REVERIFY_BATCH_LIMIT - plan.pendingIds.length - plan.overlapIds.length,
    );
    const scheduled = orderReverifyTargets(plan, selected.targets);
    const pendingCount = scheduled.filter((target) => target.pool === 'pending').length;
    const today = utcDateId(now);
    // directory の掲載元 (第三者のサイト) もテストネットでは見に行かない。cursor の directoryDate は今の値のまま残る。
    const directoryDue = REVERIFY_MAINNET_TARGETS && cursor.directoryDate !== today;
    const probeDeadlineMs = reverifyProbeDeadlineMs(directoryDue);
    const checkedAt = now.toISOString();
    const { results: outcomes, started } = await mapWithDeadline(
      scheduled,
      REVERIFY_CONCURRENCY,
      (target) => processTarget(target, checkedAt, runId),
      // pending の枠は締め切りによらず始める (配列の先頭に連続しているので、入口の KV が遅い回・worker の間で締め切りを跨いだ
      // 回も、回した分は必ず始まる = 切られて 1 周待つことが無い)。締め切りが切るのは公開中だけ (cursor で次の run に回る)。
      (target) => target.pool === 'pending' || Date.now() - startedAtMs < probeDeadlineMs,
    );
    const startedPublic = countStartedPublic(started, pendingCount);
    const cutPublic = selected.targets.length - startedPublic;

    // directory は日に 1 回。始めるのは、予算 (15 秒) の後でも外への fetch を終える時刻 (50 秒) に収まるときだけ。
    let directorySkipped = false;
    let directoryResult: { summary: ReverifySummary['directory']; saved: boolean; incomplete: boolean };
    if (!directoryDue) {
      directoryResult = { summary: DIRECTORY_NOT_RUN, saved: true, incomplete: false };
    } else if (Date.now() - startedAtMs + REVERIFY_DIRECTORY_BUDGET_MS <= REVERIFY_RUN_SOFT_LIMIT_MS) {
      directoryResult = await runDirectoryVerification(checkedAt, runId);
    } else {
      directorySkipped = true;
      directoryResult = { summary: DIRECTORY_NOT_RUN, saved: true, incomplete: false };
    }
    if (cutPublic > 0 || directorySkipped) {
      // 締め切りは storage エラーではない (503 にしない・lastOkAt は進める)。切った公開中は cursor で次の run の最初に回る。
      logger.warn('x402.reverify.deadline_cut', {
        runId,
        cutPublic,
        directorySkipped,
        elapsedMs: Date.now() - startedAtMs,
      });
    }
    // 公開中の巡回 (cursor.offset・連続失敗の数・quarantine) を決めるのは、公開中の枠 (index と公式) の storage エラーと
    // directory の snapshot の書込の失敗だけ: 公開待ちの record 1 件の失敗・削除済みの掃除 (cleanupError) の失敗が、公開中の
    // 掲載の巡回を止めない。応答の 503・warn・lastOkAt は今までどおり全部の対象で決める (公開待ちの失敗も監視に出す)。
    const publicStorageError =
      outcomes.some(
        (outcome) => outcome.pool === 'public' && outcome.storageError === true && outcome.cleanupError !== true,
      ) || !directoryResult.saved;
    const storageError =
      publicStorageError || pendingListFailed || outcomes.some((outcome) => outcome.storageError);
    const directoryPart =
      directoryResult.saved && directoryResult.summary.ran
        ? { directoryDate: today }
        : cursor.directoryDate
          ? { directoryDate: cursor.directoryDate }
          : {};
    // storage エラー中は cursor を進めない (取りこぼした record を次回もう一度見るため) が、
    // 同じ offset で永続的に失敗する record が 1 件あると cursor が永久に凍結し、その先の
    // record が二度と再検証されなくなる (B12)。3 回連続で同じ offset が失敗したら warn を出して
    // その batch を quarantine し、cursor を進めて巡回を再開する。
    const storageErrorStreak = publicStorageError
      ? (cursor.storageErrorStreak ?? 0) + 1
      : 0;
    const quarantined =
      publicStorageError && storageErrorStreak >= REVERIFY_STORAGE_ERROR_QUARANTINE;
    // 進める先は、この run で probe を始めた公開中の直後 (締め切りで切った分は次の run の最初に確かめる)。
    const nextOffset = nextReverifyOffset(selected.start, selected.total, startedPublic);
    if (quarantined) {
      logger.warn('x402.reverify.cursor_quarantined', {
        runId,
        offset: cursor.offset,
        nextOffset,
        streak: storageErrorStreak,
      });
    }
    // lastOkAt = storage エラーの無かった batch の開始時刻 (鮮度の心拍)。storage エラーの run は進めず直前の値を
    // 引き継ぐ。「200 を返した run」とは一致しない: cursor の SET が反映されたのに応答 (ack) だけ失敗した run は
    // 503 を返しても進み、cursor の保存より後の処理 (alert・lock の解放) の失敗も反映しない。鮮度の検査が見たいのは
    // 「batch が storage エラーなしで動いたか」なので、これで足りる。
    const lastOkPart = !storageError
      ? { lastOkAt: checkedAt }
      : cursor.lastOkAt
        ? { lastOkAt: cursor.lastOkAt }
        : {};
    const nextCursor =
      publicStorageError && !quarantined
        ? { offset: cursor.offset, ...directoryPart, storageErrorStreak, ...lastOkPart }
        : { offset: nextOffset, ...directoryPart, ...lastOkPart };
    const cursorSaved = await writeReverifyCursor(nextCursor);
    const summary = summarize(
      runId,
      outcomes,
      directoryResult.summary,
      { length: rotated?.length ?? null, selected: pendingCount },
      { cutPublic, directorySkipped, directoryIncomplete: directoryResult.incomplete },
    );
    // 接続先の診断 (ホスト名と採用 env 名のみ)。env を切り替えたつもりで旧プロキシに残っていた
    // 障害 (2026-09-06) で、応答から接続先が読めず特定に時間を要した。cron 認証の内側のみ。
    const kv = kvEndpointInfo();
    logger.info('x402.reverify.completed', {
      ...summary,
      storageError: storageError || !cursorSaved,
    });

    // どの対象の・どの段階の KV 操作が失敗したかを応答と warn に残す。summary だけでは
    // 「checked 9 / ok 9 なのに 503」の理由が読めず、原因特定に 3 日を要した (2026-09-06)。
    const storageFailures: StorageFailure[] = outcomes
      .filter((outcome) => outcome.storageError)
      .map((outcome) => ({
        target: targetLabel(outcome.target),
        stage: outcome.cleanupError ? 'cleanup' : outcome.checked ? 'apply' : 'read',
        detail: outcome.storageDetail ?? null,
      }));
    if (pendingListFailed) {
      storageFailures.push({ target: 'pending-list', stage: 'read', detail: null });
    }
    if (!directoryResult.saved) {
      storageFailures.push({ target: 'directory-snapshot', stage: 'write', detail: null });
    }
    if (!cursorSaved) {
      storageFailures.push({ target: 'cursor', stage: 'write', detail: null });
    }
    if (storageFailures.length > 0) {
      logger.warn('x402.reverify.storage_error', {
        runId,
        failures: storageFailures.slice(0, 20),
      });
    }

    const shouldAlert =
      summary.violations > 0 ||
      summary.transient > 0 ||
      summary.hidden > 0 ||
      summary.restored > 0 ||
      summary.directory.failed > 0;
    const webhookUrl = process.env.ALERT_WEBHOOK_URL;
    if (shouldAlert && webhookUrl) {
      const sent = await sendReverifyAlert(
        webhookUrl,
        alertMessage(summary, outcomes),
      );
      if (!sent) logger.warn('x402.reverify.alert_failed', { runId });
    }

    if (storageError || !cursorSaved) {
      return NextResponse.json(
        {
          ...summary,
          error: 'storage_unavailable',
          storageFailures: storageFailures.slice(0, 20),
          kv,
        },
        { status: 503 },
      );
    }
    return NextResponse.json({ ...summary, kv });
  } finally {
    await releaseReverifyLock(runId);
  }
}
