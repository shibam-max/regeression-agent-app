import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Regression Agent",
  description: "LLM-driven regression testing assistant — scaffold",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
