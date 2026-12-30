import { cn } from "@/lib/cn";

/**
 * A cover image shown whole, never cropped. Covers come in several shapes
 * (16:7 banner, 16:9, square, older uploads), so whatever space the image
 * leaves in its frame is filled with a blurred copy of the same image rather
 * than cutting the picture to fit. The caller sizes the frame (for example
 * `aspect-[16/7] w-full`) and rounds it.
 */
export function WholeCoverImage({ src, alt = "", className }: { src: string; alt?: string; className?: string }) {
  return (
    <div className={cn("relative overflow-hidden bg-muted", className)}>
      {/* eslint-disable-next-line @next/next/no-img-element -- covers are served by the app's own upload route */}
      <img src={src} alt="" aria-hidden className="absolute inset-0 size-full scale-110 object-cover blur-xl" />
      {/* eslint-disable-next-line @next/next/no-img-element -- covers are served by the app's own upload route */}
      <img src={src} alt={alt} className="relative size-full object-contain" />
    </div>
  );
}
