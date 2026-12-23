import type { MetadataRoute } from "next";
import { listedPages, pageUrl } from "@/lib/seo";

export const dynamic = "force-static";

export default function sitemap(): MetadataRoute.Sitemap {
  return listedPages().map((page) => ({ url: pageUrl(page.url) }));
}
