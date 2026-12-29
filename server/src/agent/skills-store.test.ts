import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MAX_SKILL_BODY_BYTES, MAX_SKILL_PROMPT_BYTES, MAX_USER_SKILLS } from "@lcr/shared";
import { buildSkillFile, createSkillsStore, readSkillFile, SkillsError } from "./skills-store.ts";

function makeStore(): { dir: string; store: ReturnType<typeof createSkillsStore> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-skills-"));
  return { dir, store: createSkillsStore(dir) };
}

function baseInput(overrides: Partial<{ name: string; description: string; content: string; enabled: boolean }> = {}) {
  return { name: "daily-report", description: "写周报前用我的模板", content: "先读 workspace 里的周报模板，再按 9 节结构生成。", ...overrides };
}

test("create 写入 SKILL.md（frontmatter + 正文）并生成 0600 文件", () => {
  const { dir, store } = makeStore();
  const detail = store.create(baseInput());
  assert.equal(detail.name, "daily-report");
  assert.equal(detail.enabled, true);
  const file = path.join(dir, "daily-report", "SKILL.md");
  assert.ok(fs.existsSync(file));
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(raw.startsWith("---\nname: \"daily-report\"\ndescription: \"写周报前用我的模板\"\n---\n\n"));
  assert.equal((fs.statSync(file).mode & 0o777), 0o600);
  assert.equal((fs.statSync(path.join(dir, "daily-report")).mode & 0o777), 0o700);
  assert.equal(store.get("daily-report")?.content, baseInput().content);
});

test("技能名非法时拒绝，且不写任何路径", () => {
  const { store } = makeStore();
  for (const name of ["", "Uppercase", "has_underscore", "-lead", "a".repeat(65), "../etc", "a/b"]) {
    assert.throws(
      () => store.create({ ...baseInput(), name }),
      (error: unknown) => error instanceof SkillsError && error.code === "skill_invalid_name",
      `应该拒绝: ${name}`,
    );
  }
  assert.equal(store.count(), 0);
});

test("说明和内容校验", () => {
  const { store } = makeStore();
  assert.throws(
    () => store.create({ ...baseInput(), description: "" }),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_invalid_description",
  );
  assert.throws(
    () => store.create({ ...baseInput(), description: "字".repeat(401) }),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_invalid_description",
  );
  assert.throws(
    () => store.create({ ...baseInput(), description: "两行\n说明" }),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_invalid_description",
  );
  assert.throws(
    () => store.create({ ...baseInput(), content: "" }),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_invalid_content",
  );
  assert.throws(
    () => store.create({ ...baseInput(), content: "坏\u0000字符" }),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_invalid_content",
  );
  assert.throws(
    () => store.create({ ...baseInput(), content: "x".repeat(MAX_SKILL_BODY_BYTES + 1) }),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_too_large",
  );
});

test("换行规整：\\r\\n 存成 \\n", () => {
  const { store } = makeStore();
  store.create(baseInput({ content: "第一行\r\n第二行" }));
  assert.equal(store.get("daily-report")?.content, "第一行\n第二行");
});

test("同名技能和数量上限", () => {
  const { store } = makeStore();
  store.create(baseInput());
  assert.throws(
    () => store.create(baseInput()),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_exists",
  );
  for (let i = 1; i < MAX_USER_SKILLS; i++) store.create({ ...baseInput(), name: `skill-${i}` });
  assert.throws(
    () => store.create({ ...baseInput(), name: "over-limit" }),
    (error: unknown) => error instanceof SkillsError && error.code === "too_many_skills",
  );
});

test("开关：.disabled 标记文件生效", () => {
  const { dir, store } = makeStore();
  store.create(baseInput());
  const detail = store.setEnabled("daily-report", false);
  assert.equal(detail.enabled, false);
  assert.ok(fs.existsSync(path.join(dir, "daily-report", ".disabled")));
  assert.equal(store.get("daily-report")?.enabled, false);
  assert.equal(store.setEnabled("daily-report", true).enabled, true);
  assert.ok(!fs.existsSync(path.join(dir, "daily-report", ".disabled")));
  assert.throws(
    () => store.setEnabled("no-such", true),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_not_found",
  );
});

test("update 改内容但保留开关状态", () => {
  const { store } = makeStore();
  store.create(baseInput());
  store.setEnabled("daily-report", false);
  const updated = store.update("daily-report", { description: "新说明", content: "新内容" });
  assert.equal(updated.enabled, false);
  assert.equal(updated.content, "新内容");
  assert.throws(
    () => store.update("no-such", { description: "d", content: "c" }),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_not_found",
  );
});

test("delete 整个技能目录", () => {
  const { dir, store } = makeStore();
  store.create(baseInput());
  store.remove("daily-report");
  assert.ok(!fs.existsSync(path.join(dir, "daily-report")));
  assert.deepEqual(store.list(), []);
  assert.throws(
    () => store.remove("daily-report"),
    (error: unknown) => error instanceof SkillsError && error.code === "skill_not_found",
  );
});

test("buildPrompt：只包含开启的技能，带起止标记", () => {
  const { store } = makeStore();
  store.create(baseInput());
  const { text, skipped } = store.buildPrompt();
  assert.equal(skipped.length, 0);
  assert.ok(text.startsWith("## 用户自定义技能\n\n以下是用户自己添加的技能，需要时按说明使用。\n\n"));
  assert.ok(text.includes("### daily-report\n\n写周报前用我的模板\n\n先读 workspace 里的周报模板，再按 9 节结构生成。"));
  const { text: disabledText } = (() => {
    store.setEnabled("daily-report", false);
    return store.buildPrompt();
  })();
  assert.equal(disabledText, "");
});

test("buildPrompt：超预算时跳过后面的技能并在 list 里标 truncated", () => {
  const { store } = makeStore();
  // 第一个技能几乎占满预算（加上自己的小节头刚好放得下），后面小的也放不下。
  const big = "字".repeat(Math.floor((MAX_SKILL_PROMPT_BYTES - 160) / 3));
  store.create(baseInput({ name: "big-skill", content: big }));
  store.create(baseInput({ name: "small-skill", content: "一点内容" }));
  const { text, skipped } = store.buildPrompt();
  assert.deepEqual(skipped, ["small-skill"]);
  assert.ok(text.includes("big-skill"));
  assert.ok(!text.includes("small-skill"));
  const listed = store.list();
  assert.equal(listed.find((skill) => skill.name === "small-skill")?.truncated, true);
  assert.equal(listed.find((skill) => skill.name === "big-skill")?.truncated, undefined);
});

test("readSkillFile 能读回自己生成的格式；非法文件返回 undefined", () => {
  const { dir } = makeStore();
  const file = path.join(dir, "x", "SKILL.md");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, buildSkillFile("a-b", "说明", "正文\n第二行"));
  const parsed = readSkillFile(file);
  assert.deepEqual({ name: parsed?.name, description: parsed?.description, content: parsed?.content }, { name: "a-b", description: "说明", content: "正文\n第二行" });
  const missing = readSkillFile(path.join(dir, "none", "SKILL.md"));
  assert.equal(missing, undefined);
});

test("目录里出现不合规的名字（如隐藏文件）会被忽略", () => {
  const { dir, store } = makeStore();
  fs.mkdirSync(path.join(dir, ".hidden"));
  store.create(baseInput());
  assert.deepEqual(store.list().map((skill) => skill.name), ["daily-report"]);
});