import type { Metadata, Viewport } from "next";
import { Inter } from "next/font/google";
import { SiteFooter, SiteHeader } from "@/components/SiteChrome";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });

const description =
  "A competition where the problem is an app. Our judge builds it, attacks it, crashes it and loads it. Only software that survives is accepted.";

export const metadata: Metadata = {
  title: {
    default: "EPIQ BUILD: prove you can ship software that survives production",
    template: "%s · EPIQ BUILD",
  },
  description,
  openGraph: {
    title: "EPIQ BUILD",
    description,
    type: "website",
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0b0b0d" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={inter.variable}>
      <body>
        <SiteHeader />
        <main id="main">{children}</main>
        <SiteFooter />
      </body>
    </html>
  );
}
