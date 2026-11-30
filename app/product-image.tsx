"use client";

import { useState } from "react";
import Image from "next/image";

type ProductImageProps = {
  src?: string | null;
  alt: string;
  width: number;
  height: number;
  className: string;
};

export default function ProductImage({
  src,
  alt,
  width,
  height,
  className,
}: ProductImageProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (!src || failedSrc === src) {
    return (
      <span
        className={`${className} product-image-fallback`}
        role="img"
        aria-label={`${alt}: image unavailable`}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M5 5h14l3 5-10 10L2 10l3-5Z" />
          <path d="m2 10 10 0 10 0M9 5l3 5 3-5m-3 5v10" />
        </svg>
      </span>
    );
  }

  return (
    <Image
      className={className}
      src={src}
      alt={alt}
      width={width}
      height={height}
      unoptimized
      crossOrigin="anonymous"
      onError={() => setFailedSrc(src)}
    />
  );
}
