'use client';

// お店の端末のガス用ウォレットの状態 (保存状態・チェーンごとの残高・ガス価格) と操作 (作る・消す・残りを戻す)。
// 鍵 (アドレス) は 1 つで、対象のチェーン (lib/storeDevicePayment.ts の storeDeviceChainIds) すべてで使う。
// 鍵は lib/storeGasWallet.ts が端末の localStorage にだけ置き、ここでは state にも戻り値にも載せない
// (送る直前に readStoreGasWalletKey で読む)。通信は RPC (残高/ガス価格/コードの読み取りと署名済み tx の
// 送信) だけで、鍵そのものはどこにも送らない。作る・消す・送るは Web Locks で別タブと直列化する。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  isAddress,
  zeroAddress,
  type Address,
  type Chain,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { chainObjectForId, transportForChain } from '@/lib/chains';
import { storeDeviceChainIds, storeGasWalletChainIds } from '@/lib/storeDevicePayment';
import {
  STORE_GAS_TOPUP_KEY,
  TOPUP_APPROVAL_TTL_MS,
  TOPUP_SENT_TTL_MS,
  checkStoreGasTopUpNonce,
  finishStoreGasTopUp,
  liveStoreGasTopUps,
  markStoreGasTopUpSuspect,
  noteStoreGasTopUpSender,
  onStoreGasTopUpChange,
  readStoreGasTopUpSender,
  resolveStoreGasTopUp,
  staleStoreGasTopUps,
  type StoreGasTopUpRecord,
} from '@/lib/storeGasTopUp';
import {
  STORE_GAS_WITHDRAW_KEY,
  WITHDRAW_BLOCK_TTL_MS,
  clearStoreGasWithdraws,
  finishStoreGasWithdraw,
  noteStoreGasWithdraw,
  onStoreGasWithdrawChange,
  pendingStoreGasWithdraws,
  type StoreGasWithdrawRecord,
} from '@/lib/storeGasWithdraw';
import {
  STORE_GAS_WITHDRAW_GAS,
  createStoreGasWallet,
  loadStoreGasWallet,
  readStoreGasWalletKey,
  STORE_GAS_WALLET_STORAGE_KEY,
  removeStoreGasWallet,
  requestStoreGasWalletPersistence,
  withStoreGasWalletLock,
  withdrawableAmount,
  type CreateStoreGasWalletResult,
  type StoreGasWalletState,
} from '@/lib/storeGasWallet';

export type WithdrawRejectReason =
  | 'no_wallet'
  | 'invalid_address'
  | 'zero_address'
  | 'same_address'
  | 'contract_recipient'
  // EIP-7702 で委任済みの EOA (MetaMask のスマートアカウント化等)。コントラクトと同じく固定ガス 21,000 では送れないが、
  // 店主にはウォレットのアドレスに見えるので理由を分ける (D8)。
  | 'delegated_recipient'
  | 'insufficient'
  | 'read_failed';

export type WithdrawStatus =
  | { phase: 'idle' }
  | { phase: 'sending'; chainId: number }
  // 送った (hash あり)・確定待ち
  | { phase: 'pending'; chainId: number; hash: Hex }
  | { phase: 'confirmed'; chainId: number; hash: Hex }
  | { phase: 'reverted'; chainId: number; hash: Hex }
  // 送ったかどうか・確定したかどうかが分からない (通信断・確定待ちの時間切れ)。失敗扱いにしない。
  | { phase: 'unknown'; chainId: number; hash?: Hex }
  | { phase: 'rejected'; reason: WithdrawRejectReason };

/**
 * チェーンごとの残高・ガス価格 (まだ読んでいなければ null・読めなかったときは readFailed で、前に読めた値は残す)。
 * active = 新しい会計に使えるチェーン (使えないチェーンも、残高があれば見せて戻せるようにする)。
 */
export type StoreGasChainState = {
  chainId: number;
  chain: Chain;
  active: boolean;
  balance: bigint | null;
  gasPrice: bigint | null;
  readFailed: boolean;
};

// 補充の記録を補充の欄に任せる時間 (これより古い、送った補充の記録は、残高の読み直しのときにここで片付ける)。
const TOPUP_SETTLE_BY_PANEL_MS = 10 * 60 * 1000;

