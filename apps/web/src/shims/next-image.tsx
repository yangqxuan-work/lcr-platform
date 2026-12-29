import type { ImgHTMLAttributes } from "react";

// 代替 next/image：本应用的图片都是 public/ 下的小图标，直接用 <img>。

type ImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "alt"> & {
  src: string;
  alt: string;
  priority?: boolean;
};

export default function Image({ priority, loading, decoding, ...props }: ImageProps) {
  return <img {...props} loading={loading ?? (priority ? "eager" : "lazy")} decoding={decoding ?? "async"} />;
}
