import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

// 第二道防线（ADR D7）：工具调用执行前检查工具名。
// 文件路径的白名单在 tools.ts 的文件操作里强制检查，这里只管哪些工具能被调用。

const SHELL_TOOLS = new Set(["bash", "powershell", "exec", "shell"]);

export function createGuardExtension(allowedTools: readonly string[], pluginTools: ReadonlySet<string> = new Set()): ExtensionFactory {
  const allowed = new Set(allowedTools);
  return (pi) => {
    pi.on("tool_call", async (event) => {
      if (SHELL_TOOLS.has(event.toolName) || (!allowed.has(event.toolName) && !pluginTools.has(event.toolName))) {
        return { block: true, reason: `工具 ${event.toolName} 不可用` };
      }
      return undefined;
    });
  };
}
