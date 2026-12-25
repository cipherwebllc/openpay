import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { deriveCheckoutGuards, type CheckoutGuardInput } from '@/lib/paymentFlowGuards/checkout';
import { derivePayGuards, type PayGuardInput } from '@/lib/paymentFlowGuards/pay';
import { deriveTipGuards, type TipGuardInput } from '@/lib/paymentFlowGuards/tip';
import {
  RelayIpRateLimitedError,
  RelayResponseUnknownError,
} from '@/lib/relay/relayResponseError';

type Policy = 'pay' | 'checkout' | 'tip';
type Route = 'standard' | 'relay-free' | 'relay-recover' | 'pimlico' | 'circle';
type HookState = {
  isRestoring?: boolean;
  isPending?: boolean;
  isUnknown?: boolean;
  isSuccess?: boolean;
  isFeeError?: boolean;
  hasActiveIntent?: boolean;
  pendingStoreUnavailable?: boolean;
  orderPaymentHold?: boolean;
  recoveryState?: 'auto' | 'exhausted' | null;
  data?: { success: boolean; pending?: boolean };
  error?: Error | null;
};
// submit readiness の入力 (flow 状態以外)。既定は「全て満たす」で、行ごとに 1 つずつ崩す。
type Readiness = {
  isConnected: boolean;
  wrongChain: boolean;
  saData: object | undefined;
  merchantReceives: bigint;
  customerPays: bigint;
  insufficientBalance: boolean;
  balanceLoading: boolean;
  merchantUnderflow: boolean;
  quoteReady: boolean;
  expired: boolean;
  timeMeasured: boolean;
  expiresAt: number | undefined;
  standardReady: boolean;
  preview: boolean;
  splitBlocked: boolean;
  circleRecheckReady: boolean;
  amountRecalled: boolean;
};
type State = {
  standard?: HookState;
  relay?: HookState;
  gasless?: HookState;
  ownsStandardAttempt?: boolean;
  crossChainLocked?: boolean;
  crossChainResult?: object;
  orderAdmissionPending?: boolean;
  arcScannedScope?: string;
  // A-1: 既定は Arc・CCTP の中断記録なし (既存の表の値を変えない)。
  chain?: string;
  cctpResumeSaved?: boolean;
  // A-2: Checkout だけが読む (受注を OpenPay 自身の notify へ送る会計か)。既定は送らない (既存の表の値を変えない)。
  sendsOrderNotify?: boolean;
  ready?: Partial<Readiness>;
};
type Guards = { flowPending: boolean; settledNoRetry: boolean; gaslessStoreUnavailable: boolean };
type Submit = { canSubmit: boolean; paymentReady?: boolean };
// フォームが banner・エラー表示・ボタン文言に使う policy の出力 (R14 review N1)。Checkout は
// directFlowPending / directSettledNoRetry を持たない。relayIpRateLimited は有無だけを見る。
const UI_FIELDS = {
  pay: ['relayAmbiguous', 'gaslessAmbiguous', 'relayIpRateLimited', 'directFlowPending', 'gasQuoteReady', 'directSettledNoRetry'],
  checkout: ['relayAmbiguous', 'gaslessAmbiguous', 'relayIpRateLimited', 'gasQuoteReady'],
  tip: ['relayAmbiguous', 'gaslessAmbiguous', 'relayIpRateLimited', 'directFlowPending', 'gasQuoteReady', 'directSettledNoRetry'],
} as const;
type Evaluated = Guards & Submit & { ui: Record<string, boolean> };
const POLICY_FN = { pay: 'derivePayGuards', checkout: 'deriveCheckoutGuards', tip: 'deriveTipGuards' } as const;

function uiOf(policy: Policy, result: Record<string, unknown>): Record<string, boolean> {
  return Object.fromEntries(UI_FIELDS[policy].map((name) => [
    name,
    name === 'relayIpRateLimited' ? result[name] != null : result[name] === true,
  ]));
}

const READY: Readiness = {
  isConnected: true,
  wrongChain: false,
  saData: {},
  merchantReceives: 1n,
  customerPays: 1n,
  insufficientBalance: false,
  balanceLoading: false,
  merchantUnderflow: false,
  quoteReady: true,
  expired: false,
  timeMeasured: true,
  expiresAt: undefined,
  standardReady: true,
  preview: false,
  splitBlocked: false,
  circleRecheckReady: false,
  amountRecalled: false,
};

