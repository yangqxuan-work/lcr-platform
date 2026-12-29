import assert from "node:assert/strict";
import test from "node:test";
import { createGuardExtension } from "../src/agent/guard-extension.ts";

type Handler = (event: { toolName: string; input: Record<string, unknown> }) => Promise<{ block?: boolean } | undefined>;

function setup(allowed: string[], plugins: string[] = []) {
  let handler: Handler | undefined;
  createGuardExtension(allowed, new Set(plugins))({ on: (_name: string, fn: Handler) => { handler = fn; } } as never);
  return async (toolName: string) => (await handler!({ toolName, input: {} }))?.block === true;
}

test("只放行白名单里的工具，命令行类工具一律拦住", async () => {
  const blocked = setup(["read", "erf_search_cases"], ["plugin_tool"]);
  assert.equal(await blocked("read"), false);
  assert.equal(await blocked("erf_search_cases"), false);
  assert.equal(await blocked("plugin_tool"), false);
  for (const name of ["bash", "powershell", "exec", "shell", "web_search", "write"]) assert.equal(await blocked(name), true, name);
});

test("命令行类工具即使被列进白名单也不放行", async () => {
  const blocked = setup(["bash", "read"]);
  assert.equal(await blocked("bash"), true);
  assert.equal(await blocked("read"), false);
});
