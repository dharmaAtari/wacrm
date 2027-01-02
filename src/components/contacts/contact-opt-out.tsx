'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Loader2 } from '@/components/icons';
import { useCan } from '@/hooks/use-can';
import { createClient } from '@/lib/supabase/client';
import { markContactOptedOut } from '@/lib/contacts/opt-out-mark';

interface ContactOptOutViewProps {
  optedOutAt: string | null;
  canMark: boolean;
  failed: boolean;
  saving: boolean;
  onMark: () => void;
}

/** The badge once opted out, otherwise the button. There is no undo. */
export function ContactOptOutView({
  optedOutAt,
  canMark,
  failed,
  saving,
  onMark,
}: ContactOptOutViewProps) {
  const t = useTranslations('ContactOptOut');
  const locale = useLocale();

  if (optedOutAt) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant="outline"
          className="border-status-warning/30 bg-status-warning/10 text-status-warning"
        >
          {t('badge')}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {t('since', {
            date: new Date(optedOutAt).toLocaleDateString(locale, {
              year: 'numeric',
              month: 'short',
              day: 'numeric',
            }),
          })}
        </span>
      </div>
    );
  }

  if (!canMark) return null;

  return (
    <div className="flex flex-col items-start gap-1">
      <Button variant="outline" size="sm" onClick={onMark} disabled={saving}>
        {saving && <Loader2 className="size-4 animate-spin" />}
        {t('markButton')}
      </Button>
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {t('failed')}
        </p>
      )}
    </div>
  );
}

interface ContactOptOutProps {
  contactId: string;
  optedOutAt: string | null;
  /** Called with the database's time, only after the save succeeded. */
  onOptedOut: (optedOutAt: string) => void;
}

export function ContactOptOut({ contactId, optedOutAt, onOptedOut }: ContactOptOutProps) {
  const t = useTranslations('ContactOptOut');
  const canMark = useCan('send-messages');
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  async function confirm() {
    setConfirming(false);
    setFailed(false);
    setSaving(true);
    const savedAt = await markContactOptedOut(createClient(), contactId);
    setSaving(false);
    if (savedAt) onOptedOut(savedAt);
    else setFailed(true);
  }

  return (
    <>
      <ContactOptOutView
        optedOutAt={optedOutAt}
        canMark={canMark}
        failed={failed}
        saving={saving}
        onMark={() => setConfirming(true)}
      />
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('confirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('confirmBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col">
            <Button variant="destructive" onClick={() => void confirm()}>
              {t('confirm')}
            </Button>
            <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