// R14 で 3 フォームの判定式は lib/paymentFlowGuards/{pay,checkout,tip}.ts へ式を変えずに移った
// (移動前は component の inline 宣言を parse して評価していた・真理値表は移動前と同一)。ここでは
// 各フォームの policy を直接呼ぶ。React の render・hook・wallet・storage・network は介さない。
// component 側が policy を呼び、判定を再び inline 化していないことも併せて固定する。
function readPolicy(policy: Policy): (input: ReturnType<typeof buildInput>) => Evaluated {
  const component = { pay: 'PaymentForm', checkout: 'CheckoutForm', tip: 'TipForm' }[policy];
  const filename = `components/${component}.tsx`;
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const inline: string[] = [];
  const calls: ts.CallExpression[] = [];
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
      && ['flowPending', 'settledNoRetry', 'gaslessStoreUnavailable', 'gaslessResendBlocked', 'canSubmit', 'paymentReady'].includes(node.name.text)) {
      inline.push(node.name.text);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === POLICY_FN[policy]) {
      calls.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(inline).toEqual([]);
  expectShorthandCallSite(policy, source, calls);
  return (input) => callPolicy(policy, input);
}

// 呼び出し側の配線も固定する (R14 review S1): 引数は component の同名変数をそのまま渡す shorthand
// だけにし (`standardReady: true` のような固定値・別名の差し込みを禁止)、渡す名前の集合は policy の
// 引数と一致させる。移動前は inline 式が component の変数を直接読んでいたのと同じ束縛になる。
function expectShorthandCallSite(policy: Policy, source: ts.SourceFile, calls: ts.CallExpression[]) {
  expect(calls).toHaveLength(1);
  const [arg] = calls[0].arguments;
  if (!arg || !ts.isObjectLiteralExpression(arg)) throw new Error(`${POLICY_FN[policy]} must take one object literal`);
  expect(arg.properties.filter((p) => !ts.isShorthandPropertyAssignment(p)).map((p) => p.getText(source))).toEqual([]);
  const policyFile = `lib/paymentFlowGuards/${policy}.ts`;
  const policySource = ts.createSourceFile(policyFile, readFileSync(policyFile, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const fn = policySource.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === POLICY_FN[policy]);
  const pattern = fn?.parameters[0]?.name;
  if (!pattern || !ts.isObjectBindingPattern(pattern)) throw new Error(`${POLICY_FN[policy]} must destructure its input`);
  const parameters = pattern.elements.map((element) => element.name.getText(policySource));
  expect(arg.properties.map((p) => p.name!.getText(source)).sort()).toEqual(parameters.sort());
}

// input は policy ごとの型に `satisfies` で照合する (R14 review N2): policy 側の入力の形が変わると
// buildInput が tsc で落ち、名前ずれで undefined が黙って流れ込まない。
function callPolicy(policy: Policy, input: ReturnType<typeof buildInput>): Evaluated {
  if (policy === 'pay') {
    const result = derivePayGuards(input satisfies PayGuardInput);
    const { flowPending, settledNoRetry, gaslessStoreUnavailable, canSubmit } = result;
    return { flowPending, settledNoRetry, gaslessStoreUnavailable, canSubmit, ui: uiOf(policy, result) };
  }
  if (policy === 'checkout') {
    const result = deriveCheckoutGuards(input satisfies CheckoutGuardInput);
    const { flowPending, settledNoRetry, gaslessStoreUnavailable, canSubmit, paymentReady } = result;
    return { flowPending, settledNoRetry, gaslessStoreUnavailable, canSubmit, paymentReady, ui: uiOf(policy, result) };
  }
  const result = deriveTipGuards(input satisfies TipGuardInput);
  const { flowPending, settledNoRetry, gaslessStoreUnavailable, canSubmit } = result;
  return { flowPending, settledNoRetry, gaslessStoreUnavailable, canSubmit, ui: uiOf(policy, result) };
}

function buildInput(route: Route, state: State = {}) {
  const ready = { ...READY, ...state.ready };
  return {
    isStandard: route === 'standard',
    useRelay: route === 'relay-free' || route === 'relay-recover',
    standard: { isRestoring: false, isPending: false, isUnknown: false, isFeeError: false, isSuccess: false, hasActiveIntent: false, data: undefined, ...state.standard },
    relay: { error: null, recoveryState: null, isRestoring: false, isPending: false, hasActiveIntent: false, orderPaymentHold: false, ...state.relay },
    gasless: { isPending: false, isUnknown: false, pendingStoreUnavailable: false, ...state.gasless },
    ownsStandardAttempt: state.ownsStandardAttempt ?? false,
    crossChainLocked: state.crossChainLocked ?? false,
    crossChainResult: state.crossChainResult,
    orderAdmissionPending: state.orderAdmissionPending ?? false,
    params: { token: 'usdc', chain: state.chain ?? 'arc', expiresAt: ready.expiresAt },
    address: '0x1111111111111111111111111111111111111111',
    preview: ready.preview,
    arcScannedScope: state.arcScannedScope ?? 'scanned',
    arcRecoveryScope: 'scanned',
    cctpResumeSaved: state.cctpResumeSaved ?? false,
    isConnected: ready.isConnected,
    wrongChain: ready.wrongChain,
    saData: ready.saData,
    breakdown: { merchantReceives: ready.merchantReceives, customerPays: ready.customerPays },
    insufficientBalance: ready.insufficientBalance,
    balanceLoading: ready.balanceLoading,
    merchantUnderflow: ready.merchantUnderflow,
    sendsOrderNotify: state.sendsOrderNotify ?? false,
    activeQuote: { data: ready.quoteReady ? {} : undefined },
    expired: ready.expired,
    timeMeasured: ready.timeMeasured,
    standardReady: ready.standardReady,
    splitBlocked: ready.splitBlocked,
    circleRecheckReady: ready.circleRecheckReady,
    amountRecalled: ready.amountRecalled,
  };
}

function readDerivePaymentFlowGuards(policy: Policy) {
  const evaluate = readPolicy(policy);
  return (route: Route, state: State = {}): Guards => {
    const { flowPending, settledNoRetry, gaslessStoreUnavailable } = evaluate(buildInput(route, state));
    return { flowPending, settledNoRetry, gaslessStoreUnavailable };
  };
}

function readDeriveSubmit(policy: Policy) {
  const evaluate = readPolicy(policy);
  return (route: Route, state: State = {}): Submit => {
    const { canSubmit, paymentReady } = evaluate(buildInput(route, state));
    return policy === 'checkout' ? { canSubmit, paymentReady } : { canSubmit };
  };
}

// Columns are standard / relay (free + recover) / gasless (Pimlico + Circle).
// O = open, P = pending, L = no retry, B = both. First run against all three
// pre-F8 forms; only Tip's approved relay-latch cells were then updated. Other
// policy differences (including restored standard success) stay pinned.
// Single-signal rows intentionally decouple hook flags to pin each guard input.
// The coupled rows below also pin reachable relay states with an active intent;
// in particular, the real IP-limit state blocks Tip's standard route too.
type Row = { name: string; state: State; pay: string; tip?: string; checkout?: string };
const rows: Row[] = [
  { name: 'idle', state: {}, pay: 'OOO' },
  { name: 'relay storage restoring', state: { relay: { isRestoring: true } }, pay: 'PPP' },
  { name: 'relay auto recovery', state: { relay: { recoveryState: 'auto' } }, pay: 'BBB' },
  { name: 'relay response unknown before recovery state', state: { relay: { error: new RelayResponseUnknownError() } }, pay: 'BBB' },
  { name: 'relay exhausted recovery', state: { relay: { recoveryState: 'exhausted' } }, pay: 'BBB' },
  { name: 'relay active intent without ambiguity', state: { relay: { hasActiveIntent: true } }, pay: 'LLL' },
  { name: 'relay signing', state: { relay: { isPending: true } }, pay: 'OPO' },
  { name: 'relay settled', state: { relay: { data: { success: true } } }, pay: 'OLO' },
  { name: 'relay broadcast pending', state: { relay: { data: { success: false, pending: true }, hasActiveIntent: true } }, pay: 'LLL' },
  { name: 'relay IP limit', state: { relay: { error: new RelayIpRateLimitedError(45) } }, pay: 'LLL', tip: 'OLO' },
  { name: 'relay auto recovery with active intent', state: { relay: { recoveryState: 'auto', isPending: true, hasActiveIntent: true } }, pay: 'BBB' },
  { name: 'relay response unknown with active intent', state: { relay: { error: new RelayResponseUnknownError(), hasActiveIntent: true } }, pay: 'BBB' },
  { name: 'relay exhausted recovery with active intent', state: { relay: { recoveryState: 'exhausted', error: new RelayResponseUnknownError(), hasActiveIntent: true } }, pay: 'BBB' },
  { name: 'relay IP limit with active intent', state: { relay: { error: new RelayIpRateLimitedError(45), hasActiveIntent: true } }, pay: 'LLL' },
  { name: 'relay rejected', state: { relay: { error: new Error('rate_limited') } }, pay: 'OOO' },
  { name: 'relay reverted', state: { relay: { data: { success: false } } }, pay: 'OOO' },
  { name: 'standard restoring', state: { standard: { isRestoring: true } }, pay: 'PPP', tip: 'POO' },
  { name: 'standard pending', state: { standard: { isPending: true } }, pay: 'POO' },
  { name: 'standard active intent', state: { standard: { hasActiveIntent: true } }, pay: 'LLL', tip: 'LOO' },
  { name: 'standard unknown', state: { standard: { isUnknown: true } }, pay: 'LOO', tip: 'BOO' },
  { name: 'standard fee error', state: { standard: { isFeeError: true } }, pay: 'LOO' },
  { name: 'standard owned success', state: { standard: { isSuccess: true, data: { success: true } }, ownsStandardAttempt: true }, pay: 'LOO' },
  { name: 'standard restored success permits a new tip', state: { standard: { isSuccess: true, data: { success: true } } }, pay: 'LOO', tip: 'OOO' },
  { name: 'gasless pending', state: { gasless: { isPending: true } }, pay: 'OOP' },
  { name: 'gasless unknown', state: { gasless: { isUnknown: true } }, pay: 'BBB', tip: 'OOB' },
  { name: 'gasless settled', state: { gasless: { data: { success: true } } }, pay: 'LLL', tip: 'OOL' },
  { name: 'gasless reverted', state: { gasless: { data: { success: false } } }, pay: 'OOO' },
  { name: 'cross-chain executing', state: { crossChainLocked: true }, pay: 'PPP', checkout: 'OOO' },
  { name: 'cross-chain settled', state: { crossChainResult: {} }, pay: 'LLL', checkout: 'OOO' },
  { name: 'Arc recovery scan', state: { arcScannedScope: 'unscanned' }, pay: 'PPP', checkout: 'OOO' },
  { name: 'order admission', state: { orderAdmissionPending: true }, pay: 'OOO', checkout: 'PPP' },
];

describe.each(['pay', 'checkout', 'tip'] as const)('%s payment flow guard truth table', (policy) => {
  const derive = readDerivePaymentFlowGuards(policy);
  describe.each(['standard', 'relay-free', 'relay-recover', 'pimlico', 'circle'] as const)('%s', (route) => {
    const column = route === 'standard' ? 0 : route.startsWith('relay') ? 1 : 2;
    it.each(rows)('$name', (row) => {
      const expected = (row[policy] ?? row.pay)[column];
      expect(derive(route, row.state)).toEqual({
        flowPending: expected === 'P' || expected === 'B',
        settledNoRetry: expected === 'L' || expected === 'B',
        gaslessStoreUnavailable: false,
      });
    });
    it('pending-store failure blocks only gasless, separately from an ambiguous payment', () => {
      expect(derive(route, { gasless: { pendingStoreUnavailable: true } })).toEqual({
        flowPending: false,
        settledNoRetry: false,
        gaslessStoreUnavailable: column === 2,
      });
    });
  });
});

// 確認中の支払い (gasless.isUnknown) があり、かつその支払いを送り直す前に端末へ保存できない
// (gasless.pendingStoreUnavailable) ときだけ、gasless の route で gaslessResendBlocked が立つ。フォームは
// 「記録を保存できません」の欄の本文をこれで選ぶ (通常送信の案内 → 「送り直せません」)。表示だけに使う値で、
// 既存の出力 (flowPending・settledNoRetry・gaslessStoreUnavailable・canSubmit) は変えない。
// Pay / Checkout の gaslessAmbiguous は route で絞っていない (確認中は通常決済・relay も閉じる) ので、
// 通常決済・relay の route で立たないことを route ごとに固定する。
function resendBlockedOf(policy: Policy, route: Route, state: State): boolean {
  const input = buildInput(route, state);
  if (policy === 'pay') return derivePayGuards(input satisfies PayGuardInput).gaslessResendBlocked;
  if (policy === 'checkout') return deriveCheckoutGuards(input satisfies CheckoutGuardInput).gaslessResendBlocked;
  return deriveTipGuards(input satisfies TipGuardInput).gaslessResendBlocked;
}

describe.each(['pay', 'checkout', 'tip'] as const)('%s gaslessResendBlocked: an unresolved gasless payment that cannot be re-sent', (policy) => {
  const derive = readDerivePaymentFlowGuards(policy);
  const submit = readDeriveSubmit(policy);
  const BOTH: State = { gasless: { isUnknown: true, pendingStoreUnavailable: true } };
  describe.each(['standard', 'relay-free', 'relay-recover', 'pimlico', 'circle'] as const)('%s', (route) => {
    const gaslessRoute = route === 'pimlico' || route === 'circle';
    it('is set only on the gasless route when the payment is unresolved and the store is unavailable', () => {
      expect(resendBlockedOf(policy, route, BOTH)).toBe(gaslessRoute);
    });
    it('stays off with only an unresolved payment', () => {
      expect(resendBlockedOf(policy, route, { gasless: { isUnknown: true } })).toBe(false);
    });
    it('stays off with only an unavailable store', () => {
      expect(resendBlockedOf(policy, route, { gasless: { pendingStoreUnavailable: true } })).toBe(false);
    });
    it('stays off when idle', () => {
      expect(resendBlockedOf(policy, route, {})).toBe(false);
    });
    it('leaves the existing guards as they were for the combined state', () => {
      // Pay / Checkout は確認中を全 route で閉じる。Tip は gasless の route だけ (上の表の gasless unknown の行と同じ)。
      const locked = policy === 'tip' ? gaslessRoute : true;
      expect(derive(route, BOTH)).toEqual({
        flowPending: locked,
        settledNoRetry: locked,
        gaslessStoreUnavailable: gaslessRoute,
      });
      expect(submit(route, BOTH).canSubmit).toBe(!locked);
    });
    it('is off for every row of the two truth tables (no row sets both flags)', () => {
      for (const row of [...rows, ...submitRows]) {
        expect(resendBlockedOf(policy, route, row.state), row.name).toBe(false);
      }
    });
  });
});

// R14 (Phase 6) で policy を外へ移す前に、移動前のコードで捕捉した submit 可否の真理値表。
// 列は上と同じ standard / relay / gasless。1 = 送信可、0 = 不可。pay の値を既定とし、
// フォーム固有の差 (Tip の route 限定ロック・Checkout の注文受付と同一店舗 hold・Pay の FX 期限)
// だけを tip / checkout 列で上書きする。checkoutReady は Checkout の paymentReady
// (admission の await 後に onSubmit が読む readiness) で、既定は checkout 列と同じ。
type SubmitRow = { name: string; state: State; pay: string; tip?: string; checkout?: string; checkoutReady?: string };
const submitRows: SubmitRow[] = [
  // readiness: 1 つずつ崩す
  { name: 'all ready', state: {}, pay: '111' },
  { name: 'wallet disconnected', state: { ready: { isConnected: false } }, pay: '000' },
  { name: 'wrong chain', state: { ready: { wrongChain: true } }, pay: '000' },
  { name: 'smart account not ready', state: { ready: { saData: undefined } }, pay: '110' },
  { name: 'Tip standard engine not loaded', state: { ready: { standardReady: false } }, pay: '111', tip: '011' },
  { name: 'merchant receives zero', state: { ready: { merchantReceives: 0n } }, pay: '000' },
  { name: 'customer pays zero', state: { ready: { customerPays: 0n } }, pay: '000' },
  { name: 'insufficient balance', state: { ready: { insufficientBalance: true } }, pay: '000' },
  { name: 'balance still loading', state: { ready: { balanceLoading: true } }, pay: '000' },
  { name: 'gas quote pending', state: { ready: { quoteReady: false } }, pay: '110' },
  { name: 'merchant underflow', state: { ready: { merchantUnderflow: true } }, pay: '000', tip: '111' },
  { name: 'FX QR expired', state: { ready: { expired: true } }, pay: '000', tip: '111', checkout: '111' },
  { name: 'FX QR before time is measured', state: { ready: { expiresAt: 1_800_000_000_000, timeMeasured: false } }, pay: '000', tip: '111', checkout: '111' },
  { name: 'FX QR after time is measured', state: { ready: { expiresAt: 1_800_000_000_000 } }, pay: '111' },
  { name: 'no FX expiry before time is measured', state: { ready: { timeMeasured: false } }, pay: '111' },
  // split つきの QR を JPYC・通常決済で払う組み合わせ (PaymentForm の splitBlock)。Pay だけが split を持つ。
  { name: 'split QR on JPYC or standard', state: { ready: { splitBlocked: true } }, pay: '000', tip: '111', checkout: '111' },
  { name: 'Tip preview', state: { ready: { preview: true } }, pay: '111', tip: '000' },
  { name: 'same-merchant order payment hold', state: { relay: { orderPaymentHold: true } }, pay: '111', checkout: '000' },
  // post-await admission: 受付中は canSubmit だけが閉じ、await 後に読む paymentReady は開いたまま
  { name: 'order admission in flight', state: { orderAdmissionPending: true }, pay: '111', checkout: '000', checkoutReady: '111' },
  { name: 'order admission in flight then wallet disconnected', state: { orderAdmissionPending: true, ready: { isConnected: false } }, pay: '000' },
  { name: 'order admission in flight then chain switched', state: { orderAdmissionPending: true, ready: { wrongChain: true } }, pay: '000' },
  { name: 'order admission in flight then same-merchant hold', state: { orderAdmissionPending: true, relay: { orderPaymentHold: true } }, pay: '111', checkout: '000' },
  // duplicate submit: 1 回目の click を hook が受け取った直後の状態
  { name: 'duplicate submit: standard in flight', state: { standard: { isPending: true } }, pay: '011' },
  { name: 'duplicate submit: relay signing', state: { relay: { isPending: true } }, pay: '101' },
  { name: 'duplicate submit: relay intent persisted before response', state: { relay: { isPending: true, hasActiveIntent: true } }, pay: '000' },
  { name: 'duplicate submit: gasless in flight', state: { gasless: { isPending: true } }, pay: '110' },
  { name: 'duplicate submit: cross-chain executing', state: { crossChainLocked: true }, pay: '000', checkout: '111' },
  // mixed pending state: 別経路の hook に未解決の状態が残ったまま route が変わった
  { name: 'mixed: relay settled, other route selected', state: { relay: { data: { success: true } } }, pay: '101' },
  { name: 'mixed: standard pending while relay restoring', state: { standard: { isPending: true }, relay: { isRestoring: true } }, pay: '000' },
  { name: 'mixed: gasless pending while relay IP limited', state: { gasless: { isPending: true }, relay: { error: new RelayIpRateLimitedError(45) } }, pay: '000', tip: '100' },
  { name: 'mixed: standard unknown and gasless settled', state: { standard: { isUnknown: true }, gasless: { data: { success: true } } }, pay: '000', tip: '010' },
  { name: 'mixed: gasless unknown, relay selected', state: { gasless: { isUnknown: true } }, pay: '000', tip: '110' },
  { name: 'mixed: relay broadcast pending and standard fee error', state: { relay: { data: { success: false, pending: true } }, standard: { isFeeError: true } }, pay: '001' },
  { name: 'mixed: gasless store unavailable and relay signing', state: { gasless: { pendingStoreUnavailable: true }, relay: { isPending: true } }, pay: '100' },
  // restored state: 同一タブの storage から復元された状態
  { name: 'restored: relay restoring on mount', state: { relay: { isRestoring: true } }, pay: '000' },
  { name: 'restored: relay intent in auto recovery', state: { relay: { hasActiveIntent: true, recoveryState: 'auto' } }, pay: '000' },
  { name: 'restored: standard restoring on mount', state: { standard: { isRestoring: true } }, pay: '000', tip: '011' },
  { name: 'restored: standard active intent', state: { standard: { hasActiveIntent: true } }, pay: '000', tip: '011' },
  { name: 'restored: standard success from another attempt', state: { standard: { isSuccess: true, data: { success: true } } }, pay: '011', tip: '111' },
  { name: 'restored: standard success owned by this form', state: { standard: { isSuccess: true, data: { success: true } }, ownsStandardAttempt: true }, pay: '011' },
  { name: 'restored: gasless unresolved UserOperation', state: { gasless: { isUnknown: true } }, pay: '000', tip: '110' },
  { name: 'restored: gasless pending store unreadable', state: { gasless: { pendingStoreUnavailable: true } }, pay: '110' },
  { name: 'restored: cross-chain result', state: { crossChainResult: {} }, pay: '000', checkout: '111' },
  { name: 'restored: Arc recovery scan not finished', state: { arcScannedScope: 'unscanned' }, pay: '000', checkout: '111' },
];

describe.each(['pay', 'checkout', 'tip'] as const)('%s submit readiness truth table', (policy) => {
  const derive = readDeriveSubmit(policy);
  describe.each(['standard', 'relay-free', 'relay-recover', 'pimlico', 'circle'] as const)('%s', (route) => {
    const column = route === 'standard' ? 0 : route.startsWith('relay') ? 1 : 2;
    it.each(submitRows)('$name', (row) => {
      const expected = (row[policy] ?? row.pay)[column] === '1';
      const actual = derive(route, row.state);
      if (policy === 'checkout') {
        const ready = (row.checkoutReady ?? row.checkout ?? row.pay)[column] === '1';
        expect(actual).toEqual({ canSubmit: expected, paymentReady: ready });
      } else {
        expect(actual).toEqual({ canSubmit: expected });
      }
    });
  });
});

// R14 review N1: フォームが表示に使う policy の出力 (Tip の route 限定の gaslessAmbiguous 等) を、
// 上の 2 表の全行 × 全 route で固定する。snapshot は移動前のコード (776e6c85 の inline 宣言) で捕捉した。
describe.each(['pay', 'checkout', 'tip'] as const)('%s UI outputs', (policy) => {
  it('pins the fields the form renders from', () => {
    const evaluate = readPolicy(policy);
    const table: Record<string, string> = {};
    for (const route of ['standard', 'relay-free', 'relay-recover', 'pimlico', 'circle'] as const) {
      for (const [kind, list] of [['flow', rows], ['submit', submitRows]] as const) {
        for (const row of list) {
          const { ui } = evaluate(buildInput(route, row.state));
          table[`${route} | ${kind} | ${row.name}`] = Object.entries(ui).map(([name, value]) => `${name}=${value ? 1 : 0}`).join(' ');
        }
      }
    }
    expect(table).toMatchSnapshot();
  });
});

// 通常決済・relay の画面で確かめ直したガスレスの支払いの成功: 今の経路の支払いの状態によらず、「支払う」を閉じて結果の欄を別に出す。
// ガスレスの画面では立たない (完了の欄がそのまま出る)。/pay は、前に始めた別チェーン払いの続きを止める directSettledNoRetry には入れない。
describe.each(['pay', 'checkout'] as const)('%s gaslessSettledElsewhere: a gasless payment confirmed from another route', (policy) => {
  const guards = (route: Route, state: State) =>
    policy === 'pay' ? derivePayGuards(buildInput(route, state)) : deriveCheckoutGuards(buildInput(route, state));
  const gasless = { data: { success: true } };
  it.each(['standard', 'relay-free', 'relay-recover', 'pimlico', 'circle'] as const)('%s', (route) => {
    const elsewhere = route === 'standard' || route.startsWith('relay');
    expect(guards(route, {}).gaslessSettledElsewhere).toBe(false);
    expect(guards(route, { gasless: { data: { success: false } } }).gaslessSettledElsewhere).toBe(false);
    const others: State[] = [{}, { standard: { isFeeError: true } }, { standard: { isUnknown: true } }, { relay: { recoveryState: 'exhausted' } }, { relay: { data: { success: false } } }];
    for (const other of others) {
      const result = guards(route, { ...other, gasless });
      expect(result.gaslessSettledElsewhere).toBe(elsewhere);
      expect(result.settledNoRetry).toBe(true);
      expect(result.canSubmit).toBe(false);
    }
    if (policy === 'pay') expect(derivePayGuards(buildInput(route, { gasless })).directSettledNoRetry).toBe(!elsewhere);
  });
});

// A-1: Arc 以外の USDC でも、CCTP の中断記録がこのブラウザにあれば、子 (CrossChainHint) が走査して
// 報告するまで直接送金を閉じる。記録が無い・子が報告済みなら従来どおり (Arc の待ちは上の表で固定)。
// Checkout は CrossChainHint を持たないので対象外。
describe.each(['pay', 'tip'] as const)('%s waits for the CCTP recovery scan when a resume record is saved', (policy) => {
  const derive = readDerivePaymentFlowGuards(policy);
  const submit = readDeriveSubmit(policy);
  const cases: { name: string; state: State; blocked: boolean }[] = [
    { name: 'saved record, child not reported yet', state: { chain: 'polygon', cctpResumeSaved: true, arcScannedScope: 'unscanned' }, blocked: true },
    { name: 'saved record, child reported for this scope', state: { chain: 'polygon', cctpResumeSaved: true }, blocked: false },
    { name: 'no saved record, child not reported yet', state: { chain: 'polygon', arcScannedScope: 'unscanned' }, blocked: false },
    { name: 'saved record in Tip preview', state: { chain: 'polygon', cctpResumeSaved: true, arcScannedScope: 'unscanned', ready: { preview: true } }, blocked: policy === 'pay' },
  ];
  describe.each(['standard', 'relay-free', 'pimlico'] as const)('%s', (route) => {
    it.each(cases)('$name', ({ state, blocked }) => {
      if (policy === 'tip' && state.ready?.preview) {
        // preview は送信しない (canSubmit=false は既存の行)。待ちの条件からも外れることだけを見る。
        expect(derive(route, state).flowPending).toBe(false);
        return;
      }
      expect(derive(route, state).flowPending).toBe(blocked);
      expect(submit(route, state).canSubmit).toBe(!blocked);
    });
  });
});

// 第 9 回レビュー A-2: 受注を OpenPay 自身の notify へ送る会計は、店の受取が受注の下限 (1 JPYC) 未満なら送信を閉じる
// (notify は 422 で受注に残さない)。受取 0 は既存の `> 0n` の行 (理由は merchantUnderflow) のまま。受注を送らない会計は
// 従来どおり。境界はリテラルの 1 JPYC で固定する (下限の定数が動いたら、承認済みの文言「1 JPYC 未満」も見直すため)。
describe('checkout closes order payments whose shop receipt is below the 1 JPYC order floor', () => {
  // CheckoutForm が sendsOrderNotify を shorthand で渡していること (配線) は上の表の readPolicy が確かめる。
  const ONE_JPYC = 10n ** 18n;
  const cases = [
    { name: 'order, shop receives 0.99 JPYC', sendsOrderNotify: true, merchantReceives: ONE_JPYC - 10n ** 16n, blocked: true },
    { name: 'order, shop receives 1 JPYC minus 1 wei', sendsOrderNotify: true, merchantReceives: ONE_JPYC - 1n, blocked: true },
    { name: 'order, shop receives exactly 1 JPYC', sendsOrderNotify: true, merchantReceives: ONE_JPYC, blocked: false },
    { name: 'order, shop receives 2970 JPYC', sendsOrderNotify: true, merchantReceives: 2_970n * ONE_JPYC, blocked: false },
    { name: 'not an order, shop receives 0.5 JPYC', sendsOrderNotify: false, merchantReceives: ONE_JPYC / 2n, blocked: false },
    { name: 'not an order, shop receives 1 wei', sendsOrderNotify: false, merchantReceives: 1n, blocked: false },
  ];
  describe.each(['standard', 'relay-free', 'relay-recover', 'pimlico', 'circle'] as const)('%s', (route) => {
    it.each(cases)('$name', ({ sendsOrderNotify, merchantReceives, blocked }) => {
      const result = deriveCheckoutGuards(
        buildInput(route, { sendsOrderNotify, ready: { merchantReceives } }) satisfies CheckoutGuardInput,
      );
      expect(result.orderBelowDustFloor).toBe(blocked);
      expect(result.paymentReady).toBe(!blocked);
      expect(result.canSubmit).toBe(!blocked);
    });
    it('order with a zero shop receipt stays on the existing zero check without the floor reason', () => {
      const result = deriveCheckoutGuards(
        buildInput(route, { sendsOrderNotify: true, ready: { merchantReceives: 0n } }) satisfies CheckoutGuardInput,
      );
      expect(result.orderBelowDustFloor).toBe(false);
      expect(result.paymentReady).toBe(false);
    });
  });
});

// 前に送った USDC ガスレスの支払いを確かめ直す押下 (Pay)。緩めるのは、新しく払うときだけに要る条件。
describe('pay: 確かめ直しの押下で緩める条件', () => {
  const submit = readDeriveSubmit('pay');
  const PAY_ONLY: Partial<Readiness>[] = [
    { insufficientBalance: true }, { balanceLoading: true }, { quoteReady: false }, { merchantUnderflow: true },
    { merchantReceives: 0n }, { expired: true, expiresAt: 1 },
  ];
  it.each(PAY_ONLY)('%o は、確かめ直しでは止めない', (ready) => {
    expect(submit('circle', { ready }).canSubmit).toBe(false);
    expect(submit('circle', { ready: { ...ready, circleRecheckReady: true } }).canSubmit).toBe(true);
  });
  const STILL: State[] = [
    { ready: { isConnected: false } }, { ready: { wrongChain: true } }, { ready: { saData: undefined } },
    { ready: { splitBlocked: true } }, { ready: { timeMeasured: false, expiresAt: 1 } },
    { gasless: { isPending: true } }, { gasless: { data: { success: true } } }, { gasless: { isUnknown: true } },
    { gasless: { pendingStoreUnavailable: true } }, { crossChainLocked: true }, { crossChainResult: {} },
  ];
  it.each(STILL)('%o は、確かめ直しでも止める', (state) => {
    expect(submit('circle', { ...state, ready: { ...state.ready, circleRecheckReady: true } }).canSubmit).toBe(false);
  });
});

// Tip も同じ。期限・着金の不足・分配は Tip に無い。
describe('tip: 確かめ直しの押下で緩める条件', () => {
  const submit = readDeriveSubmit('tip');
  const NEW_ONLY: Partial<Readiness>[] = [
    { insufficientBalance: true }, { balanceLoading: true }, { quoteReady: false }, { amountRecalled: true },
  ];
  it.each(NEW_ONLY)('%o は、確かめ直しでは止めない', (ready) => {
    expect(submit('circle', { ready }).canSubmit).toBe(false);
    expect(submit('circle', { ready: { ...ready, circleRecheckReady: true } }).canSubmit).toBe(true);
  });
  const STILL: State[] = [
    { ready: { isConnected: false } }, { ready: { wrongChain: true } }, { ready: { saData: undefined } }, { ready: { preview: true } },
    { ready: { merchantReceives: 0n } }, { ready: { customerPays: 0n } },
    { gasless: { isPending: true } }, { gasless: { data: { success: true } } }, { gasless: { isUnknown: true } },
    { gasless: { pendingStoreUnavailable: true } }, { crossChainLocked: true }, { crossChainResult: {} },
  ];
  it.each(STILL)('%o は、確かめ直しでも止める', (state) => {
    expect(submit('circle', { ...state, ready: { ...state.ready, circleRecheckReady: true } }).canSubmit).toBe(false);
  });
});

// Checkout は、注文の受付の途中と、同じ店の確認中の注文でも止める。
describe('checkout: 確かめ直しの押下で緩める条件', () => {
  const submit = readDeriveSubmit('checkout');
  const NEW_ONLY: Partial<Readiness>[] = [
    { insufficientBalance: true }, { balanceLoading: true }, { quoteReady: false }, { merchantUnderflow: true },
    { merchantReceives: 0n }, { customerPays: 0n },
  ];
  it.each(NEW_ONLY)('%o は、確かめ直しでは止めない', (ready) => {
    expect(submit('circle', { ready })).toEqual({ canSubmit: false, paymentReady: false });
    expect(submit('circle', { ready: { ...ready, circleRecheckReady: true } })).toEqual({ canSubmit: true, paymentReady: true });
  });
  const STILL: State[] = [
    { ready: { isConnected: false } }, { ready: { wrongChain: true } }, { ready: { saData: undefined } },
    { gasless: { isPending: true } }, { gasless: { data: { success: true } } }, { gasless: { isUnknown: true } },
    { gasless: { pendingStoreUnavailable: true } }, { relay: { orderPaymentHold: true } }, { orderAdmissionPending: true },
  ];
  it.each(STILL)('%o は、確かめ直しでも止める', (state) => {
    expect(submit('circle', { ...state, ready: { ...state.ready, circleRecheckReady: true } }).canSubmit).toBe(false);
  });
});
