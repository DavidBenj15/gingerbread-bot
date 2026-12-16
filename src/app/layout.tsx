import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "aerie gingerbread pants bot",
  description:
    "Restock monitor for Aerie Real Soft Piping PJ Pant (0496_1770_201, Twine)",
};

export const viewport: Viewport = {
  themeColor: "#020617",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-dvh bg-slate-950 font-sans text-slate-100 antialiased selection:bg-slate-800 selection:text-slate-100">
        {children}
      </body>
    </html>
  );
}
