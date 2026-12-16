import { Red_Hat_Display, Red_Hat_Mono } from "next/font/google";

const redHatDisplay = Red_Hat_Display({
  subsets: ["latin"],
  variable: "--font-red-hat-display",
});

const redHatMono = Red_Hat_Mono({
  subsets: ["latin"],
  variable: "--font-red-hat-mono",
});

export const fontVariableClassNames = `${redHatDisplay.variable} ${redHatMono.variable}`;
