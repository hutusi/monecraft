"use client";

import ErrorScreen from "@/components/menu/ErrorScreen";

export default function PageError({ error }: { error: Error }) {
  return <ErrorScreen error={error} />;
}
