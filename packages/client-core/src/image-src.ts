// The picture a stored doc holds. No highlighter here: Desktop's Main reads it
// too, to save the original.
export const ext = (path: string) => (path.match(/\.([a-z0-9]{1,10})$/i)?.[1] || "").toLowerCase();
export const mime = (ct: string) => (ct.split(";")[0] ?? "").trim().toLowerCase();
export const IMAGES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

/** The image type a path or content type names, or "". */
export function imageType(path: string, contentType = ""): string {
  const ct = mime(contentType);
  return ct.startsWith("image/") ? ct : IMAGES[ext(path)] || "";
}

/** A data URL for an image doc: a stored data URL, base64 text, or SVG text.
 * SVG is only ever shown through <img>, where its scripts never run. */
export function imageSrc(path: string, content: string, contentType = ""): string | null {
  const type = imageType(path, contentType);
  if (!type) return null;
  const text = content.trim();
  if (/^data:image\/[a-z0-9.+-]+(;[a-z0-9=.+-]+)*,/i.test(text)) return text;
  if (type === "image/svg+xml" && /<svg[\s>]/i.test(text))
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
  const b64 = text.replace(/\s+/g, "");
  if (b64.length >= 8 && b64.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(b64))
    return `data:${type};base64,${b64}`;
  return null;
}
