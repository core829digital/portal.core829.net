import type { Metadata } from "next";
import { SiteSubscribers } from "@/components/admin/site/SiteSubscribers";

export const metadata: Metadata = { title: "Iscritti newsletter" };

export default function Page() {
  return <SiteSubscribers />;
}
