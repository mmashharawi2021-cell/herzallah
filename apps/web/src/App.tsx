import { formatShekel } from '@herzallah/shared';

export function App() {
  return (
    <main className="min-h-screen grid place-items-center p-8">
      <div className="bg-surface border border-border rounded-xl p-8 text-center shadow-sm">
        <h1 className="text-3xl font-extrabold text-primary">حرز الله — عالم النظافة</h1>
        <p className="mt-2 text-muted text-lg">نظام المحاسبة ونقاط البيع — قيد البناء</p>
        <p className="mt-6 text-4xl font-extrabold text-pay tabular-nums">{formatShekel(48000)} ₪</p>
      </div>
    </main>
  );
}
