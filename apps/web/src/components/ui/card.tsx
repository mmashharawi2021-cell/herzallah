import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '@/lib/format';

export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('rounded-2xl border border-border bg-surface shadow-sm', className)} {...props} />;
}

export function CardHeader({ title, icon, action, className }: { title: ReactNode; icon?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex items-center gap-3 border-b border-border px-5 py-4', className)}>
      {icon && <span className="text-primary">{icon}</span>}
      <h2 className="text-lg font-bold">{title}</h2>
      {action && <div className="ms-auto">{action}</div>}
    </div>
  );
}