// 確定待ちの上限 (Polygon・Kaia・Avalanche とも通常数秒)。超えたら「確認中」として残高の更新を促す。
const RECEIPT_TIMEOUT_MS = 90_000;

export function useStoreGasWallet() {
  // 残高を読むチェーン (env から決まる・描画の間で変わらない)。新しい会計に使えるかは active で分ける。
  const chains = useMemo(() => {
    const active = storeDeviceChainIds();
    return storeGasWalletChainIds().flatMap((id) => {
      const chain = chainObjectForId(id);
      return chain ? [{ chainId: id, chain, active: active.includes(id) }] : [];
    });
  }, []);
  const clients = useMemo(
    () =>
      new Map(
        chains.map(({ chainId, chain }) => [
          chainId,
          createPublicClient({ chain, transport: transportForChain(chainId) }),
        ]),
      ),
    [chains],
  );
  const [walletState, setWalletState] = useState<StoreGasWalletState | null>(null);
  const [reads, setReads] = useState<
    Record<number, { balance: bigint | null; gasPrice: bigint | null; readFailed: boolean }>
  >({});
  const [withdrawStatus, setWithdrawStatus] = useState<WithdrawStatus>({ phase: 'idle' });
  // タブ内の多重押しを止める (state の反映前に 2 回目が走らないよう ref で持つ)。
  const inFlight = useRef(false);
  // 「不明」の状態を refresh から読むための写し (refresh の依存を増やさない)。
  const unknownRef = useRef<{ chainId: number; hash?: Hex } | null>(null);
  // 鍵の世代 (作る・消すで進める)。古い鍵の読み取りが遅れて返っても、新しい鍵の残高に書かない。
  const walletGenRef = useRef(0);

  // localStorage は描画後にだけ読む (server と初回 client の描画を揃える)。別のタブで作る・消すと読み直す
  // (古いアドレスを見せたまま、そこへ補充や戻し先の確認をさせない)。
  useEffect(() => {
    setWalletState(loadStoreGasWallet());
    function onStorage(e: StorageEvent) {
      if (e.key !== STORE_GAS_WALLET_STORAGE_KEY && e.key !== null) return;
      walletGenRef.current += 1;
      setWalletState(loadStoreGasWallet());
      setReads({});
    }
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const address = walletState?.state === 'ok' ? walletState.info.address : null;

  // 結果を確かめられていない補充 (送って 1 日・置き換えられた可能性・送れたか分からないまま 30 分)。消すのは止めないが、
  // 消す前に警告する。読み直すのは: 鍵が変わったとき・記録の変化 (同じタブ = onStoreGasTopUpChange・別のタブ = storage
  // イベント)・残高の読み直し・途中 → 警告の境界 (タイマー)・削除確認を開くとき。
  const [staleTopUps, setStaleTopUps] = useState<StoreGasTopUpRecord[]>([]);
  // 境界のタイマーを張り直す合図。
  const [staleTick, setStaleTick] = useState(0);
  const refreshStaleTopUps = useCallback(() => {
    setStaleTopUps(address ? staleStoreGasTopUps(address) : []);
    setStaleTick((t) => t + 1);
  }, [address]);
  useEffect(() => {
    if (!address) {
      setStaleTopUps([]);
      return;
    }
    const own = address;
    const update = () => {
      setStaleTopUps(staleStoreGasTopUps(own));
      setStaleTick((t) => t + 1);
    };
    setStaleTopUps(staleStoreGasTopUps(own));
    // 途中の記録が警告に変わる時刻 (送った = 1 日・送れたか分からない = 30 分) に読み直す (同じタブで開いたままでも
    // 警告が出る)。記録が変わるたび (update) に張り直す。
    const now = Date.now();
    const edges = liveStoreGasTopUps(own, now).flatMap((r) =>
      r.hash ? [r.at + TOPUP_SENT_TTL_MS - now] : r.unknown ? [r.at + TOPUP_APPROVAL_TTL_MS - now] : [],
    );
    const timer = edges.length > 0 ? setTimeout(update, Math.max(0, Math.min(...edges)) + 1_000) : null;
    function onStorage(e: StorageEvent) {
      if (e.key === STORE_GAS_TOPUP_KEY || e.key === null) update();
    }
    window.addEventListener('storage', onStorage);
    const offOwn = onStoreGasTopUpChange(update);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('storage', onStorage);
      offOwn();
    };
  }, [address, staleTick]);

  // 送ったが確定を確かめられていない引き出しの記録 (この端末・タブをまたぐ)。画面の state (withdrawStatus) は
  // リロードと別のタブには届かないので、記録がある間は鍵を消させない (lib/storeGasWithdraw.ts)。読み直すのは:
  // 鍵が変わったとき・記録の変化 (同じタブ・別のタブ)・記録の期限 (タイマー)。
  const [pendingWithdraws, setPendingWithdraws] = useState<StoreGasWithdrawRecord[]>([]);
  const [withdrawTick, setWithdrawTick] = useState(0);
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    if (!address) {
      setPendingWithdraws([]);
      return;
    }
    const own = address;
    const update = () => {
      setPendingWithdraws(pendingStoreGasWithdraws(own));
      setWithdrawTick((t) => t + 1);
    };
    const now = Date.now();
    const current = pendingStoreGasWithdraws(own, now);
    setPendingWithdraws(current);
    // 記録の期限 (30 分) が来たら読み直す (開いたままのタブで「消せない」を残さない)。
    const edges = current.map((r) => r.at + WITHDRAW_BLOCK_TTL_MS - now);
    const timer = edges.length > 0 ? setTimeout(update, Math.max(0, Math.min(...edges)) + 1_000) : null;
    function onStorage(e: StorageEvent) {
      if (e.key !== STORE_GAS_WITHDRAW_KEY && e.key !== null) return;
      update();
      // 別のタブが引き出しを送った・結果を片付けた。このタブの残高は古い (引き出しが revert して残った残高を、0 のまま
      // 見せて注意なしに消させない) ので、このタブでも読み直す。
      void refreshRef.current?.();
    }
    window.addEventListener('storage', onStorage);
    const offOwn = onStoreGasWithdrawChange(update);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('storage', onStorage);
      offOwn();
    };
  }, [address, withdrawTick]);

  // 記録がある間だけ、画面に戻ってきたとき (「取引を見る」から戻った・タブを切り替えた) に読み直す。リロードの後は
  // 送ったタブの確定待ちが無いので、これが無いと、確定した引き出しでも「更新」を押すか期限まで消せないまま。
  // 記録が無い間は張らない (待っていないときの RPC を増やさない)。
  const hasPendingWithdraw = pendingWithdraws.length > 0;
  useEffect(() => {
    if (!hasPendingWithdraw) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshRef.current?.();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [hasPendingWithdraw]);

  // 鍵があるときは、ブラウザに消されにくい保存を頼む (作った直後・開いたとき)。結果は画面の案内に使うだけ。
  const [persisted, setPersisted] = useState<boolean | null>(null);
  useEffect(() => {
    if (!address) return;
    let live = true;
    void requestStoreGasWalletPersistence(address).then((r) => {
      if (live) setPersisted(r);
    });
    return () => {
      live = false;
    };
  }, [address]);

  useEffect(() => {
    unknownRef.current =
      withdrawStatus.phase === 'unknown'
        ? { chainId: withdrawStatus.chainId, hash: withdrawStatus.hash }
        : null;
  }, [withdrawStatus]);

  const refresh = useCallback(async () => {
    if (!address) return;
    const gen = walletGenRef.current;
    // チェーンごとに読み、読めたチェーンから出す (1 つのチェーンの RPC 障害・遅延で他のチェーンの残高を隠さない)。
    const results = await Promise.all(
      chains.map(async ({ chainId }) => {
        const client = clients.get(chainId)!;
        let ok: { balance: bigint; gasPrice: bigint } | null = null;
        try {
          const [b, g] = await Promise.all([client.getBalance({ address }), client.getGasPrice()]);
          ok = { balance: b, gasPrice: g };
        } catch {
          // RPC の一時的な失敗。残高を 0 と見せず「読めなかった」と出し、前に読めた値は残す (消す前の
          // 「先に戻して」の注意を失わない)。
        }
        if (gen === walletGenRef.current) {
          setReads((prev) => ({
            ...prev,
            [chainId]: ok
              ? { ...ok, readFailed: false }
              : { balance: prev[chainId]?.balance ?? null, gasPrice: prev[chainId]?.gasPrice ?? null, readFailed: true },
          }));
        }
        return [chainId, { readFailed: ok === null }] as const;
      }),
    );
    if (gen !== walletGenRef.current) return;
    // 送ってから時間のたった補充の結果を片付ける (補充の欄が出ていない間に取引が入っても、記録を外す = 鍵を消せない
    // 状態を残さない)。新しい記録は補充の欄が結果を出すので触らない (先に片付けて結果の表示を消さない)。
    // 片付けてよい証拠は自分の hash の receipt だけで、時間の経過でも送り手の nonce の消費でも片付けない (A5/G3)。
    // nonce が消費されたのに receipt が無ければ「置き換えられた可能性」として警告に変える (記録は残す・receipt が後から
    // 見えれば片付く)。1 日たって「確かめられていない」に変わった記録も同じに見る。
    for (const op of [...liveStoreGasTopUps(address), ...staleStoreGasTopUps(address)]) {
      const client = op.hash ? clients.get(op.chainId) : undefined;
      if (!op.hash || !client || Date.now() - op.at < TOPUP_SETTLE_BY_PANEL_MS) continue;
      try {
        const res = await resolveStoreGasTopUp(client, { hash: op.hash });
        if (res.kind === 'pending') {
          // まだ証拠が無い。記録は残す (補充の画面が結果を見る・次の読み直しで片付ける)。
          // 付帯 (待たない = 補助 RPC の遅れやロック待ちが、他の記録の receipt 確認・出金の「不明」の解除 (この後段) を
          // 止めない・記録ごとに並行・結果は後から記録に反映):
          //   - 送り手と nonce の組が無ければ tx から読んで足す (読めなければ次の読み直しでまた試す)
          //   - 組があれば nonce の消費を見て、消費されていれば「置き換えられた可能性」の印を付ける (警告に変えるだけ)
          const { id, hash, from, nonce, suspect } = op;
          if (from === undefined || nonce === undefined) {
            void readStoreGasTopUpSender(client, { from, hash }).then(async (sender) => {
              if (sender) await withStoreGasWalletLock(async () => noteStoreGasTopUpSender(id, sender));
            });
          } else if (!suspect) {
            void checkStoreGasTopUpNonce(client, { from, nonce }).then(async (r) => {
              if (r === 'consumed') await withStoreGasWalletLock(async () => markStoreGasTopUpSuspect(id));
            });
          }
          continue;
        }
        // 記録を外す前に、そのチェーンの残高を読み直す (入った補充を 0 のまま見せて、注意なしに消させない)。
        const [b, g] = await Promise.all([client.getBalance({ address }), client.getGasPrice()]);
        if (gen !== walletGenRef.current) return;
        setReads((prev) => ({ ...prev, [op.chainId]: { balance: b, gasPrice: g, readFailed: false } }));
        await withStoreGasWalletLock(async () => finishStoreGasTopUp(op.id));
      } catch {
        // 読めない (残高の読み直し等)。記録は残す (次の読み直しで片付ける)。
      }
    }
    if (gen !== walletGenRef.current) return;
    setStaleTopUps(staleStoreGasTopUps(address));
    setStaleTick((t) => t + 1);
    // 送った引き出しの記録を片付ける (送ったタブを閉じた・リロードした後でも、結果が出たら「消せない」を外す)。
    // 片付けてよい証拠は自分の hash の receipt だけ (無ければ記録は残り、期限で切れる)。外す前に、そのチェーンの残高を
    // 読み直す (引き出しが revert して残った残高を、古い値のまま見せて注意なしに消させない)。ガス価格は読まない
    // (目安の表示用で、その RPC の失敗を「消せない」に波及させない)。
    for (const w of pendingStoreGasWithdraws(address)) {
      const client = clients.get(w.chainId);
      if (!client) continue;
      try {
        const receipt = await client.getTransactionReceipt({ hash: w.hash });
        const b = await client.getBalance({ address });
        if (gen !== walletGenRef.current) return;
        setReads((prev) => ({
          ...prev,
          [w.chainId]: { balance: b, gasPrice: prev[w.chainId]?.gasPrice ?? null, readFailed: false },
        }));
        await withStoreGasWalletLock(async () => finishStoreGasWithdraw(address, w.chainId, w.hash));
        // このタブの「不明」が同じ取引なら、同じ receipt で結果にする (下の出口で同じ receipt をもう一度読まない)。
        const mine = unknownRef.current;
        if (mine && mine.chainId === w.chainId && mine.hash === w.hash) {
          unknownRef.current = null;
          setWithdrawStatus({
            phase: receipt.status === 'success' ? 'confirmed' : 'reverted',
            chainId: w.chainId,
            hash: w.hash,
          });
        }
      } catch {
        // まだ receipt が無い・読めない。記録は残す (次の読み直しで片付ける・期限で切れる)。
      }
    }
    if (gen !== walletGenRef.current) return;
    // 「不明」の出口: hash があれば receipt で確定/取り消しを確かめる。hash が無い (送信中に切れた) ときは
    // そのチェーンの残高を読めた時点で解除する (残高が残っていれば「消す」の確認で先に戻すよう出る)。
    const unknown = unknownRef.current;
    if (unknown) {
      const read = results.find(([id]) => id === unknown.chainId)?.[1];
      if (!read || read.readFailed) return;
      if (!unknown.hash) {
        unknownRef.current = null;
        setWithdrawStatus({ phase: 'idle' });
        return;
      }
      const client = clients.get(unknown.chainId);
      if (!client) return;
      try {
        const receipt = await client.getTransactionReceipt({ hash: unknown.hash });
        unknownRef.current = null;
        setWithdrawStatus(
          receipt.status === 'success'
            ? { phase: 'confirmed', chainId: unknown.chainId, hash: unknown.hash }
            : { phase: 'reverted', chainId: unknown.chainId, hash: unknown.hash },
        );
      } catch {
        // まだ見つからない。不明のまま (消せないまま) にする。
      }
    }
  }, [chains, clients, address]);

  useEffect(() => {
    refreshRef.current = refresh;
    void refresh();
  }, [refresh]);

  const create = useCallback(async (): Promise<CreateStoreGasWalletResult> => {
    const result = await withStoreGasWalletLock(async () => createStoreGasWallet());
    walletGenRef.current += 1;
    setWalletState(loadStoreGasWallet());
    setReads({});
    return result;
  }, []);

  // 送金が確定していない間 (送信中・確定待ち・不明) は消せない (ガス代のトークンが残ったまま鍵を失わないため)。
  // リロードの後・別のタブでは、送った引き出しの記録で同じに止める。
  const removeBlocked =
    withdrawStatus.phase === 'sending' ||
    withdrawStatus.phase === 'pending' ||
    withdrawStatus.phase === 'unknown' ||
    pendingWithdraws.length > 0;

  /**
   * 鍵を消す。seen = 削除をクリックした時点で画面が警告として見せていた「確かめられていない」補充の記録 (id と状態)。
   * ロック内で読み直した記録に、seen に無い・状態 (hash・置き換えの可能性・送信不明) が違うものがあれば消さず、
   * 一覧を出し直して再確認させる (クリック後に増えた・変わった記録を、見せないまま消さない)。
   */
  const remove = useCallback(async (seen: readonly StoreGasTopUpRecord[] = []): Promise<boolean> => {
    if (removeBlocked) return false;
    // 画面にまだ知らせていない「確かめられていない」補充 (消さずに、警告に出してから消させる)。
    let unwarned: StoreGasTopUpRecord[] | null = null;
    const shown = new Map(seen.map((r) => [r.id, r]));
    const acknowledged = (r: StoreGasTopUpRecord) => {
      const s = shown.get(r.id);
      return (
        !!s &&
        s.hash === r.hash &&
        !!s.suspect === !!r.suspect &&
        !!s.unknown === !!r.unknown &&
        (s.overflow ?? 0) === (r.overflow ?? 0)
      );
    };
    // 消すのは、いま保存されている鍵が表示中のものと同じで、その鍵への補充が途中 (このタブ・別のタブ) でないときだけ
    // (別のタブで作り直された鍵を古い表示のまま消さない・届く途中の補充の宛先の鍵を消さない)。
    const removed = await withStoreGasWalletLock(async () => {
      const current = loadStoreGasWallet();
      // 壊れた保存データは、画面でも壊れていると見えているときだけ消せる (作り直すための出口・アドレスが読めないので
      // 補充の記録は見られない)。
      if (current.state === 'corrupt') return walletState?.state === 'corrupt' && removeStoreGasWallet();
      if (current.state !== 'ok' || !address || current.info.address.toLowerCase() !== address.toLowerCase()) {
        return false;
      }
      if (liveStoreGasTopUps(current.info.address).length > 0) return false;
      // 送った引き出しの確定を確かめられていない間は消さない (このタブの state が古い・別のタブが送った直後でも、
      // ロックの中で記録を読み直して止める)。
      if (pendingStoreGasWithdraws(current.info.address).length > 0) return false;
      // 結果を確かめられていない補充は止めないが、消す時点で記録を読み直し、クリック時に見せていた集合に無い・状態の
      // 違うものがあれば消さない (古い state のまま、警告なしに消さない)。消したら、その鍵の記録は片付ける (消した鍵の
      // 注意が残り続けない)。
      const stale = staleStoreGasTopUps(current.info.address);
      if (stale.some((r) => !acknowledged(r))) {
        unwarned = stale;
        return false;
      }
      const ok = removeStoreGasWallet();
      if (ok) {
        for (const r of stale) finishStoreGasTopUp(r.id);
        clearStoreGasWithdraws(current.info.address);
      }
      return ok;
    });
    if (unwarned) {
      setStaleTopUps(unwarned);
      return false;
    }
    // 消えたかどうかは保存状態を読み直して決める (消せなかったのに「未作成」に戻さない)。
    setWalletState(loadStoreGasWallet());
    if (removed) {
      walletGenRef.current += 1;
      setReads({});
      setStaleTopUps([]);
      setWithdrawStatus({ phase: 'idle' });
    }
    return removed;
  }, [removeBlocked, address, walletState]);

  const withdraw = useCallback(
    async (chainId: number, rawTo: string): Promise<WithdrawStatus> => {
      // 送信中・確定待ち・不明の間は何もしない (状態を上書きすると「消せない」が外れ、届いたか分からない
      // 送金の鍵を消せてしまう)。
      if (
        inFlight.current ||
        withdrawStatus.phase === 'sending' ||
        withdrawStatus.phase === 'pending' ||
        withdrawStatus.phase === 'unknown'
      ) {
        return withdrawStatus;
      }
      const reject = (reason: WithdrawRejectReason): WithdrawStatus => {
        const s: WithdrawStatus = { phase: 'rejected', reason };
        setWithdrawStatus(s);
        return s;
      };
      if (!address) return reject('no_wallet');
      const target = chains.find((c) => c.chainId === chainId);
      const publicClient = clients.get(chainId);
      if (!target || !publicClient) return reject('read_failed');
      const { chain } = target;
      const trimmed = rawTo.trim();
      // 大文字小文字が混ざるときは checksum を検証する (打ち間違いの宛先に送らない)。
      if (!isAddress(trimmed)) return reject('invalid_address');
      const to: Address = getAddress(trimmed);
      if (to === zeroAddress) return reject('zero_address');
      if (to.toLowerCase() === address.toLowerCase()) return reject('same_address');
      inFlight.current = true;
      setWithdrawStatus({ phase: 'sending', chainId });
      try {
        // ロックは「鍵を読む → 署名 → 送る」までに限る (確定待ちの間に別タブの操作を止めない)。
        const sent = await withStoreGasWalletLock(
          async (): Promise<{ hash: Hex } | WithdrawStatus> => {
            // 別タブで作り直された等で鍵が変わっていたら送らない。
            const key = readStoreGasWalletKey(address);
            if (!key) return reject('no_wallet');
            let value: bigint;
            let fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
            try {
              const [code, current, estimated] = await Promise.all([
                publicClient.getCode({ address: to }),
                publicClient.getBalance({ address }),
                publicClient.estimateFeesPerGas(),
              ]);
              // 戻し先はウォレット (EOA) に限る (コントラクトは受け取りの処理でガスが 21,000 を超えうる)。
              // EIP-7702 の委任 (code = 0xef0100 + 委任先) も同じ理由で送らないが、ウォレットに見えるので理由を分ける (D8)。
              if (code && code !== '0x') {
                return reject(code.toLowerCase().startsWith('0xef0100') ? 'delegated_recipient' : 'contract_recipient');
              }
              fees = estimated;
              value = withdrawableAmount(current, STORE_GAS_WITHDRAW_GAS, fees.maxFeePerGas);
            } catch {
              return reject('read_failed');
            }
            if (value <= 0n) return reject('insufficient');
            try {
              const walletClient = createWalletClient({
                account: privateKeyToAccount(key),
                chain,
                transport: transportForChain(chain.id),
              });
              const hash = await walletClient.sendTransaction({
                to,
                value,
                gas: STORE_GAS_WITHDRAW_GAS,
                maxFeePerGas: fees.maxFeePerGas,
                maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
              });
              // 送った引き出しを記録に残す (鍵のロックの中 = 別のタブの「消す」より先に見える)。保存できなくても
              // 引き出しは続ける: 記録は鍵の削除を止めるための付帯で、失敗を「残りを戻す」本体に波及させない
              // (このタブの中は今までどおり state が止める)。
              noteStoreGasWithdraw({ address, chainId, hash, at: Date.now() });
              return { hash };
            } catch {
              // 送信の途中で切れた等。届いたかどうか分からないので失敗とは言わない。
              const s: WithdrawStatus = { phase: 'unknown', chainId };
              setWithdrawStatus(s);
              return s;
            }
          },
        );
        if ('phase' in sent) return sent;
        const { hash } = sent;
        setWithdrawStatus({ phase: 'pending', chainId, hash });
        let final: WithdrawStatus;
        // この引き出しの行方が決まったか (自分の receipt が出た・同じ nonce の別の取引が確定してもう載らない)。
        let settled = true;
        try {
          const receipt = await publicClient.waitForTransactionReceipt({
            hash,
            timeout: RECEIPT_TIMEOUT_MS,
          });
          if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) {
            // viem の待ちは、同じ nonce の別の取引 (別のタブのやり直し・会計の送信) が確定すると、その receipt を返す。
            // 別の取引の成否を、この引き出しの「戻しました」にしない。この引き出しはもう載らないので記録は片付け、
            // 表示は hash なしの「不明」にする (残高を読めた時点で解け、残っていれば「消す」の確認で出る)。
            final = { phase: 'unknown', chainId };
          } else {
            final =
              receipt.status === 'success'
                ? { phase: 'confirmed', chainId, hash }
                : { phase: 'reverted', chainId, hash };
          }
        } catch {
          final = { phase: 'unknown', chainId, hash };
          settled = false;
        }
        // 行方が決まったら記録を片付ける (確かめられないままなら残す = リロードしても、別のタブでも「消せない」のまま)。
        setWithdrawStatus(final);
        if (settled) {
          await withStoreGasWalletLock(async () => finishStoreGasWithdraw(address, chainId, hash));
        }
        return final;
      } finally {
        inFlight.current = false;
        void refresh();
      }
    },
    [address, chains, clients, refresh, withdrawStatus],
  );

  const chainStates: StoreGasChainState[] = chains.map(({ chainId, chain, active }) => ({
    chainId,
    chain,
    active,
    balance: reads[chainId]?.balance ?? null,
    gasPrice: reads[chainId]?.gasPrice ?? null,
    readFailed: reads[chainId]?.readFailed ?? false,
  }));

  return {
    chains: chainStates,
    hydrated: walletState !== null,
    walletState,
    address,
    persisted,
    withdrawStatus,
    removeBlocked,
    pendingWithdraws,
    staleTopUps,
    refreshStaleTopUps,
    refresh,
    create,
    remove,
    withdraw,
  };
}
