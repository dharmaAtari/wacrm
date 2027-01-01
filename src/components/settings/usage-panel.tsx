'use client';

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import { AlertTriangle, Loader2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  fetchAccountUsage,
  usageLevel,
  type AccountUsage,
  type UsageCount,
  type UsageLevel,
} from '@/lib/account-state/usage';
import { cn } from '@/lib/utils';

import { SettingsPanelHead } from './settings-panel-head';

export type UsageLoad =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ok'; usage: AccountUsage };

const BAR: Record<UsageLevel, string> = {
  normal: 'bg-primary',
  warning: 'bg-status-warning',
  full: 'bg-destructive',
};
const NOTE: Record<Exclude<UsageLevel, 'normal'>, string> = {
  warning: 'text-status-warning',
  full: 'text-destructive',
};

function UsageRow({
  label,
  hint,
  count,
  format,
}: {
  label: string;
  hint?: string;
  count: UsageCount;
  format: (value: number) => string;
}) {
  const t = useTranslations('Settings.usage');
  const { used, limit } = count;
  const level = limit === null ? 'normal' : usageLevel(used, limit);
  const amount =
    limit === null
      ? t('usedOnly', { used: format(used) })
      : t('ofLimit', { used: format(used), limit: format(limit) });

  return (
    <li className="space-y-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-sm font-semibold text-foreground">
          {label}
          {hint ? <span className="ml-2 text-xs font-normal text-muted-foreground">{hint}</span> : null}
        </span>
        <span className="text-sm text-muted-foreground">{amount}</span>
      </div>
      {limit === null ? (
        <p className="text-xs text-muted-foreground">{t('unlimited')}</p>
      ) : (
        <div
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={Math.min(used, limit)}
          aria-valuetext={amount}
          className="h-1 overflow-hidden rounded-sm bg-muted"
        >
          <div
            className={cn('h-full rounded-sm', BAR[level])}
            style={{ width: `${limit > 0 ? Math.min(100, (used / limit) * 100) : 100}%` }}
          />
        </div>
      )}
      {level !== 'normal' ? (
        <p className={cn('flex items-center gap-1 text-xs font-semibold', NOTE[level])}>
          <AlertTriangle className="size-4 shrink-0" />
          {level === 'full' ? t('full') : t('warning')}
        </p>
      ) : null}
    </li>
  );
}

export function UsageView({ load, onRetry }: { load: UsageLoad; onRetry: () => void }) {
  const t = useTranslations('Settings.usage');
  const locale = useLocale();

  const number = (value: number) => new Intl.NumberFormat(locale).format(value);
  // 1 GB is 1024 MB here, as the limits are counted.
  const size = (bytes: number) => {
    const gigabytes = bytes >= 1024 ** 3;
    return new Intl.NumberFormat(locale, {
      style: 'unit',
      unit: gigabytes ? 'gigabyte' : 'megabyte',
      maximumFractionDigits: 1,
    }).format(bytes / (gigabytes ? 1024 ** 3 : 1024 ** 2));
  };

  let body;
  if (load.kind === 'loading') {
    body = (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {t('loading')}
      </p>
    );
  } else if (load.kind === 'error') {
    body = (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="text-sm text-destructive">
          {t('loadFailed')}
        </p>
        <Button variant="outline" onClick={onRetry}>
          {t('retry')}
        </Button>
      </div>
    );
  } else {
    const { usage } = load;
    const broadcasts = usage.broadcast_recipients;
    // The owner is always one user, so users say nothing about use.
    const unused = [
      usage.contacts,
      usage.active_automations,
      broadcasts,
      usage.storage_bytes,
    ].every((count) => count.used === 0);
    body = (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">{t('plan', { name: usage.plan.name })}</p>
        {unused ? <p className="text-sm text-muted-foreground">{t('empty')}</p> : null}
        <ul className="space-y-4">
          <UsageRow label={t('users')} count={usage.users} format={number} />
          <UsageRow label={t('contacts')} count={usage.contacts} format={number} />
          <UsageRow label={t('automations')} count={usage.active_automations} format={number} />
          <UsageRow
            label={t('broadcasts')}
            hint={broadcasts.period === 'lifetime' ? t('inTotal') : t('thisMonth')}
            count={broadcasts}
            format={number}
          />
          <UsageRow label={t('storage')} count={usage.storage_bytes} format={size} />
        </ul>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 border-t border-border pt-4">
          <span className="text-sm font-semibold text-foreground">{t('apiAccess')}</span>
          <span className="text-sm text-muted-foreground">
            {usage.api_access ? t('included') : t('notIncluded')}
          </span>
        </div>
      </div>
    );
  }

  return (
    <section className="max-w-2xl animate-in fade-in-50 duration-200">
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <Card>
        <CardContent>{body}</CardContent>
      </Card>
    </section>
  );
}

export function UsagePanel() {
  const [load, setLoad] = useState<UsageLoad>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void fetchAccountUsage().then((usage) => {
      if (!cancelled) setLoad(usage ? { kind: 'ok', usage } : { kind: 'error' });
    });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  return (
    <UsageView
      load={load}
      onRetry={() => {
        setLoad({ kind: 'loading' });
        setAttempt((n) => n + 1);
      }}
    />
  );
}
