import "./base.css";
import "./hud.css";
import "./ui.css";
import "./menu.css";
import "./touch.css";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import ServiceWorkerRegistration from "@/components/ServiceWorkerRegistration";
import { pixelFont } from "./fonts";

const description = "Build, explore and survive in a world made of blocks, alone or with friends. Free, in your browser, nothing to install.";

export const metadata: Metadata = {
  title: "Monecraft",
  description,
  // Shared links need absolute image URLs. Unset, Next takes the deployment's
  // address on Vercel (from its system environment variables, exposed by default),
  // but localhost anywhere else: a build hosted elsewhere needs the variable for
  // its link previews even without the online stack.
  metadataBase: process.env.BETTER_AUTH_URL ? new URL(process.env.BETTER_AUTH_URL) : undefined,
  openGraph: { title: "Monecraft", description, type: "website", siteName: "Monecraft" },
  twitter: { card: "summary_large_image" }
};

export const viewport: Viewport = {
  themeColor: "#2a2d3a",
  width: "device-width",
  initialScale: 1,
  // A game surface: pinch/double-tap zoom would fight the touch controls
  // (iOS also needs the touch-action CSS in base.css — it ignores this alone).
  userScalable: false,
  // Extend under notches; safe-area-inset vars pad the HUD back out.
  viewportFit: "cover",
  // The soft keyboard (chat, anvil rename) resizes the layout instead of
  // covering the input.
  interactiveWidget: "resizes-content"
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={pixelFont.variable}>
      <body>
        <ServiceWorkerRegistration />
        {children}
      </body>
    </html>
  );
}
