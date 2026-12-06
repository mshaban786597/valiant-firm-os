import type { ReactNode } from "react";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { MobileNav } from "@/components/layout/mobile-nav";
import { CommandMenu } from "@/components/shell/command-menu";
import { InstallBanner } from "@/components/shell/install-app";
import { PermissionsProvider } from "@/components/providers/permissions-provider";
import { requireSessionOrg } from "@/lib/session-org";

export default async function AppShellLayout({
  children,
}: {
  children: ReactNode;
}) {
  const { role } = await requireSessionOrg();
  return (
    <PermissionsProvider role={role}>
      <div className="flex min-h-screen text-foreground">
        <AppSidebar />
        <div className="flex min-h-screen min-w-0 flex-1 flex-col">
          <MobileNav />
          <InstallBanner />
          <main className="min-w-0 flex-1">{children}</main>
        </div>
        <CommandMenu />
      </div>
    </PermissionsProvider>
  );
}
