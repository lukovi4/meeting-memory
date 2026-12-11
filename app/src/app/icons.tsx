// Lucide icons with a 1.5 px on-screen stroke (absoluteStrokeWidth). Sizes in
// use: 20 for menu, search, back and close; 16 for people and send; 14 inside
// the conversation; 12 for sort arrows. Keep the size in sync with the CSS,
// otherwise the stroke is no longer 1.5 px.

import type { LucideIcon } from "lucide-react";

export function Icon({ icon: Glyph, size, className }: { icon: LucideIcon; size: number; className?: string }) {
  return <Glyph size={size} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" className={className} />;
}
