import type { ClaudeImage } from "@/lib/ai/claude";
import type { PsiResult } from "@/lib/research/psi";

/**
 * Pictures of a prospect's home page for the design review, taken from
 * Google's page test (no browser runs on this server). The whole-page
 * picture is cut to the top of the page, where a visitor decides whether to
 * stay, and made small enough to store. Without the image library the test's
 * own small first-screen picture is used instead.
 */

export interface Shot {
  view: "desktop" | "mobile";
  /** "top" = the top of the whole page, readable; "thumb" = the small first-screen picture. */
  kind: "top" | "thumb";
  mediaType: "image/jpeg";
  base64: string;
  width: number;
  height: number;
}

const bytes = (dataUri: string) => Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64");

async function cropTop(full: NonNullable<PsiResult["full"]>, keepHeight: number, outWidth: number): Promise<{ base64: string; width: number; height: number } | null> {
  try {
    const sharp = (await import("sharp")).default;
    const height = Math.min(full.height, keepHeight);
    const width = Math.min(full.width, outWidth);
    const out = await sharp(bytes(full.data))
      .extract({ left: 0, top: 0, width: full.width, height })
      .resize({ width })
      .jpeg({ quality: 68 })
      .toBuffer({ resolveWithObject: true });
    return { base64: out.data.toString("base64"), width: out.info.width, height: out.info.height };
  } catch {
    return null;
  }
}

/** One picture per view that has one. Never throws. */
export async function prepareShots(mobile: PsiResult | null, desktop: PsiResult | null): Promise<Shot[]> {
  const shots: Shot[] = [];
  const views: [Shot["view"], PsiResult | null, number, number][] = [
    // About two desktop screens and three phone screens: the part of the page that sells or does not.
    ["desktop", desktop, 1900, 1000],
    ["mobile", mobile, 2000, 412],
  ];
  for (const [view, result, keep, width] of views) {
    if (!result?.ok) continue;
    const top = result.full ? await cropTop(result.full, keep, width) : null;
    if (top) shots.push({ view, kind: "top", mediaType: "image/jpeg", ...top });
    else if (result.thumb?.startsWith("data:image/jpeg")) shots.push({ view, kind: "thumb", mediaType: "image/jpeg", base64: result.thumb.slice(result.thumb.indexOf(",") + 1), width: view === "desktop" ? 500 : 250, height: 0 });
  }
  return shots;
}

export function shotsForClaude(shots: Shot[]): ClaudeImage[] {
  return shots.map((s) => ({
    mediaType: s.mediaType,
    base64: s.base64,
    label:
      s.view === "desktop"
        ? `Picture 1: the top of the home page as a desktop browser draws it${s.kind === "thumb" ? " (small picture: judge the layout, not the small text)" : ""}.`
        : `Picture ${shots.length > 1 ? 2 : 1}: the top of the home page as a phone draws it${s.kind === "thumb" ? " (small picture)" : ""}.`,
  }));
}
