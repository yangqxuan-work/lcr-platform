import fs from "node:fs";
import path from "node:path";
import type { ReportContent, ReportKind, ReportSummary } from "@lcr/shared";
import { AuthFailure } from "../auth/routes.ts";

// 销售自己的报告（workspace/reports 下 Agent 写的文件）。只列和读，不经过 Agent。
// 符号链接一律跳过，路径必须落在这个用户自己的 reports 目录里。html 内容原样返回，不改写。

const REPORT_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".html", ".htm"]);
const MAX_DEPTH = 3;
const MAX_REPORTS = 500;
const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_PATH_LENGTH = 500;

function isInside(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function isReportName(name: string): boolean {
  return !name.startsWith(".") && REPORT_EXTENSIONS.has(path.extname(name).toLowerCase());
}

function kindOf(name: string): ReportKind {
  const ext = path.extname(name).toLowerCase();
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (ext === ".html" || ext === ".htm") return "html";
  return "text";
}

function summaryOf(relPath: string, stat: fs.Stats): ReportSummary {
  return { path: relPath, name: path.posix.basename(relPath), size: stat.size, modified: stat.mtime.toISOString(), kind: kindOf(relPath) };
}

export function listReports(reportsDir: string): ReportSummary[] {
  const reports: ReportSummary[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (reports.length >= MAX_REPORTS) return;
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < MAX_DEPTH && !entry.name.startsWith(".")) walk(full, relPath, depth + 1);
      else if (entry.isFile() && isReportName(entry.name)) reports.push(summaryOf(relPath, fs.statSync(full)));
    }
  };
  walk(reportsDir, "", 1);
  return reports.sort((a, b) => b.modified.localeCompare(a.modified));
}

export function readReport(reportsDir: string, relPath: string): ReportContent {
  const notFound = new AuthFailure(404, "report_not_found");
  const parts = relPath.split(/[\\/]/);
  if (!relPath || relPath.length > MAX_PATH_LENGTH || path.isAbsolute(relPath) || parts.some((part) => part === ".." || part === "")) {
    throw notFound;
  }
  if (!isReportName(parts.at(-1)!)) throw notFound;
  const root = fs.realpathSync(reportsDir);
  const target = path.join(root, ...parts);
  // 路径上任何一段是符号链接都不读。
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) throw notFound;
  }
  const stat = fs.statSync(target);
  if (!stat.isFile() || !isInside(fs.realpathSync(target), root)) throw notFound;
  if (stat.size > MAX_REPORT_BYTES) throw new AuthFailure(400, "report_too_large");
  return { ...summaryOf(parts.join("/"), stat), content: fs.readFileSync(target, "utf8") };
}
