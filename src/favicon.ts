type FaviconConfig = Readonly<{ faviconUrl: string }>;

const defaultLink = '<link rel="icon" type="image/svg+xml" href="icons/easy-wind-local-v1.svg">';
const bundledUrls = new Set([
  '/icons/easy-wind-local-v1.svg',
  '/icons/easy-wind-preview-v1.svg',
  '/icons/easy-wind-production-v1.svg',
]);

/** Render the app template with the resolved assets config. */
export function renderFavicon(html: string, assets?: FaviconConfig): string {
  if (!html.includes(defaultLink)) throw new Error('Missing app favicon link');

  const faviconUrl = assets?.faviconUrl;
  if (faviconUrl === undefined || !bundledUrls.has(faviconUrl)) return html;

  return html.replace(defaultLink, `<link rel="icon" type="image/svg+xml" href="${faviconUrl}">`);
}
