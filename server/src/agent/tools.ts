import fs from "node:fs";
import {
  createEditToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { PathGuard } from "./path-guard.ts";

// 主 Agent 的四个文件工具。Pi 把模型给的路径解析成绝对路径后才调用这里的操作，
// 每个操作都先过 PathGuard，所以即使扩展层的检查漏掉，也碰不到白名单外的文件。

export const FILE_TOOL_NAMES = ["read", "ls", "write", "edit"] as const;

export function createFileTools(cwd: string, guard: PathGuard): ToolDefinition[] {
  const read = createReadToolDefinition(cwd, {
    operations: {
      readFile: async (target) => fs.promises.readFile(await guard.checkRead(target)),
      access: async (target) => fs.promises.access(await guard.checkRead(target), fs.constants.R_OK),
    },
  });

  const ls = createLsToolDefinition(cwd, {
    operations: {
      exists: async (target) => {
        try {
          await fs.promises.access(await guard.checkRead(target));
          return true;
        } catch {
          return false;
        }
      },
      stat: async (target) => fs.promises.stat(await guard.checkRead(target)),
      readdir: async (target) => fs.promises.readdir(await guard.checkRead(target)),
    },
  });

  // write 只新建文件，不覆盖已有文件；改已有文件要用 edit。
  const write = createWriteToolDefinition(cwd, {
    operations: {
      mkdir: async (dir) => {
        await fs.promises.mkdir(await guard.checkWrite(dir), { recursive: true, mode: 0o700 });
      },
      writeFile: async (target, content) => {
        const real = await guard.checkWrite(target);
        try {
          await fs.promises.writeFile(real, content, { flag: "wx", mode: 0o600 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new Error("文件已存在。要修改请用 edit，或者换一个文件名。");
          }
          throw error;
        }
      },
    },
  });

  const edit = createEditToolDefinition(cwd, {
    operations: {
      access: async (target) => fs.promises.access(await guard.checkWrite(target), fs.constants.R_OK | fs.constants.W_OK),
      readFile: async (target) => fs.promises.readFile(await guard.checkWrite(target)),
      writeFile: async (target, content) => fs.promises.writeFile(await guard.checkWrite(target), content),
    },
  });

  return [read, ls, write, edit] as ToolDefinition[];
}
