import type { Metadata, Viewport } from "next";
import { PwaRegister } from "@/components/pwa-register";
import { NetworkGuard } from "@/components/network-guard";
import { UpdateBanner } from "@/components/update-banner";
import { WorkspaceShell } from "@/components/workspace-shell";
import { ActionDialogProvider } from "@/components/action-dialog";
import "./globals.css";
import "./redesign.css";
import "./action-dialog.css";
import "./workflows.css";
import "./owner-workspace.css";
import "./workspace-shell.css";

export const metadata: Metadata = {
  title: "NNN SERVICE — маслосервис",
  description: "История автомобиля, замена масла и прозрачный учет",
  applicationName: "NNN SERVICE",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [{ url: "/icon.svg", type: "image/svg+xml" }, { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }],
    apple: "/icons/apple-touch-icon.png",
  },
  appleWebApp: { capable: true, statusBarStyle: "black-translucent", title: "NNN SERVICE" },
};

export const viewport: Viewport = {
  themeColor: "#171b25",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ru">
      <body>
        <ActionDialogProvider><WorkspaceShell>{children}</WorkspaceShell></ActionDialogProvider>
        <NetworkGuard />
        <UpdateBanner />
        <PwaRegister />
      </body>
    </html>
  );
}
