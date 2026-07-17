/**
 * ErrorModal — full-window overlay that surfaces agent-run errors.
 *
 * Why a modal rather than inline text: errors like 'max_tokens exceeds cap'
 * carry an actionable message the user needs to read once and dismiss, not
 *something that should live in a status strip next to the run indicator.
 * Rendered when agent store has a non-null error; closing it clears the
 * error (status stays 'error' so the failed run is still visible).
 */

import { useEffect } from 'react';
import { useAgent } from '../store/agent';

export function ErrorModal() {
  const error = useAgent((s) => s.error);
  const dismiss = useAgent((s) => s.dismissError);

  // Escape closes — standard modal affordance.
  useEffect(() => {
    if (!error) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') dismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [error, dismiss]);

  if (!error) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-primary/30 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="oc-error-title"
      onClick={dismiss}
    >
      <div
        className="mx-4 w-full max-w-md rounded-md border border-subtle bg-elevated p-5 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <span className="mt-0.5 text-danger" aria-hidden="true">
            ✕
          </span>
          <div className="min-w-0 flex-1">
            <h2
              id="oc-error-title"
              className="text-[14px] font-semibold text-primary"
            >
              分析出错
            </h2>
            <p className="mt-2 break-words font-mono text-[12px] leading-relaxed text-secondary">
              {error}
            </p>
          </div>
        </div>
        <div className="mt-5 flex justify-end">
          <button
            type="button"
            onClick={dismiss}
            className="h-8 rounded-sm border border-subtle px-4 text-[13px] font-medium text-secondary transition-colors hover:border-default hover:text-primary"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
