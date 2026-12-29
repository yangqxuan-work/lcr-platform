# 上游来源

销售端界面沿用 agegr/pi-web，基准版本 0.12.2。不持续合并上游，需要的修复手动挑选，并在下表登记。决策见 `docs/ADR-0001-基础架构决策.md` 的 D4。

pi-web 是 MIT 协议，许可证原文见 [LICENSE.pi-web](LICENSE.pi-web)。从它拷贝或改写的文件，文件头注明来源。

| 本项目文件 | 来源 | 改动 |
|-|-|-|
| `src/styles/tokens.css` | `app/globals.css` 的颜色和字体变量 | 加了中文字体、`--danger`、`--success`、`--shadow-card` |
| `src/lib/login-destination.ts` 的 `safeLoginDestination` | `lib/login-destination.ts` | 排除 `/login`、`/register` |
| `src/styles/auth.css` | 登录页 `.web-login-*` 的版式 | 重写为登录/注册两个标签页 |
| `src/auth/AnswerPreview.tsx` 和 `auth.css` 里的 `.preview-*` | `components/MessageView` 的用户气泡、工具调用行 | 改成静态示例，内容是虚构客户 |
| `apps/admin` 的侧栏布局 | AppShell 侧栏的配色和选中样式 | 只取样式，代码重写 |
| `src/chat/types.ts` | `lib/types.ts` | 只留对话界面用到的消息形状 |
| `src/chat/markdown-blocks.ts` 及其测试 | `lib/markdown-blocks.ts` | 原样；测试去掉公式插件 |
| `src/chat/agent-event-connection.ts` 及其测试 | `lib/agent-event-connection.ts` | 不用参数属性，错误文案改中文 |
| `src/chat/streaming-message.ts` 及其测试 | `lib/streaming-message.ts`、`lib/normalize.ts` | 去掉 codemode 和嵌套工具调用 |
| `src/chat/useChatSession.ts` | `hooks/useAgentSession.ts` | 大幅简化：只在运行时连事件流，去掉分叉、子 Agent、上下文用量 |
| `src/chat/MarkdownBody.tsx` | `components/MarkdownBody.tsx`、`MermaidBlock.tsx` 的 CodeBlock | 去掉 mermaid、公式、语法高亮、原始 HTML |
| `src/chat/MessageView.tsx` | `components/MessageView.tsx` | 只留文本、思考、工具调用；工具名中文 |
| `src/chat/ChatInput.tsx` | `components/ChatInput.tsx`、`ModelSelector.tsx` | 只留文字输入、插话、模型和思考强度 |
| `src/chat/ChatWindow.tsx` | `components/ChatWindow.tsx` | 去掉搜索、分叉、上下文用量；加没填 Key 的引导 |
| `src/chat/SessionSidebar.tsx` | `components/SessionSidebar.tsx` | 不分项目目录；去掉搜索、批量选择 |
| `src/AppShell.tsx` | `components/AppShell.tsx` | 去掉文件浏览、终端、设置；加「我的报告」「我的 Key」 |
| `src/styles/chat.css` | `app/globals.css` 和各组件的内联样式 | 内联样式改成类名 |

`src/pages/KeysPage.tsx`、`src/pages/ReportsPage.tsx` 是本项目新写的，样式沿用上面的变量。
