import type { ReactNode, SelectHTMLAttributes } from 'react';
import { cn } from '@/lib/format';

export function Select({ className, children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn('h-12 w-full rounded-xl border-2 border-border bg-surface px-3 text-base font-semibold text-ink outline-none focus:border-primary', className)}
      {...props}
    >
      {children}
    </select>
  );
}

/** Segmented tabs. */
export function Tabs<T extends string>({ value, onChange, items, className }: { value: T; onChange: (v: T) => void; items: { key: T; label: ReactNode; count?: number }[]; className?: string }) {
  return (
    <div role="tablist" className={cn('inline-flex flex-wrap gap-1 rounded-xl border border-border bg-surface p-1', className)}>
      {items.map((i) => (
        <button
          key={i.key}
          role="tab"
          aria-selected={value === i.key}
          onClick={() => onChange(i.key)}
          className={cn('flex items-center gap-2 rounded-lg px-4 py-2 text-base font-bold', value === i.key ? 'bg-primary text-on-primary' : 'text-muted hover:bg-ink/5 hover:text-ink')}
        >
          {i.label}
          {i.count !== undefined && <span className={cn('rounded-md px-1.5 text-sm', value === i.key ? 'bg-white/20' : 'bg-ink/10')}>{i.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Badge({ tone = 'muted', children }: { tone?: 'muted' | 'warn' | 'danger' | 'primary'; children: ReactNode }) {
  const tones = {
    muted: 'bg-ink/10 text-muted',
    warn: 'bg-warn-bg text-warn',
    danger: 'bg-danger/10 text-danger',
    primary: 'bg-primary/10 text-primary',
  };
  return <span className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-0.5 text-sm font-bold', tones[tone])}>{children}</span>;
}

/** Prevents a barcode scanner's trailing Enter (or a stray Enter) from submitting/closing anything. */
export function stopEnter(e: React.KeyboardEvent) {
  if (e.key === 'Enter') e.preventDefault();
}
