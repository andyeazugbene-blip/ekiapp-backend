/**
 * Small copies of uploaded photos, made by Vercel's image service. The settings
 * are under "images" in vercel.json and must allow every link made here.
 *
 * The original is never changed. If the small copy can't be made (over the
 * monthly limit, or not running on Vercel) the page loads the original instead.
 * Link previews keep the original: they have no way to fall back.
 */
import { esc } from "./page-widgets";

/** Few sizes on purpose: every photo and size counts towards the monthly limit. */
export const PHOTO_WIDTH = { list: 480, full: 1080 } as const;
export type PhotoSize = keyof typeof PHOTO_WIDTH;
export const PHOTO_QUALITY = 75;

/** Public photos in Eki's upload store. Chat, identity and dispute files are left out. */
export const OWN_PHOTO = /^https:\/\/pub-29ae2f4344894a4bb136efd5be978924\.r2\.dev\/(?:(?:product|avatar|cover|review)\/[^?#]+|seed-[^/?#]+)$/;

export function smallPhoto(url: string, size: PhotoSize): string {
  return OWN_PHOTO.test(url) ? `/_vercel/image?url=${encodeURIComponent(url)}&w=${PHOTO_WIDTH[size]}&q=${PHOTO_QUALITY}` : url;
}

/** For onerror. No quotes in it, so page scripts can use it inside a string. */
export const USE_ORIGINAL = "this.onerror=null;this.src=this.dataset.full";

/** The src of an <img>, escaped, with the original to fall back on. */
export function photoSrc(url: string, size: PhotoSize): string {
  const small = smallPhoto(url, size);
  return small === url ? `src="${esc(url)}"` : `src="${esc(small)}" data-full="${esc(url)}" onerror="${USE_ORIGINAL}"`;
}

/** The same as smallPhoto, for scripts that draw photos in the browser. */
export const SMALL_PHOTO_JS = `function smallPhoto(url, width){ return ${OWN_PHOTO}.test(url) ? '/_vercel/image?url=' + encodeURIComponent(url) + '&w=' + (width || ${PHOTO_WIDTH.list}) + '&q=${PHOTO_QUALITY}' : url; }`;
