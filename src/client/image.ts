/**
 * Browser-side profile image processing: square crop, 384px, WebP compressed to ~60 KB,
 * SHA-256 of the exact bytes (the DNA commits to this digest).
 */

export const AVATAR_PX = 384;
export const AVATAR_TARGET_BYTES = 60_000;
export const AVATAR_INPUT_MAX = 15 * 1024 * 1024;

export interface Crop {
  /** Zoom ≥ 1: 1 means the short side fills the square. */
  zoom: number;
  /** Centre offset as a fraction of the overflow in each axis, -1..1. */
  x: number;
  y: number;
}

export interface ProcessedImage {
  b64: string;
  mime: "image/webp" | "image/png" | "image/jpeg";
  sha256: string;
  bytes: number;
  px: number;
}

export function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("This file could not be read as an image. Try a PNG, JPEG or WebP."));
    };
    img.src = url;
  });
}

/** Source rectangle for a crop: a square of side `s` inside the image. */
export function cropRect(w: number, h: number, c: Crop) {
  const s = Math.min(w, h) / Math.max(1, c.zoom);
  const sx = (w - s) / 2 + ((w - s) / 2) * clamp(c.x, -1, 1);
  const sy = (h - s) / 2 + ((h - s) / 2) * clamp(c.y, -1, 1);
  return { sx, sy, s };
}
const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));

function toBlob(canvas: HTMLCanvasElement, type: string, q: number): Promise<Blob | null> {
  return new Promise((r) => canvas.toBlob(r, type, q));
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function processAvatar(img: HTMLImageElement, crop: Crop, opts: { px?: number; targetBytes?: number } = {}): Promise<ProcessedImage> {
  const px = opts.px ?? AVATAR_PX;
  const target = opts.targetBytes ?? AVATAR_TARGET_BYTES;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = px;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Your browser could not process the image.");
  const { sx, sy, s } = cropRect(img.naturalWidth, img.naturalHeight, crop);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, sx, sy, s, s, 0, 0, px, px);

  let blob: Blob | null = null;
  let mime: ProcessedImage["mime"] = "image/webp";
  for (const q of [0.86, 0.78, 0.7, 0.6, 0.5, 0.4, 0.32]) {
    blob = await toBlob(canvas, "image/webp", q);
    if (!blob || blob.type !== "image/webp") break; // browser cannot encode WebP
    if (blob.size <= target) break;
  }
  if (!blob || blob.type !== "image/webp") {
    mime = "image/jpeg";
    for (const q of [0.86, 0.75, 0.62, 0.5, 0.4]) {
      blob = await toBlob(canvas, "image/jpeg", q);
      if (blob && blob.size <= target) break;
    }
  }
  if (!blob) throw new Error("Your browser could not compress the image.");
  if (blob.size > target * 1.5) throw new Error("This image stays too large after compression. Try a simpler picture.");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { b64: bytesToB64(bytes), mime, sha256: await sha256HexBytes(bytes), bytes: bytes.length, px };
}
