import * as D from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useRef, type ReactNode, type RefObject } from 'react';
import { cn } from '@/lib/format';

/**
 * Modal dialog. `dismissable={false}` for mandatory dialogs (open day, close stale day):
 * no close button, Esc and outside clicks are ignored.
 */
export function Dialog({
  open, onOpenChange, title, description, children, dismissable = true, className, initialFocus,
}: {
  /** Element to focus on open. Default: [data-autofocus], else the first input/select, else Radix default. */
  initialFocus?: RefObject<HTMLElement | null>;
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  dismissable?: boolean;
  className?: string;
}) {
  const content = useRef<HTMLDivElement>(null);
  const focusFirst = (e: Event) => {
    const el = initialFocus?.current ?? content.current?.querySelector<HTMLElement>('[data-autofocus]') ?? content.current?.querySelector<HTMLElement>('input:not([type=checkbox]):not([disabled]), select, textarea');
    if (el) {
      e.preventDefault();
      el.focus();
      if (el instanceof HTMLInputElement) el.select();
    }
  };
  const block = (e: Event) => {
    if (!dismissable) e.preventDefault();
  };
  return (
    <D.Root open={open} onOpenChange={dismissable ? onOpenChange : undefined}>
      <D.Portal>
        {/* no backdrop blur: re-blurring the whole page on every dialog (e.g. each sale) is costly on older integrated GPUs */}
        <D.Overlay className="fixed inset-0 z-40 bg-slate-950/55" />
        <D.Content
          ref={content}
          dir="rtl"
          onOpenAutoFocus={focusFirst}
          onEscapeKeyDown={block}
          onPointerDownOutside={block}
          onInteractOutside={block}
          className={cn(
            'fixed left-1/2 top-1/2 z-50 max-h-[92vh] w-[min(640px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-border bg-surface p-6 text-ink shadow-2xl short:p-4',
            className,
          )}
        >
          <div className="mb-5 flex items-start gap-3 short:mb-3">
            <div>
              <D.Title className="text-2xl font-extrabold text-primary">{title}</D.Title>
              {description ? <D.Description className="mt-1 text-base text-muted">{description}</D.Description> : <D.Description className="sr-only">{String(title)}</D.Description>}
            </div>
            {dismissable && (
              <D.Close className="ms-auto rounded-lg p-2 text-muted hover:bg-ink/5" aria-label="إغلاق">
                <X className="size-6" />
              </D.Close>
            )}
          </div>
          {children}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

/**
 * The dialog's confirm row, kept visible at the bottom while the content above scrolls (1093 × 544 screens).
 * Same pattern as the pay and close-day dialogs: it cancels the dialog padding so it spans the full width.
 */
export function DialogActions({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('sticky -bottom-6 z-10 -mx-6 -mb-6 mt-4 border-t border-border bg-surface px-6 pb-6 pt-3 short:-bottom-4 short:-mx-4 short:-mb-4 short:mt-3 short:px-4 short:pb-4 short:pt-2', className)}>
      {children}
    </div>
  );
}
