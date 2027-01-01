"use client";

import { useTranslations } from "next-intl";
import { Loader2, PauseCircle, TriangleAlert } from "@/components/icons";

import { useAuth } from "@/hooks/use-auth";
import { bannerFor } from "@/lib/account-state/view";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { cn } from "@/lib/utils";

const BANNERS = {
  suspended: {
    icon: PauseCircle,
    title: "suspendedTitle",
    body: "suspendedBody",
    tone: "border-destructive/20 bg-destructive/10 text-destructive",
  },
  past_due: {
    icon: TriangleAlert,
    title: "pastDueTitle",
    body: "pastDueBody",
    tone: "border-status-warning/20 bg-status-warning/10 text-status-warning",
  },
  error: {
    icon: TriangleAlert,
    title: "errorTitle",
    body: "errorBody",
    tone: "border-destructive/20 bg-destructive/10 text-destructive",
  },
} as const;

/**
 * Says why the account is restricted, above every dashboard page. The server
 * and the database do the refusing; this only explains it.
 */
export function AccountStateBanner() {
  const { accountStatus, accountState, accountStateRefreshing, refreshAccountState } =
    useAuth();
  const t = useTranslations("AccountState");
  const kind = bannerFor(accountState);

  // An account that did not resolve already has its own alert.
  if (!kind || (kind === "error" && accountStatus !== "ready")) return null;

  const banner = BANNERS[kind];
  const Icon = banner.icon;

  return (
    <Alert role="status" className={cn("mb-4", banner.tone)}>
      <Icon />
      <AlertTitle>{t(`banner.${banner.title}`)}</AlertTitle>
      <AlertDescription className="text-foreground">
        {t(`banner.${banner.body}`)}
      </AlertDescription>
      <div className="col-start-2 mt-2">
        <Button
          size="sm"
          variant="outline"
          onClick={refreshAccountState}
          disabled={accountStateRefreshing}
        >
          {accountStateRefreshing ? <Loader2 className="animate-spin" /> : null}
          {accountStateRefreshing ? t("checking") : t("checkAgain")}
        </Button>
      </div>
    </Alert>
  );
}
