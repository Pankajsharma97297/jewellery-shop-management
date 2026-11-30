import type { Metadata } from "next";
import AuthProvider from "./auth-context-wrapper";
import ServiceWorkerRegistration from "./service-worker-registration";
import "./globals.css";

export const metadata: Metadata = {
  title: "Naveen Jewellers | Shop Management",
  description: "Jewellery billing, inventory and shop management for Naveen Jewellers.",
  manifest: "/manifest.webmanifest",
  applicationName: "Naveen Jewellers Management",
  appleWebApp: { capable: true, title: "Naveen Jewellers", statusBarStyle: "default" },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="hi">
      <body className="min-h-full flex flex-col" suppressHydrationWarning>
        <AuthProvider>
          {children}
          <ServiceWorkerRegistration />
        </AuthProvider>
      </body>
    </html>
  );
}
