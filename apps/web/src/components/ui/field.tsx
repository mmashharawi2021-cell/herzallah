import type { ComponentProps, ReactNode } from 'react';
import { cn } from '@/lib/format';

export function Input({ className, ...props }: ComponentProps<'input'>) {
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

/** Non-blocking «يوجد اسم مشابه» note under a name field (duplicates are allowed; this only warns). */
export function SimilarNameHint({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <p role="status" className="mt-1 rounded-lg bg-warn-bg px-3 py-1.5 text-sm font-bold text-warn">
      تنبيه: يوجد اسم مشابه مسجّل: {names.map((n) => `«${n}»`).join('، ')} — تأكد أنه ليس نفس الحساب أو الصنف.
    </p>
  );
}
