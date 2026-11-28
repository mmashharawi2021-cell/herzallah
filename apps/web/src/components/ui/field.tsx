import type { InputHTMLAttributes, ReactNode } from 'react';
import { cn } from '@/lib/format';

export function Input({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        'h-12 w-full rounded-xl border-2 border-border bg-surface px-4 text-lg font-semibold text-ink outline-none placeholder:text-muted/70 focus:border-primary',
        className,
      )}
      {...props}
    />
  );
}

export function Field({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-base font-bold text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-sm text-muted">{hint}</span>}
    </label>
  );
}

export function ErrorText({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return <p role="alert" className="rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-base font-bold text-danger">{children}</p>;
}
