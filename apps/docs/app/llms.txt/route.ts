import { listedPages, pageDescription, pageUrl, siteDescription } from "@/lib/seo";

/** The docs as a list an answer engine can read in one request (llmstxt.org). */

export const dynamic = "force-static";

export function GET(): Response {
  const pages = listedPages()
    .filter((page) => page.url !== "/")
    .map((page) => `- [${page.data.title}](${pageUrl(page.url)}): ${pageDescription(page)}`);
  const body = `# LaCrew docs

> ${siteDescription}

LaCrew has had an internal audit, not an external one. Use it on test networks only, never with real funds.

## Pages

${pages.join("\n")}

## Elsewhere

- [LaCrew website](https://lacrew.xyz): guides, crew templates, comparisons and pricing
- [Source code](https://github.com/lacrew/lacrew): contracts, SDK and orchestrator (Apache-2.0)
`;
  return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });
}
