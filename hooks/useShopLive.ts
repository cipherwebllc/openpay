'use client';

// 店舗ライブ状態の GET/PATCH を共有する client hook。
// cache key と PATCH 成功時の正本反映は ShopLivePanel 抽出前と同一に保つ。

import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ShopLivePatch, ShopLiveState } from '@/lib/shopLive';

async function fetchJson(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, json };
}

const PATCH_KEY = 'shop-live-patch';

export function useShopLive(handle: string) {
  const qc = useQueryClient();

  const live = useQuery({
    queryKey: ['shop-live', handle],
    enabled: handle.length > 0,
    queryFn: async (): Promise<ShopLiveState> => {
      const { ok, json } = await fetchJson(`/api/shop/live?h=${encodeURIComponent(handle)}`);
      if (!ok || !json.live) throw new Error('load_failed');
      return json.live as ShopLiveState;
    },
  });

  // key を店ごとに分ける: 操作の途中で handle が替わっても、送信先と結果の反映先は押したときの店のまま。
  const patch = useMutation({
    mutationKey: [PATCH_KEY, handle],
    mutationFn: async (body: ShopLivePatch): Promise<ShopLiveState> => {
      const { ok, json } = await fetchJson(`/api/shop/live?h=${encodeURIComponent(handle)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!ok || !json.live) throw new Error('patch_failed');
      return json.live as ShopLiveState;
    },
    // サーバが返す確定状態で cache を更新 (CAS 後の正本)。
    onSuccess: (state) => qc.setQueryData(['shop-live', handle], state),
  });

  // この店への操作だけの状態。ほかの店を見て戻っても残る (patch の状態は、handle が替わると消える)。
  const statuses = useMutationState({
    filters: { mutationKey: [PATCH_KEY] },
    select: ({ options, state }) => ({ handle: options.mutationKey?.[1], status: state.status }),
  }).filter((operation) => operation.handle === handle);

  return {
    live,
    patch,
    patchPending: statuses.some(({ status }) => status === 'pending'),
    patchFailed: statuses.at(-1)?.status === 'error',
  };
}
