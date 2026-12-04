import type { AccountStatus } from '@bursabrowser/shared';

const STATUS_STYLES: Record<AccountStatus, string> = {
  active: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20',
  suspended: 'bg-amber-50 text-amber-700 ring-amber-600/20',
  disabled: 'bg-slate-100 text-slate-700 ring-slate-600/20',
  locked: 'bg-rose-50 text-rose-700 ring-rose-600/20'
};

export function StatusBadge({ status }: { status: AccountStatus }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ring-1 ring-inset ${STATUS_STYLES[status]}`}
    >
      {status}
    </span>
  );
}
