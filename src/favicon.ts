type FaviconConfig = Readonly<{ faviconUrl: string }>;

export const defaultFaviconLink = '<link rel="icon" type="image/svg+xml" href="icons/easy-wind-local-v1.svg">';
export const bundledFaviconUrls = Object.freeze([
  '/icons/easy-wind-local-v1.svg',
  '/icons/easy-wind-preview-v1.svg',
  '/icons/easy-wind-production-v1.svg',
]);

/** Render the app template with the resolved assets config. */
export function renderFavicon(html: string, assets?: FaviconConfig): string {
  if (!html.includes(defaultFaviconLink)) throw new Error('Missing app favicon link');

  const faviconUrl = assets?.faviconUrl;
  if (faviconUrl === undefined || !bundledFaviconUrls.includes(faviconUrl)) return html;

  return html.replace(defaultFaviconLink, `<link rel="icon" type="image/svg+xml" href="${faviconUrl}">`);
}
