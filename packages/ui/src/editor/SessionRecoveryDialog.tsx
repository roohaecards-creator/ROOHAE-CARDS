'use client';

/**
 * FILE PURPOSE:
 * In-place re-authentication modal when a refresh session genuinely expires inside the Editor.
 *
 * MAIN RESPONSIBILITY:
 * Allows the user to re-authenticate without navigating away from the canvas or losing
 * unsaved edits, restoring active tokens and resuming pending save operations.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/lib/api.ts (RoohaeApiClient)
 * - apps/user/src/components/ProjectEditor.tsx
 * - apps/admin/src/app/editor/[templateId]/page.tsx
 */

import { useState } from 'react';
import { Lock } from 'lucide-react';
import { toast } from 'sonner';
import type { User } from '@roohae/shared';
import { Button, Input, Label } from '../components/basics';
import { Dialog, DialogContent } from '../components/overlays';
import { apiErrorMessage, type RoohaeApiClient } from '../lib/api';

export interface SessionRecoveryDialogProps {
  open: boolean;
  email: string;
  apiClient: RoohaeApiClient;
  onRestored: (user: User, tokens: { accessToken: string; refreshToken: string }) => void;
  onDiscardAndLogin: () => void;
}

export function SessionRecoveryDialog({
  open,
  email,
  apiClient,
  onRestored,
  onDiscardAndLogin,
}: SessionRecoveryDialogProps) {
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!email || !password || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiClient.post<{
        success: true;
        data: { user: User; accessToken: string; refreshToken: string };
      }>('/auth/login', { email, password });
      const { user, accessToken, refreshToken } = res.data.data;
      setPassword('');
      onRestored(user, { accessToken, refreshToken });
      toast.success('Session restored — your design is safe');
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={() => undefined}>
      <DialogContent
        title="Session expired — sign in to continue"
        description="Your unsaved edits are preserved locally. Sign in again to resume saving to your workspace."
        hideClose
        className="max-w-md"
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="flex items-center gap-2.5 rounded-2xl border border-[#E5D7BC] bg-[#F7F1E4] px-3.5 py-2.5 text-[12.5px] text-[#6D552E]">
            <Lock className="h-4 w-4 shrink-0 text-[#9A7B47]" />
            <span className="truncate">
              Signed in as <strong className="font-semibold text-[#222222]">{email}</strong>
            </span>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="recovery-password" className="text-[#222222]">
              Password
            </Label>
            <Input
              id="recovery-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter your password"
              autoFocus
              required
              className="rounded-xl border-[#E7E0D3] bg-white focus:border-[#C4AA78]"
            />
          </div>

          {error && (
            <div className="rounded-xl border border-[#E6C7C6] bg-[#FDF6F6] px-3 py-2 text-[12px] font-medium text-[#8F3533]">
              {error}
            </div>
          )}

          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              onClick={onDiscardAndLogin}
              className="rounded-xl border-[#E7E0D3] bg-[#F8F6F0] text-[#222222] hover:bg-[#EFEAE0]"
            >
              Go to Login
            </Button>
            <Button
              type="submit"
              loading={submitting}
              className="rounded-xl bg-[#222222] text-white hover:bg-[#353535]"
            >
              Continue Editing
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
