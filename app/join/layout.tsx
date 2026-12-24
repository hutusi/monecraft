import type { Metadata } from "next";
import type { ReactNode } from "react";

const title = "You're invited to a Monecraft world";
const description = "Open this link to join a friend's world and play together in your browser.";

// Generic on purpose: chat apps fetch and show this for anyone in the
// conversation, so it must not give away the world's name.
export const metadata: Metadata = {
  title,
  description,
  openGraph: { title, description },
  robots: { index: false }
};

export default function JoinLayout({ children }: { children: ReactNode }) {
  return children;
}
