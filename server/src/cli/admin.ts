import fs from "node:fs";
import { parseArgs } from "node:util";
import {
  effectiveEmailDomains,
  validateDisplayName,
  validateEmail,
  validatePassword,
  type RegistrationMode,
  type UserStatus,
} from "@lcr/shared";
import { hashPassword } from "../auth/crypto.ts";
import {
  audit,
  createInvite,
  findUserByEmail,
  getRegistrationSettings,
  insertUser,
  listUsers,
  saveRegistrationSettings,
  setUserPassword,
  setUserRole,
  setUserStatus,
} from "../auth/store.ts";
import { loadConfig } from "../config.ts";
import { openDatabase, type Database } from "../db.ts";
import { decodeFingerprint } from "../http/watermark.ts";

// 账号管理命令行。后台管理平台做好之前，靠它建管理员、发邀请码、审核注册。
// 用法：npm run admin -- <命令> [参数]

const USAGE = `用法：npm run admin -- <命令> [参数]

  create-admin --email <邮箱> --name <名字>   新建管理员（或把已有账号设为管理员）
  reset-password <邮箱>                       重设密码，并让该账号所有会话失效
  create-invite [--uses 1] [--days 7] [--note 说明]
                                              生成邀请码，只显示这一次
  registration [--mode open|invite|closed] [--domains a.com,b.com] [--approval on|off]
                                              查看或修改注册规则；--domains "" 恢复为不限制域名
  users                                       列出全部账号
  approve <邮箱>                              审核通过
  disable <邮箱>                              停用，并让该账号所有会话失效
  enable <邮箱>                               重新启用
  trace <文件>                                从泄露的案例页或文字里找出隐藏水印，显示是谁在什么时候取的

密码在终端里隐藏输入；非终端环境从标准输入读第一行。`;

class CliError extends Error {}

const ERROR_TEXT: Record<string, string> = {
  invalid_email: "邮箱格式不对",
  invalid_display_name: "名字不能为空，最多 40 个字，不能有控制字符",
  weak_password: "密码太弱：至少 8 位，不能全是同一个字符、不能和邮箱前缀相同，也不能是常见的弱密码",
};

function check(code: string | null): void {
  if (code) throw new CliError(ERROR_TEXT[code] ?? code);
}

function requireUser(db: Database, email: string | undefined) {
  if (!email) throw new CliError("缺少邮箱参数");
  const user = findUserByEmail(db, email);
  if (!user) throw new CliError(`没有这个账号：${email}`);
  return user;
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new CliError(`${name} 必须是正整数`);
  return parsed;
}

/** 终端里逐字读取且不回显；管道输入时读第一行。 */
async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let input = "";
    for await (const chunk of stdin) input += chunk;
    return input.split(/\r?\n/)[0] ?? "";
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return finish();
        if (char === "\u0003") return finish(new CliError("已取消"));
        if (char === "\u007f" || char === "\b") value = Array.from(value).slice(0, -1).join("");
        else if (char >= " ") value += char;
      }
    };
    stdin.on("data", onData);
  });
}

async function readNewPassword(email: string): Promise<string> {
  const password = await readSecret("新密码：");
  check(validatePassword(password, email));
  if (process.stdin.isTTY && (await readSecret("再输一次：")) !== password) throw new CliError("两次输入不一致");
  return password;
}

function formatTime(ms: number | null): string {
  return ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "-";
}

const STATUS_TEXT: Record<UserStatus, string> = { active: "正常", pending: "待审核", disabled: "已停用" };
const MODE_TEXT: Record<RegistrationMode, string> = { open: "开放注册", invite: "仅限邀请码", closed: "关闭注册" };

