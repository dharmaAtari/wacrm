"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import {
  dashboardRedirect,
  shouldStartTrial,
  startTrial,
} from "@/lib/account-state/view";
import { Sidebar } from "@/components/layout/sidebar";
import { Header } from "@/components/layout/header";
import { AccountAccessAlert } from "@/components/layout/account-access-alert";
import { AccountStateBanner } from "@/components/layout/account-state-banner";
import { PresenceHeartbeat } from "@/components/presence/presence-heartbeat";
import { BrowserNotificationsListener } from "@/components/notifications/browser-notifications-listener";

// Auth-gated dashboard shell. Extracted from the layout so the layout
// itself can stay a server component and export metadata (noindex) —
// client components can't export Next's metadata object.

function DashboardShellInner({ children }: { children: React.ReactNode }) {
  const { user, loading, accountState, refreshAccountState } = useAuth();
  // The owner's first visit starts the trial: one call, then a reload.
  const [trialTried, setTrialTried] = useState(false);
  const trialRequested = useRef(false);
  const startingTrial = shouldStartTrial(accountState, trialTried);
  // Set only by a load that succeeded and says the account belongs elsewhere.
  const statusPage = dashboardRedirect(accountState, trialTried);
  const router = useRouter();
  const t = useTranslations("DashboardShell");

  // Sidebar drawer state — only used on mobile. On lg+ the sidebar is
  // always visible and this stays at `false` (ignored by the component).
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);

  useEffect(() => {
    if (!loading && !user) {
      router.push("/login");
    }
  }, [user, loading, router]);

  useEffect(() => {
    if (!startingTrial || trialRequested.current) return;
    trialRequested.current = true;
    startTrial()
      .then(refreshAccountState)
      .then(() => setTrialTried(true));
  }, [startingTrial, refreshAccountState]);

  // A full navigation, so the status page never starts from cached state.
  useEffect(() => {
    if (statusPage) window.location.replace(statusPage);
  }, [statusPage]);

  // The first answer is awaited so that a waiting or closed account does not
  // see pages full of errors. A failed load falls through to the app.
  if (
    loading ||
    (user && (accountState.kind === "loading" || startingTrial || statusPage))
  ) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          <p className="text-sm text-muted-foreground">{t("loading")}</p>
        </div>
      </div>
    );
  }

  if (!user) return null;

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background">
      {/* Reports this tab's online/away presence once we know a user is
          signed in. Headless — renders nothing. */}
      <PresenceHeartbeat />
      {/* Desktop alerts for new customer messages (opt-in via Settings →
          Your profile). Headless — renders nothing. */}
      <BrowserNotificationsListener />
      <Header onOpenSidebar={() => setSidebarOpen(true)} />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar open={sidebarOpen} onClose={closeSidebar} />
        {/* Thinner horizontal padding on mobile so cards have room to breathe. */}
        <main className="min-w-0 flex-1 overflow-y-auto p-4 sm:px-6">
          {/* Above every page: writes are being rejected and here's why.
              Renders nothing unless the account/role failed to resolve. */}
          <AccountAccessAlert />
          {/* Suspended, payment due, or the status could not be checked. */}
          <AccountStateBanner />
          {children}
        </main>
      </div>
    </div>
  );
}

export function DashboardShell({ children }: { children: React.ReactNode }) {
  return (
    <AuthProvider>
      <DashboardShellInner>{children}</DashboardShellInner>
    </AuthProvider>
  );
}
