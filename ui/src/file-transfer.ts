/** Files travel as base64 parts; 750,000 bytes encode to exactly 1,000,000 characters. */
import { call } from "./call.ts";
import type { FileRef } from "./types.ts";

const PART_BYTES = 750_000;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Upload a file in parts; resolves to its id for `files` on post or reply. */
export async function uploadFile(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let id: string | undefined;
  for (let start = 0; start < bytes.length || id === undefined; start += PART_BYTES) {
    const done = start + PART_BYTES >= bytes.length;
    const base64 = toBase64(bytes.subarray(start, start + PART_BYTES));
    const first = { name: file.name, contentType: file.type || "application/octet-stream" };
    id = (await call("files.upload", id ? { file: id, base64, done } : { ...first, base64, done })).id;
    if (done) break;
  }
  return id!;
}

const blobs = new Map<string, Promise<string>>();

/** An object URL for an attachment, fetched once per page load. */
export function fileUrl(ref: FileRef): Promise<string> {
  let url = blobs.get(ref.id);
  if (!url) {
    url = (async () => {
      const first = await call("files.download", { id: ref.id, part: 0 });
      const parts = [first.base64];
      for (let part = 1; part < first.parts; part++) parts.push((await call("files.download", { id: ref.id, part })).base64);
      const chunks = parts.map((p) => Uint8Array.from(atob(p), (c) => c.charCodeAt(0)));
      return URL.createObjectURL(new Blob(chunks, { type: ref.contentType }));
    })();
    url.catch(() => blobs.delete(ref.id));
    blobs.set(ref.id, url);
  }
  return url;
}
