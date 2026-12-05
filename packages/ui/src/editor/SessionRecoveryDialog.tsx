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
        title="Session expired — sign in to keep your work"
        description="Your unsaved edits are preserved locally. Sign in again to continue saving."
        className="max-w-md"
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-800">
            <Lock className="h-4 w-4 shrink-0" />
            <span>Signed in as <strong>{email}</strong></span>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="recovery-password">Password</Label>
            <Input
              id="recovery-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter your password"
              autoFocus
              required
            />
          </div>

          {error && (
            <p className="text-xs font-medium text-red-600">{error}</p>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onDiscardAndLogin}>
              Go to Login
            </Button>
            <Button type="submit" loading={submitting}>
              Continue Editing
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
