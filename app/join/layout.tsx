import type { Metadata, ResolvingMetadata } from "next";
import type { ReactNode } from "react";

const title = "You're invited to a Monecraft world";
const description = "Open this link to join a friend's world and play together in your browser.";

// Generic on purpose: chat apps fetch and show this for anyone in the
// conversation, so it must not give away the world's name.
export async function generateMetadata(_props: unknown, parent: ResolvingMetadata): Promise<Metadata> {
  // A page's openGraph replaces its parent's whole, picture included.
  const { openGraph } = await parent;
  return {
    title,
    description,
    openGraph: { title, description, type: "website", siteName: openGraph?.siteName, images: openGraph?.images },
    robots: { index: false }
  };
}

export default function JoinLayout({ children }: { children: ReactNode }) {
  return children;
}
