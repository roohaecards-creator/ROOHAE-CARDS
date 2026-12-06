'use client';

/**
 * FILE PURPOSE:
 * Root client context providers wrapper.
 *
 * MAIN RESPONSIBILITY:
 * Configures and mounts TanStack React Query client with 5-minute stale cache defaults,
 * Radix UI TooltipProvider, and Sonner toast notification provider.
 *
 * CONNECTED SYSTEMS:
 * - apps/admin/src/app/layout.tsx (wraps entire admin app)
 * - apps/user/src/app/layout.tsx (wraps entire user app)
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@radix-ui/react-tooltip';
import { useState, type ReactNode } from 'react';
import { Toaster } from 'sonner';

// GLOBAL APP PROVIDERS:
// Initializes shared React Query cache and UI notification/tooltip contexts.
export function AppProviders({ children }: { children: ReactNode }) {
  // REACT QUERY CLIENT:
  // Configured with 5-min staleTime and disabled aggressive window refetches for design editor stability.
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 5 * 60 * 1000, // 5 minutes
            gcTime: 15 * 60 * 1000, // 15 minutes
            retry: 1,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
          },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={250}>{children}</TooltipProvider>
      <Toaster
        position="bottom-right"
        closeButton
        toastOptions={{
          duration: 3800,
          classNames: {
            toast:
              'rounded-2xl border border-[#E7E0D3] bg-[#FBF9F4] text-[#222222] shadow-[0_14px_36px_-10px_rgba(34,34,34,0.14)] px-4 py-3 font-secondary text-[13px]',
            title: 'font-medium text-[#222222]',
            description: 'text-[#6E655B] text-[12px]',
            success: 'border-[#CFE0D3] bg-[#F6FAF7] text-[#2B5337]',
            error: 'border-[#E6C7C6] bg-[#FDF6F6] text-[#8F3533]',
            warning: 'border-[#E7D8BE] bg-[#FCF9F2] text-[#8A5F1D]',
            info: 'border-[#E7E0D3] bg-[#FBF9F4] text-[#222222]',
            closeButton:
              'border-[#E7E0D3] bg-[#F8F6F0] text-[#6E655B] hover:text-[#222222] hover:bg-[#EFEAE0]',
          },
        }}
      />
    </QueryClientProvider>
  );
}
