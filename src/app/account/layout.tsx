import type { Metadata } from "next";
import type { ReactNode } from "react";

import { AuthProvider } from "@/hooks/use-auth";

// The pending and cancelled pages sit outside the (dashboard) group: no
// sidebar, and nothing that reads business data.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function AccountLayout({ children }: { children: ReactNode }) {
  return (
    <AuthProvider>
      <main className="flex min-h-screen items-center justify-center bg-background px-4">
        {children}
      </main>
    </AuthProvider>
  );
}
