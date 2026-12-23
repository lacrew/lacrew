import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page";
import { createRelativeLink } from "fumadocs-ui/mdx";
import { getMDXComponents } from "@/components/mdx";
import { isPlaceholder, pageDescription, pageUrl } from "@/lib/seo";
import { source } from "@/lib/source";

type PageParams = { params: Promise<{ slug?: string[] }> };

export default async function Page(props: PageParams) {
  const { slug } = await props.params;
  const page = source.getPage(slug);
  if (!page) notFound();

  const MDX = page.data.body;

  return (
    <DocsPage toc={page.data.toc} full={page.data.full}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <MDX
          components={getMDXComponents({
            // Keeps the `./protocol/overview.md` style links in the content
            // working as page links.
            a: createRelativeLink(source, page),
          })}
        />
      </DocsBody>
    </DocsPage>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: PageParams): Promise<Metadata> {
  const { slug } = await props.params;
  const page = source.getPage(slug);
  if (!page) notFound();

  const url = pageUrl(page.url);
  const description = pageDescription(page);
  return {
    // The home page's title already ends with the site's name; the title
    // template would otherwise say it twice.
    title: page.url === "/" ? { absolute: page.data.title } : page.data.title,
    description,
    ...(isPlaceholder(page) ? { robots: { index: false, follow: true } } : {}),
    // One address per page: the export also answers at `/slug` and `/slug.html`.
    alternates: { canonical: url },
    openGraph: {
      type: "article",
      siteName: "LaCrew docs",
      title: page.data.title,
      description,
      url,
    },
    twitter: { card: "summary", site: "@lacrewxyz" },
  };
}
