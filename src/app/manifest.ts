import type { MetadataRoute } from "next";

/**
 * What makes the tool installable: a phone or computer that reads this can
 * put Agency OS on the home screen and open it in its own window, like an
 * app from a store. It is the same tool at the same address; nothing is
 * stored on the device except the icon and an offline notice.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Valiant Firm Agency OS",
    short_name: "Valiant OS",
    description: "The agency's command center: clients, websites, SEO, the AI team and what needs a decision.",
    start_url: "/dashboard",
    scope: "/",
    display: "standalone",
    background_color: "#0B0D14",
    theme_color: "#0B0D14",
    icons: [
      { src: "/app/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/app/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/app/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [
      { name: "AI Team", url: "/ai-team", icons: [{ src: "/app/icon-192.png", sizes: "192x192" }] },
      { name: "Review & Approvals", short_name: "Approvals", url: "/approvals", icons: [{ src: "/app/icon-192.png", sizes: "192x192" }] },
      { name: "Delivery", url: "/delivery", icons: [{ src: "/app/icon-192.png", sizes: "192x192" }] },
    ],
  };
}
