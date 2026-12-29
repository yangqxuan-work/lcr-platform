import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

// 登录用户的邮箱斜铺水印：盖在整个主界面上（含弹窗），点击穿透。
// 被删或被改样式时自动补回。浏览器里的覆盖层拦不住有心人，可靠的部分在服务端（对话审计、访问日志）。

const TILE_WIDTH = 420;
const TILE_HEIGHT = 280;

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function tileImage(email: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${TILE_WIDTH}" height="${TILE_HEIGHT}">` +
    `<text x="${TILE_WIDTH / 2}" y="${TILE_HEIGHT / 2}" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#808080" fill-opacity="0.16" transform="rotate(-24 ${TILE_WIDTH / 2} ${TILE_HEIGHT / 2})">${escapeXml(email)}</text>` +
    `</svg>`;
  return `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
}

function styleText(email: string): string {
  return (
    "position:fixed;top:0;left:0;right:0;bottom:0;z-index:2000;pointer-events:none;user-select:none;" +
    `opacity:1;display:block;visibility:visible;background-image:${tileImage(email)};background-repeat:repeat;`
  );
}

export function Watermark({ email }: { email: string }) {
  const [epoch, setEpoch] = useState(0);
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const css = styleText(email);
  const cssRef = useRef(css);
  cssRef.current = css;

  useEffect(() => {
    nodeRef.current?.setAttribute("style", css);
  }, [css, epoch]);

  useEffect(() => {
    const node = nodeRef.current;
    if (!node) return;
    const restoreStyle = () => {
      if (node.getAttribute("style") !== cssRef.current) node.setAttribute("style", cssRef.current);
      if (node.hasAttribute("hidden")) node.removeAttribute("hidden");
    };
    const attributes = new MutationObserver(restoreStyle);
    attributes.observe(node, { attributes: true });
    const presence = new MutationObserver(() => {
      if (!node.isConnected) setEpoch((value) => value + 1);
    });
    presence.observe(document.body, { childList: true });
    return () => {
      attributes.disconnect();
      presence.disconnect();
    };
  }, [epoch]);

  return createPortal(<div key={epoch} ref={nodeRef} aria-hidden="true" data-watermark="" />, document.body);
}
