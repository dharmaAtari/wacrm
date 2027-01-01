"use client";

import { useEffect } from "react";
import { useTranslations } from "next-intl";
import {
  CircleAlert,
  Hourglass,
  Loader2,
  MessageSquare,
  XCircle,
} from "@/components/icons";

import { useAuth } from "@/hooks/use-auth";
import { statusScreen } from "@/lib/account-state/view";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

const SCREENS = {
  created: { icon: Hourglass, tone: "bg-primary/10 text-primary" },
  pending: { icon: Hourglass, tone: "bg-primary/10 text-primary" },
  cancelled: { icon: XCircle, tone: "bg-destructive/10 text-destructive" },
  open: { icon: MessageSquare, tone: "bg-primary/10 text-primary" },
  error: { icon: CircleAlert, tone: "bg-destructive/10 text-destructive" },
} as const;

/** The pending and cancelled pages: one centred card, no sidebar. */
export function AccountStatusScreen() {
  const {
    user,
    loading,
    accountState,
    accountStateRefreshing,
    refreshAccountState,
    signOut,
  } = useAuth();
  const t = useTranslations("AccountState");

  // Without a session here (the proxy guards these pages) the state can never
  // load: say so rather than spin, and do not redirect.
  const screen = !loading && !user ? "error" : statusScreen(accountState);

  useEffect(() => {
    if (screen === "leave") window.location.replace("/dashboard");
  }, [screen]);

  if (screen === "loading" || screen === "leave") {
    return (
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col items-center gap-3 py-12" role="status">
          <Loader2 className="size-6 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">{t("loading")}</p>
        </CardContent>
      </Card>
    );
  }

  const { icon: Icon, tone } = SCREENS[screen];

  return (
    <Card className="w-full max-w-md">
      <CardHeader className="justify-items-center text-center">
        <div className={`mb-2 flex size-12 items-center justify-center rounded-lg ${tone}`}>
          <Icon className="size-6" />
        </div>
        <CardTitle className="text-xl">
          <h1>{t(`${screen}.title`)}</h1>
        </CardTitle>
        <CardDescription>{t(`${screen}.body`)}</CardDescription>
        {screen === "pending" ? (
          <CardDescription>{t("pending.invite")}</CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {screen === "open" || screen === "created" ? (
          // For `created`, opening the dashboard tries to start the trial again.
          <Button onClick={() => window.location.replace("/dashboard")}>
            {t(`${screen}.action`)}
          </Button>
        ) : (
          <Button
            // Without a session only a reload can recover.
            onClick={user ? refreshAccountState : () => window.location.reload()}
            disabled={accountStateRefreshing}
          >
            {accountStateRefreshing ? <Loader2 className="animate-spin" /> : null}
            {accountStateRefreshing ? t("checking") : t("checkAgain")}
          </Button>
        )}
        <Button variant="outline" onClick={signOut}>
          {t("signOut")}
        </Button>
      </CardContent>
    </Card>
  );
}
