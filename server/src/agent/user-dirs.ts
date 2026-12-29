import fs from "node:fs";
import path from "node:path";

// 每个用户一套目录（ADR D5）：
//   data/users/<userId>/agent      Key 等私有配置，0700，文件 0600
//   data/users/<userId>/sessions   对话记录
//   data/users/<userId>/workspace  Agent 的工作目录；报告写在 workspace/reports，上传的附件放在 workspace/intake

export interface UserDirs {
  root: string;
  agentDir: string;
  sessionsDir: string;
  workspaceDir: string;
  reportsDir: string;
  intakeDir: string;
  authFile: string;
  /** 用户自定义技能。单独放在用户目录下（不在 agent/ 里，里面是 auth.json 等密钥），
   *  也不在模型的文件工具可读范围（见 skills-store.ts，技能走提示词注入）。 */
  skillsDir: string;
  /** 百度账号授权（ugate token）。作为 ku 命令行的 HOME，单独放在用户目录下，模型的文件工具读不到。 */
  kuHomeDir: string;
}

const USER_ID_PATTERN = /^u_[A-Za-z0-9_-]{8,64}$/;

export function userDirsOf(usersDir: string, userId: string): UserDirs {
  // 用户 id 会拼进路径，格式不对直接拒绝，防止 ../ 之类的值。
  if (!USER_ID_PATTERN.test(userId)) throw new Error(`用户 id 格式不对：${userId}`);
  const root = path.join(usersDir, userId);
  const agentDir = path.join(root, "agent");
  const workspaceDir = path.join(root, "workspace");
  return {
    root,
    agentDir,
    sessionsDir: path.join(root, "sessions"),
    workspaceDir,
    reportsDir: path.join(workspaceDir, "reports"),
    intakeDir: path.join(workspaceDir, "intake"),
    authFile: path.join(agentDir, "auth.json"),
    skillsDir: path.join(root, "skills"),
    kuHomeDir: path.join(root, "ku-home"),
  };
}

export function ensureUserDirs(usersDir: string, userId: string): UserDirs {
  const dirs = userDirsOf(usersDir, userId);
  fs.mkdirSync(usersDir, { recursive: true, mode: 0o700 });
  for (const dir of [dirs.root, dirs.agentDir, dirs.sessionsDir, dirs.workspaceDir, dirs.reportsDir, dirs.intakeDir, dirs.skillsDir, dirs.kuHomeDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  return dirs;
}
