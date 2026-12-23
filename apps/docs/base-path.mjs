/**
 * GitHub Pages serves a project site under /<repo>, so the export needs that
 * prefix baked in. A custom domain (docs.lacrew.xyz) serves from the root
 * instead: build with DOCS_BASE_PATH="" and DOCS_ORIGIN="https://docs.lacrew.xyz"
 * once that DNS record exists.
 */
export const basePath = process.env.DOCS_BASE_PATH ?? "/lacrew";

/** Scheme and host the site is served from, for canonical URLs and the sitemap. */
export const origin = process.env.DOCS_ORIGIN ?? "https://lacrew.github.io";
