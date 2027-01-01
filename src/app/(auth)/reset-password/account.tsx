// Whose password /reset-password is about to change. A link somebody else
// sent signs the browser in as their login, and only the address shows it.

import { useTranslations } from "next-intl";

/** The view for what the session read gave; no login means a dead link. */
export function sessionState(user: { email?: string } | null) {
  return user
    ? ({ status: "ready", email: user.email ?? "" } as const)
    : ({ status: "expired" } as const);
}

export function AccountLine({ email }: { email: string }) {
  const t = useTranslations("ResetPasswordPage");
  if (!email) return null;
  return (
    <p className="text-sm font-semibold [overflow-wrap:anywhere] text-foreground">
      {t("forAccount", { email })}
    </p>
  );
}
