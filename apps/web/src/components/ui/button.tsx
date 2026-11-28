import { cva, type VariantProps } from 'class-variance-authority';
import type { ButtonHTMLAttributes } from 'react';
import { cn } from '@/lib/format';

/** Approved colour rules: green = pay only, red = delete/debt only, navy = primary. */
export const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 rounded-xl font-bold transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/30 disabled:opacity-50 disabled:pointer-events-none select-none',
  {
    variants: {
      variant: {
        primary: 'bg-primary text-on-primary hover:bg-primary/90',
        pay: 'bg-pay text-white hover:bg-pay/90',
        danger: 'bg-surface text-danger border-2 border-danger/40 hover:bg-danger/10',
        outline: 'bg-surface text-ink border-2 border-border hover:border-primary hover:text-primary',
        ghost: 'text-ink hover:bg-ink/5',
        nav: 'text-white/90 hover:bg-white/10',
      },
      size: {
        md: 'h-11 px-4 text-base',
        lg: 'h-14 px-6 text-lg',
        xl: 'h-16 px-8 text-xl',
        icon: 'h-11 w-11',
      },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);

export function Button({ className, variant, size, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof buttonVariants>) {
  return <button className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}

/** Keyboard shortcut chip shown inside buttons (e.g. F12). */
export function Kbd({ children, className }: { children: React.ReactNode; className?: string }) {
  return <kbd className={cn('rounded-md bg-ink/10 px-2 text-sm font-bold text-muted', className)}>{children}</kbd>;
}
