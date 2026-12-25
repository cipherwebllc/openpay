'use client';

import { useState } from 'react';
import { WagmiProvider } from 'wagmi';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useWalletClientRefetch } from '@/hooks/useWalletClientRefetch';
import { wagmiConfig } from '@/lib/wagmi';

function WalletClientRefetch() {
  useWalletClientRefetch();
  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // wagmi/viem の RPC リクエストはキャッシュ寿命を短めにして、
            // ユーザがチェーン/ウォレットを切替えた時の追従を速くする。
            staleTime: 10_000,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <WalletClientRefetch />
        {children}
      </QueryClientProvider>
    </WagmiProvider>
  );
}
