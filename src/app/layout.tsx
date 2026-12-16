import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { fontVariableClassNames } from "./fonts";
import "./globals.css";

export const metadata: Metadata = {
  title: "gingerbread pants monitor",
  description:
    "Restock monitor for Aerie Real Soft Piping PJ Pant (Gingerbread)",
};

export const viewport: Viewport = {
  themeColor: "#050c1c",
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
    <html lang="en" className={`dark ${fontVariableClassNames}`}>
      <body className="min-h-dvh bg-[#050c1c] font-text lowercase text-[#eef2f6] antialiased selection:bg-[#1c2840] selection:text-[#eef2f6]">
        {children}
      </body>
    </html>
  );
}
