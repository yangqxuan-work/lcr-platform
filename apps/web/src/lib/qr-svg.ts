import qrcode from "qrcode-generator";

// 把要编码的文本变成二维码的 SVG 路径：在浏览器里本地生成，二维码内容不发给任何第三方。

export interface QrSvg {
  /** 模块数（每边），viewBox 就是 0 0 size size。 */
  size: number;
  /** 所有深色模块的路径，坐标已含静区。 */
  path: string;
}

const QUIET_ZONE = 4;

export function qrSvg(text: string): QrSvg {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  let path = "";
  for (let row = 0; row < count; row += 1) {
    let col = 0;
    while (col < count) {
      if (!qr.isDark(row, col)) {
        col += 1;
        continue;
      }
      const start = col;
      while (col < count && qr.isDark(row, col)) col += 1;
      path += `M${start + QUIET_ZONE} ${row + QUIET_ZONE}h${col - start}v1h-${col - start}z`;
    }
  }
  return { size: count + QUIET_ZONE * 2, path };
}