async function run(db: Database, command: string | undefined, args: string[]): Promise<void> {
  switch (command) {
    case "create-admin": {
      const { values } = parseArgs({ args, options: { email: { type: "string" }, name: { type: "string" } } });
      if (!values.email) throw new CliError("缺少 --email");
      const existing = findUserByEmail(db, values.email);
      if (existing) {
        setUserRole(db, existing.id, "admin");
        setUserStatus(db, existing.id, "active");
        audit(db, { type: "cli.make_admin", userId: existing.id });
        console.log(`已把 ${existing.email} 设为管理员。密码未改，需要的话用 reset-password。`);
        return;
      }
      const email = values.email.trim().toLowerCase();
      const name = (values.name ?? "").trim();
      check(validateEmail(email));
      check(validateDisplayName(name));
      const password = await readNewPassword(email);
      const user = insertUser(db, { email, displayName: name, passwordHash: await hashPassword(password), role: "admin", status: "active" });
      audit(db, { type: "cli.create_admin", userId: user.id });
      console.log(`管理员已创建：${user.email}`);
      return;
    }
    case "reset-password": {
      const user = requireUser(db, args[0]);
      const password = await readNewPassword(user.email);
      setUserPassword(db, user.id, await hashPassword(password));
      audit(db, { type: "cli.reset_password", userId: user.id });
      console.log(`已重设 ${user.email} 的密码，原有登录全部失效。`);
      return;
    }
    case "create-invite": {
      const { values } = parseArgs({
        args,
        options: { uses: { type: "string" }, days: { type: "string" }, note: { type: "string" } },
      });
      const maxUses = positiveInt(values.uses, 1, "--uses");
      const days = positiveInt(values.days, 7, "--days");
      const invite = createInvite(db, { maxUses, expiresInMs: days * 24 * 60 * 60_000, note: values.note });
      audit(db, { type: "cli.create_invite", detail: { inviteId: invite.id, maxUses, days } });
      console.log(`邀请码：${invite.code}`);
      console.log(`可用 ${maxUses} 次，${days} 天内有效。只显示这一次，请直接发给对方。`);
      return;
    }
    case "registration": {
      const { values } = parseArgs({
        args,
        options: { mode: { type: "string" }, domains: { type: "string" }, approval: { type: "string" } },
      });
      const settings = getRegistrationSettings(db);
      if (values.mode !== undefined) {
        if (!["open", "invite", "closed"].includes(values.mode)) throw new CliError("--mode 只能是 open、invite、closed");
        settings.registrationMode = values.mode as RegistrationMode;
      }
      if (values.domains !== undefined) {
        settings.allowedEmailDomains = values.domains.split(",").map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
      }
      if (values.approval !== undefined) {
        if (values.approval !== "on" && values.approval !== "off") throw new CliError("--approval 只能是 on 或 off");
        settings.requireApproval = values.approval === "on";
      }
      if (values.mode !== undefined || values.domains !== undefined || values.approval !== undefined) {
        saveRegistrationSettings(db, settings);
        audit(db, { type: "cli.registration_settings", detail: { ...settings } });
      }
      console.log(`注册方式：${MODE_TEXT[settings.registrationMode]}`);
      console.log(`邮箱域名：${effectiveEmailDomains(settings.allowedEmailDomains).join(", ")}`);
      console.log(`自助注册需审核：${settings.requireApproval ? "是" : "否"}（用邀请码注册的不需要审核）`);
      return;
    }
    case "users": {
      const users = listUsers(db);
      if (users.length === 0) {
        console.log("还没有账号。");
        return;
      }
      console.table(users.map((user) => ({
        邮箱: user.email,
        名字: user.display_name,
        角色: user.role === "admin" ? "管理员" : "销售",
        状态: STATUS_TEXT[user.status],
        注册时间: formatTime(user.created_at),
        最近登录: formatTime(user.last_login_at),
      })));
      return;
    }
    case "trace": {
      if (!args[0]) throw new CliError("缺少文件路径");
      const found = decodeFingerprint(fs.readFileSync(args[0], "utf8"));
      if (!found) throw new CliError("没有找到隐藏水印");
      const [email, time] = found.split("|");
      console.log(`账号：${email}`);
      console.log(`取走时间：${time ? formatTime(Date.parse(time)) : "-"}`);
      return;
    }
    case "approve":
    case "enable":
    case "disable": {
      const user = requireUser(db, args[0]);
      const status: UserStatus = command === "disable" ? "disabled" : "active";
      setUserStatus(db, user.id, status);
      audit(db, { type: `cli.${command}`, userId: user.id });
      console.log(`${user.email}：${STATUS_TEXT[user.status]} → ${STATUS_TEXT[status]}`);
      return;
    }
    default:
      console.log(USAGE);
      if (command && command !== "help") process.exitCode = 1;
  }
}

const [command, ...rest] = process.argv.slice(2);
const db = openDatabase(loadConfig().databaseFile);
try {
  await run(db, command, rest);
} catch (error) {
  if (!(error instanceof CliError) && !(error instanceof TypeError && "code" in error)) throw error;
  console.error(`错误：${error.message}`);
  process.exitCode = 1;
} finally {
  db.close();
}
