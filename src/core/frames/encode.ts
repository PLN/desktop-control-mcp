// Crop, scale and encode screenshots through sharp, with the process pixel limit always applied (§6.2).
import sharp from 'sharp';
import type { RawImage } from '../../api/facets.js';
import type { Rect, Size } from '../../api/geometry.js';

export const MAX_IMAGE_SIDE = 4096;

export type ImageFormat = 'jpeg' | 'png' | 'webp';
export const MIME: Record<ImageFormat, 'image/jpeg' | 'image/png' | 'image/webp'> = {
  jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
};

/** The size a source rectangle is shown at: fit into max, never enlarged, at most 4096 per side. */
export function fitSize(source: Size, maxWidth: number, maxHeight: number): Size {
  const mw = Math.min(maxWidth, MAX_IMAGE_SIDE);
  const mh = Math.min(maxHeight, MAX_IMAGE_SIDE);
  const s = Math.min(1, mw / source.width, mh / source.height);
  return { width: Math.max(1, Math.round(source.width * s)), height: Math.max(1, Math.round(source.height * s)) };
}

export async function encodeImage(
  raw: RawImage, crop: Rect, out: Size, format: ImageFormat, quality: number, limitInputPixels: number,
): Promise<Uint8Array> {
  let img = sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 4 }, limitInputPixels })
    .extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height });
  if (out.width !== crop.width || out.height !== crop.height) {
    img = img.resize(out.width, out.height, { fit: 'fill', kernel: 'lanczos3' });
  }
  img = img.removeAlpha();
  if (format === 'jpeg') img = img.jpeg({ quality, mozjpeg: false });
  else if (format === 'webp') img = img.webp({ quality });
  else img = img.png({ compressionLevel: 6 });
  const buf = await img.toBuffer();
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Decodes JPEG or PNG to RGBA (BackendHost.images). */
export async function decodeImage(data: Uint8Array, limitInputPixels: number): Promise<RawImage> {
  const { data: px, info } = await sharp(data, { limitInputPixels }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8Array(px.buffer, px.byteOffset, px.byteLength) };
}
