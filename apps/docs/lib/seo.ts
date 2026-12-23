import { source } from "@/lib/source";

/** Where the site is published, base path included. Set in `next.config.mjs`. */
export const siteUrl = process.env.DOCS_SITE_URL ?? "";

export const siteDescription =
  "Documentation for LaCrew, the open source protocol that gives AI agents onchain budgets, spending caps and approvals.";

/** Absolute URL of a page, with the trailing slash GitHub Pages redirects to. */
export function pageUrl(path: string): string {
  return `${siteUrl}${path.endsWith("/") ? path : `${path}/`}`;
}

const isGenerated = (url: string) => url.startsWith("/reference/");
/** The page a package's reference opens on: `/reference/sdk`, not its symbols. */
const isReferenceIndex = (url: string) => /^\/reference\/[^/]+$/.test(url);

/**
 * A reference page `run-typedoc.mjs` wrote because TypeDoc could not start. It
 * says only that, so search engines should not keep it. TypeDoc's own pages
 * never carry a description, which is how the two are told apart.
 */
export function isPlaceholder(page: { url: string; data: { description?: string } }): boolean {
  return page.url.startsWith("/reference") && Boolean(page.data.description);
}

/**
 * What a reader looking for an answer should land on: every written page and
 * the start of each package's reference. The hundreds of generated symbol pages
 * stay reachable and indexable, but listing them would bury these.
 */
export function listedPages() {
  return source
    .getPages()
    .filter((page) => !isPlaceholder(page))
    .filter((page) => !isGenerated(page.url) || isReferenceIndex(page.url));
}

/** A page's own description, or one that says what a generated page is. */
export function pageDescription(page: {
  url: string;
  data: { title?: string; description?: string };
}) {
  if (page.data.description) return page.data.description;
  if (!page.url.startsWith("/reference")) return siteDescription;
  const pkg = page.url.split("/")[2];
  return pkg
    ? `${page.data.title} in the @lacrew/${pkg} TypeScript API reference.`
    : "TypeScript API reference for the LaCrew SDK and flows packages, generated from source.";
}
