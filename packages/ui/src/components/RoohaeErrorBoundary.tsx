'use client';

/**
 * FILE PURPOSE:
 * Reusable React Error Boundary for Roohae Cards UI sections and editor panels.
 *
 * MAIN RESPONSIBILITY:
 * Isolates rendering errors to the failing subtree so a single component failure
 * never freezes or forces a full-page reload of the application or discards canvas work.
 */

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button } from './basics';

export interface RoohaeErrorBoundaryProps {
  children: ReactNode;
  scope?: string;
  preserveWorkMessage?: string;
  onReset?: () => void;
  compact?: boolean;
}

interface RoohaeErrorBoundaryState {
  hasError: boolean;
  errorId: string | null;
  message: string | null;
}

function createErrorId(): string {
  return `err_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export class RoohaeErrorBoundary extends Component<
  RoohaeErrorBoundaryProps,
  RoohaeErrorBoundaryState
> {
  override state: RoohaeErrorBoundaryState = {
    hasError: false,
    errorId: null,
    message: null,
  };

  static getDerivedStateFromError(error: Error): RoohaeErrorBoundaryState {
    return {
      hasError: true,
      errorId: createErrorId(),
      message: error?.message || 'An unexpected display error occurred.',
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Log correlation ID and component stack without exposing sensitive user content.
    console.error(`[RoohaeErrorBoundary:${this.props.scope ?? 'app'}]`, {
      errorId: this.state.errorId,
      message: error?.message,
      componentStack: info?.componentStack,
    });
  }

  private handleRetry = () => {
    this.setState({ hasError: false, errorId: null, message: null });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (this.props.compact) {
      return (
        <div className="flex flex-col items-center justify-center gap-2.5 rounded-2xl border border-[#E6C7C6] bg-[#FFFDF9] p-4 text-center">
          <AlertTriangle className="h-5 w-5 text-[#A94442]" />
          <p className="text-xs font-medium text-[#1F1F1F]">
            {this.props.scope ? `${this.props.scope} encountered an error.` : 'Section could not render.'}
          </p>
          {this.state.errorId && (
            <p className="text-[11px] text-[#7A6B53]">Ref: {this.state.errorId}</p>
          )}
          <Button type="button" variant="outline" size="sm" onClick={this.handleRetry}>
            <RotateCcw className="h-3.5 w-3.5" /> Retry
          </Button>
        </div>
      );
    }

    return (
      <div className="flex min-h-[320px] flex-col items-center justify-center rounded-3xl border border-[#E7DDD6] bg-[#FFFDF9] p-8 text-center shadow-sm">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-[#FBEFEE] text-[#A94442]">
          <AlertTriangle className="h-6 w-6" />
        </div>
        <h2 className="text-lg font-semibold text-[#1F1F1F]">Something interrupted this view</h2>
        <p className="mt-1.5 max-w-md text-sm text-[#6B6B6B]">
          {this.props.preserveWorkMessage ??
            'Your session and saved data remain intact. Retry rendering this view without reloading the page.'}
        </p>
        {this.state.errorId && (
          <p className="mt-2 text-xs text-[#7A6B53]">Reference ID: {this.state.errorId}</p>
        )}
        <div className="mt-5 flex items-center gap-3">
          <Button type="button" variant="primary" onClick={this.handleRetry}>
            <RotateCcw className="h-4 w-4" /> Try again
          </Button>
        </div>
      </div>
    );
  }
}
