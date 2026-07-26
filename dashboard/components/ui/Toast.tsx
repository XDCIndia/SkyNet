'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';

export type ToastType = 'success' | 'error' | 'info';

export interface ToastData {
  message: string;
  type: ToastType;
}

export interface ToastProps extends ToastData {
  onClose: () => void;
  /** Auto-dismiss delay in milliseconds. Defaults to 5000. */
  durationMs?: number;
}

/**
 * Shared toast notification — replaces native `alert()` for informational
 * and error messages (#381).
 */
export function Toast({ message, type = 'info', onClose, durationMs = 5000 }: ToastProps) {
  useEffect(() => {
    const timer = setTimeout(onClose, durationMs);
    return () => clearTimeout(timer);
  }, [onClose, durationMs]);

  return (
    <div
      role="status"
      className="fixed bottom-24 right-6 z-50 flex items-center gap-3 bg-[var(--bg-card)] border border-[var(--border-input)] rounded-xl px-4 py-3 shadow-lg animate-fade-in"
    >
      {type === 'success' && <CheckCircle2 className="w-5 h-5 shrink-0 text-[var(--success)]" aria-hidden="true" />}
      {type === 'error' && <AlertTriangle className="w-5 h-5 shrink-0 text-[var(--critical)]" aria-hidden="true" />}
      {type === 'info' && <Info className="w-5 h-5 shrink-0 text-[var(--accent-blue)]" aria-hidden="true" />}
      <span className="text-sm">{message}</span>
      <button
        onClick={onClose}
        aria-label="Dismiss notification"
        className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
      >
        <X className="w-4 h-4" aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * Hook managing a single toast's visibility state.
 *
 * Usage:
 *   const { toast, showToast, clearToast } = useToast();
 *   showToast('Saved', 'success');
 *   {toast && <Toast message={toast.message} type={toast.type} onClose={clearToast} />}
 */
export function useToast() {
  const [toast, setToast] = useState<ToastData | null>(null);

  const showToast = useCallback((message: string, type: ToastType = 'info') => {
    setToast({ message, type });
  }, []);

  const clearToast = useCallback(() => setToast(null), []);

  return { toast, showToast, clearToast };
}
