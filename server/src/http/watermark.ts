// 案例水印：可见的斜纹邮箱 + 看不见的指纹（零宽字符）。指纹只用来事后追溯，拦不住转发或拍屏。

const ZERO = "​";
const ONE = "‌";
const FRAME = "⁠";

/** 把「邮箱 + 时间」编成一串零宽字符，首尾各一个 U+2060 做边界，便于从大段文字里找回。 */
export function encodeFingerprint(email: string, at: Date): string {
  const payload = Buffer.from(`${email}|${at.toISOString()}`, "utf8");
  let bits = "";
  for (const byte of payload) bits += byte.toString(2).padStart(8, "0");
  return FRAME + bits.replaceAll("0", ZERO).replaceAll("1", ONE) + FRAME;
}

/** 从任意文本里找出指纹并还原成「邮箱|时间」；没有指纹返回 null。 */
export function decodeFingerprint(text: string): string | null {
  const match = new RegExp(`${FRAME}([${ZERO}${ONE}]+)${FRAME}`).exec(text);
  if (!match) return null;
  const bits = match[1]!.replaceAll(ZERO, "0").replaceAll(ONE, "1");
  if (bits.length % 8 !== 0) return null;
  const bytes = Buffer.alloc(bits.length / 8);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  return bytes.toString("utf8");
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** 斜铺邮箱的 SVG 图块，灰色半透明，深浅底色上都看得清又不抢内容。 */
export function watermarkTile(email: string): string {
  const text = escapeXml(email);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="280">` +
    `<text x="210" y="140" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#808080" fill-opacity="0.16" transform="rotate(-24 210 140)">${text}</text>` +
    `</svg>`
  );
}

function escapeHtmlAttr(value: string): string {
  return escapeXml(value);
}

/** 插进演示稿 HTML 的水印片段：可见层 + 被移除时自动补回的脚本 + 隐藏的邮箱和指纹。 */
export function deckWatermarkSnippet(email: string, at: Date): string {
  const fingerprint = encodeFingerprint(email, at);
  const image = `url("data:image/svg+xml;utf8,${encodeURIComponent(watermarkTile(email))}")`;
  const css =
    `position:fixed;inset:0;z-index:2147483647;pointer-events:none;user-select:none;opacity:1;display:block;visibility:visible;` +
    `background-image:${image};background-repeat:repeat;`;
  const safeCss = escapeHtmlAttr(css);
  const script =
    `(function(){var id="dm-wm",css=${JSON.stringify(css)},fp=${JSON.stringify(fingerprint)};` +
    `function make(){var d=document.createElement("div");d.id=id;d.setAttribute("aria-hidden","true");d.setAttribute("style",css);d.setAttribute("data-wm",fp);return d}` +
    `function ensure(){var n=document.getElementById(id);if(!n){(document.body||document.documentElement).appendChild(make());return}` +
    `if(n.getAttribute("style")!==css)n.setAttribute("style",css)}` +
    `new MutationObserver(ensure).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["style","hidden","class"]});` +
    `window.addEventListener("beforeprint",ensure);ensure()})();`;
  return (
    `<!-- ${fingerprint} -->` +
    `<div id="dm-wm" aria-hidden="true" style="${safeCss}" data-wm="${fingerprint}"></div>` +
    `<span aria-hidden="true" style="position:absolute;width:0;height:0;overflow:hidden;font-size:0">${fingerprint}</span>` +
    `<script>${script.replaceAll("</", "<\\/")}</script>`
  );
}

/** 把水印片段插到最后一个 </body> 前；没有 </body> 就接在末尾。 */
export function injectDeckWatermark(html: string, email: string, at: Date): string {
  const snippet = deckWatermarkSnippet(email, at);
  const close = html.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
  return close < 0 ? html + snippet : html.slice(0, close) + snippet + html.slice(close);
}
