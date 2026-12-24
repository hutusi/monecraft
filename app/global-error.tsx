"use client";

// Stands in for the root layout when that is what failed, so it brings its own
// document, styles and font.
import "./base.css";
import "./hud.css";
import "./menu.css";
import ErrorScreen from "@/components/menu/ErrorScreen";
import { pixelFont } from "./fonts";

export default function GlobalError({ error }: { error: Error }) {
  return (
    <html lang="en" className={pixelFont.variable}>
      <body>
        <title>Monecraft</title>
        <ErrorScreen error={error} />
      </body>
    </html>
  );
}
