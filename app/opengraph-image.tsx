import { ImageResponse } from "next/og";
import { SocialCard } from "@/lib/ui/socialCard";

export const alt = "Monecraft, a voxel game you play in the browser";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpenGraphImage() {
  return new ImageResponse(<SocialCard />, size);
}
