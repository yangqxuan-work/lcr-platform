import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Agent 文件工具的路径白名单（ADR D7）。所有路径先解析成真实路径（跟随符号链接），
// 再和允许的根目录比较；不在任何根目录下的一律拒绝。

export class PathDenied extends Error {
  constructor(message = "不允许访问这个路径") {
    super(message);
    this.name = "PathDenied";
  }
}

function isInside(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

/** 解析真实路径；文件还不存在时，解析最近一个存在的上级目录，再拼上剩下的部分。 */
export async function realpathLoose(target: string): Promise<string> {
  const absolute = path.resolve(target);
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = await fs.promises.realpath(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new PathDenied();
      // 指向不存在目标的符号链接也会报 ENOENT，不能当成"还不存在"放过。
      if (await fs.promises.lstat(current).then(() => true, () => false)) throw new PathDenied();
      const parent = path.dirname(current);
      if (parent === current) throw new PathDenied();
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/** 和 Pi 文件工具一样把模型给的路径变成绝对路径：去掉开头的 @、展开 ~、相对 cwd 解析。 */
export function resolveToolPath(input: string, cwd: string): string {
  let value = input.trim();
  if (value.startsWith("@")) value = value.slice(1);
  if (value === "~" || value.startsWith("~/")) value = path.join(os.homedir(), value.slice(1));
  return path.resolve(cwd, value);
}

export class PathGuard {
  readonly readRoots: string[];
  readonly writeRoots: string[];

  /** 根目录必须已经存在；构造时就解析成真实路径。 */
  constructor(roots: { read: string[]; write: string[] }) {
    this.writeRoots = roots.write.map((root) => fs.realpathSync(root));
    this.readRoots = [...roots.read.map((root) => fs.realpathSync(root)), ...this.writeRoots];
  }

  async checkRead(target: string): Promise<string> {
    if (!path.isAbsolute(target)) throw new PathDenied();
    const real = await realpathLoose(target);
    if (!this.readRoots.some((root) => isInside(real, root))) throw new PathDenied();
    return real;
  }

  async checkWrite(target: string): Promise<string> {
    if (!path.isAbsolute(target)) throw new PathDenied();
    const real = await realpathLoose(target);
    if (!this.writeRoots.some((root) => isInside(real, root))) {
      throw new PathDenied("只能在 reports/ 目录里写文件");
    }
    return real;
  }
}
