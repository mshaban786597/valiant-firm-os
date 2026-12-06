import type { ReactNode } from "react";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { MobileNav } from "@/components/layout/mobile-nav";
import { CommandMenu } from "@/components/shell/command-menu";
import { InstallBanner } from "@/components/shell/install-app";
import { AssistantDock } from "@/components/team/assistant-dock";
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
          {/* Room at the bottom so the voice chat button never covers the last line of a page. */}
          <main className="min-w-0 flex-1 pb-24">{children}</main>
        </div>
        <CommandMenu />
        <AssistantDock />
      </div>
    </PermissionsProvider>
  );
}
