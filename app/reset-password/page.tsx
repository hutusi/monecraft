import type { Metadata } from "next";
import ResetPasswordScreen from "@/components/menu/ResetPasswordScreen";

export const metadata: Metadata = { title: "Choose a new password", robots: { index: false } };

export default function ResetPasswordPage() {
  return <ResetPasswordScreen />;
}
