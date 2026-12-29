import type { FastifyReply } from "fastify";

/** 全局安全头默认禁止被嵌入；pdf/docx 预览和案例演示稿要放进页面里的 iframe，这几类响应放开"只能被自己的页面嵌入"。 */
export function allowSameOriginFrame(reply: FastifyReply, csp: string) {
  reply.header("content-security-policy", csp);
  reply.header("x-frame-options", "SAMEORIGIN");
}
