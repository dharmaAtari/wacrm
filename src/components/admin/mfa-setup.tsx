'use client'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { CheckCircle, CircleAlert, Loader2, Shield } from '@/components/icons'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  chooseMfaState,
  listFactors,
  startEnrolment,
  type Factor,
  type MfaClient,
} from '@/lib/admin/mfa'
import { APP_FORMAT_LOCALE } from '@/lib/i18n/format-locale'
import { createClient } from '@/lib/supabase/client'

export type MfaViewState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'enrol'; factorId: string; qrCode: string; secret: string; adding: boolean }
  | { kind: 'code'; factors: Factor[] }
  | { kind: 'verified'; factors: Factor[] }

interface MfaViewProps {
  view: MfaViewState
  onRetry: () => void
  /** False when the code was not accepted. */
  onVerify: (factorId: string, code: string) => Promise<boolean>
  onAdd: () => void
  onCancel: () => void
}

function CodeForm({
  factors,
  factorId,
  submitLabel,
  onVerify,
}: {
  /** The authenticators to choose from, when there is more than one. */
  factors?: Factor[]
  factorId: string
  submitLabel: string
  onVerify: MfaViewProps['onVerify']
}) {
  const t = useTranslations('Admin.mfa')
  const [chosen, setChosen] = useState(factorId)
  const [code, setCode] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState(false)

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (sending) return
    setSending(true)
    setFailed(false)
    // On success the page reloads, so the button stays disabled.
    if (await onVerify(chosen, code.trim())) return
    setSending(false)
    setFailed(true)
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      {factors && factors.length > 1 ? (
        <div className="flex flex-col gap-1">
          <Label htmlFor="factor" className="font-semibold">
            {t('authenticatorLabel')}
          </Label>
          <select
            id="factor"
            value={chosen}
            onChange={(event) => setChosen(event.target.value)}
            className="h-8 w-full rounded-lg border border-input border-b-input-underline bg-card px-2 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {factors.map((factor, index) => (
              <option key={factor.id} value={factor.id}>
                {t('authenticatorOption', {
                  number: index + 1,
                  date: new Date(factor.created_at).toLocaleDateString(APP_FORMAT_LOCALE, {
                    dateStyle: 'medium',
                  }),
                })}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <div className="flex flex-col gap-1">
        <Label htmlFor="code" className="font-semibold">
          {t('codeLabel')}
        </Label>
        <Input
          id="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          required
          value={code}
          onChange={(event) => setCode(event.target.value)}
          aria-invalid={failed || undefined}
          aria-describedby={failed ? 'code-error' : undefined}
        />
        {failed ? (
          <p id="code-error" role="alert" className="text-sm text-destructive">
            {t('codeRejected')}
          </p>
        ) : null}
      </div>
      <Button type="submit" disabled={sending}>
        {sending ? <Loader2 className="animate-spin" /> : null}
        {sending ? t('verifying') : submitLabel}
      </Button>
    </form>
  )
}

/** The two-factor card, one state at a time. */
export function MfaView({ view, onRetry, onVerify, onAdd, onCancel }: MfaViewProps) {
  const t = useTranslations('Admin.mfa')

  if (view.kind === 'loading') {
    return (
      <Card className="mx-auto w-full max-w-md">
        <CardContent className="flex flex-col items-center gap-3 py-12" role="status">
          <Loader2 className="size-6 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">{t('loading')}</p>
        </CardContent>
      </Card>
    )
  }

  const Icon = view.kind === 'error' ? CircleAlert : view.kind === 'verified' ? CheckCircle : Shield
  const title = {
    error: 'errorTitle',
    enrol: view.kind === 'enrol' && view.adding ? 'addTitle' : 'enrolTitle',
    code: 'codeTitle',
    verified: 'verifiedTitle',
  }[view.kind]

  return (
    <Card className="mx-auto w-full max-w-md">
      <CardHeader className="justify-items-center text-center">
        <div
          className={`mb-2 flex size-12 items-center justify-center rounded-lg ${
            view.kind === 'error'
              ? 'bg-destructive/10 text-destructive'
              : 'bg-primary/10 text-brand-text'
          }`}
        >
          <Icon className="size-6" />
        </div>
        <CardTitle className="text-xl">
          <h1>{t(title)}</h1>
        </CardTitle>
        <CardDescription>
          {view.kind === 'verified'
            ? t('verifiedBody', { count: view.factors.length })
            : t(
                { error: 'errorBody', enrol: 'enrolBody', code: 'codeBody' }[view.kind],
              )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {view.kind === 'error' ? <Button onClick={onRetry}>{t('retry')}</Button> : null}

        {view.kind === 'enrol' ? (
          <>
            {/* Dark mode needs a light ground for the code to scan. */}
            <div className="self-center rounded-lg bg-card p-2 dark:bg-foreground">
              {/* eslint-disable-next-line @next/next/no-img-element -- a data URL from the auth server */}
              <img src={view.qrCode} alt={t('qrAlt')} width={192} height={192} />
            </div>
            <div className="text-center">
              <p className="text-xs text-muted-foreground">{t('secretLabel')}</p>
              <code className="break-all select-all">{view.secret}</code>
            </div>
            <CodeForm
              key={view.factorId}
              factorId={view.factorId}
              submitLabel={t('turnOn')}
              onVerify={onVerify}
            />
            {view.adding ? (
              <Button variant="outline" onClick={onCancel}>
                {t('cancel')}
              </Button>
            ) : null}
          </>
        ) : null}

        {view.kind === 'code' ? (
          <CodeForm
            factors={view.factors}
            factorId={view.factors[0].id}
            submitLabel={t('verify')}
            onVerify={onVerify}
          />
        ) : null}

        {view.kind === 'verified' ? (
          <>
            <Link href="/admin" className={buttonVariants()}>
              {t('openAdmin')}
            </Link>
            <Button variant="outline" onClick={onAdd}>
              {t('addFactor')}
            </Button>
          </>
        ) : null}
      </CardContent>
    </Card>
  )
}

const mfaClient = () => createClient().auth.mfa as unknown as MfaClient

/** Sets up two-factor, or asks for a code. `fresh` comes from the server. */
export function MfaSetup({ fresh }: { fresh: boolean }) {
  const [view, setView] = useState<MfaViewState>({ kind: 'loading' })
  const started = useRef(false)

  // Neither sets state before it waits: the caller shows "loading" first.
  const enrol = useCallback(async (adding: boolean) => {
    try {
      setView({ kind: 'enrol', adding, ...(await startEnrolment(mfaClient())) })
    } catch {
      setView({ kind: 'error' })
    }
  }, [])

  const load = useCallback(
    () =>
      listFactors(mfaClient()).then(
        (factors) => {
          const state = chooseMfaState(factors, fresh)
          if (state.kind === 'enrol') return enrol(false)
          setView(state)
        },
        () => setView({ kind: 'error' }),
      ),
    [fresh, enrol],
  )

  useEffect(() => {
    // Once only: a second run would remove the factor the first one made.
    if (started.current) return
    started.current = true
    void load()
  }, [load])

  const verify = async (factorId: string, code: string) => {
    try {
      const { error } = await createClient().auth.mfa.challengeAndVerify({ factorId, code })
      if (error) return false
    } catch {
      return false
    }
    // A full load, so the server reads the new session.
    window.location.reload()
    return true
  }

  const reload = () => {
    setView({ kind: 'loading' })
    void load()
  }

  return (
    <MfaView
      view={view}
      onRetry={reload}
      onVerify={verify}
      onAdd={() => {
        setView({ kind: 'loading' })
        void enrol(true)
      }}
      onCancel={reload}
    />
  )
}
