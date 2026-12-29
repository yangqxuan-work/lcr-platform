// 前端看到的都是虚拟路径，服务器把它们映射到当前用户自己的目录（见 server/src/agent/files.ts）。
//   /workspace          这个用户的工作目录，也是对话的 cwd
//   /workspace/reports  助手写的检索报告
// 页面里不出现服务器上的真实路径；只有一个工作目录，不需要选目录。
import { ATTACHMENT_EXTENSIONS } from "@lcr/shared";

export {
  ATTACHMENT_EXTENSIONS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  type UploadedFile,
  type UploadResponse,
} from "@lcr/shared";

export const WORKSPACE_CWD = "/workspace";

export const ATTACHMENT_ACCEPT = ATTACHMENT_EXTENSIONS.join(",");
