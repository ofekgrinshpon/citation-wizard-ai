import { useGrowthPreference } from "@/lib/growthPreference";
import { useEffect, useRef } from "react";
import { growthEnabled, trackGrowth } from "@/lib/growth";

// Pricing panels may mount below the fold. Count a view only once in view.
export function useGrowthOfferView() {
  const preference = useGrowthPreference();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!growthEnabled() || !ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(item => item.isIntersecting && item.intersectionRatio >= 0.25)) {
        trackGrowth("pack_view");
        observer.disconnect();
      }
    }, { threshold: 0.25 });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [preference]);
  return ref;
}
