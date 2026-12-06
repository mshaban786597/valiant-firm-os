import Link from "next/link";
import { GSC_WINDOWS, type GscWindow } from "@/lib/seo/windows";

/**
 * The 3 / 7 / 15 / 28 day switch for Search Console figures. A plain link per
 * window, so the choice lives in the address and survives a refresh.
 */
export function WindowChips({
  basePath,
  days,
  params = {},
  defaultDays = 28,
}: {
  basePath: string;
  days: GscWindow;
  /** Other address parameters to keep, e.g. the chosen site. */
  params?: Record<string, string | undefined>;
  /** The period the page shows when the address names none; it is left out of the link. */
  defaultDays?: GscWindow;
}) {
  const href = (w: GscWindow) => {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v) q.set(k, v);
    });
    if (w !== defaultDays) q.set("days", String(w));
    const s = q.toString();
    return s ? `${basePath}?${s}` : basePath;
  };
  return (
    <div className="flex flex-wrap items-center gap-2" aria-label="Period">
      <span className="text-xs font-semibold text-muted">Period</span>
      {GSC_WINDOWS.map((w) => (
        <Link
          key={w}
          href={href(w)}
          aria-current={w === days ? "true" : undefined}
          className={`rounded-lg border px-2.5 py-1 text-xs font-semibold ${
            w === days ? "border-valiant/40 bg-valiant-soft" : "border-card-border text-muted hover:text-foreground"
          }`}
        >
          {w} days
        </Link>
      ))}
    </div>
  );
}
