// 提示模板展开（ADR D6）。Pi 自带的展开会顺带执行扩展命令和 /skill: 命令，
// 所以对话里一律关掉 Pi 的展开，只在这里展开 agent/prompts 下的模板。

export interface PromptTemplateLike {
  name: string;
  content: string;
}

/** 按空白切参数，支持单引号和双引号。 */
export function splitArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: string | null = null;
  for (const char of input) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

/** 支持 $@、$ARGUMENTS 和 $1 到 $9。$@ 用原样的参数文本，保留换行。 */
export function substituteArgs(content: string, rawArgs: string): string {
  const args = splitArgs(rawArgs);
  return content.replace(/\$(ARGUMENTS|@|[1-9])/g, (_match, name: string) => {
    if (name === "@" || name === "ARGUMENTS") return rawArgs;
    return args[Number(name) - 1] ?? "";
  });
}

/** "/名字 参数" 且名字是已知模板时展开，否则原样返回。 */
export function expandTemplate(text: string, templates: readonly PromptTemplateLike[]): string {
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return text;
  const template = templates.find((item) => item.name === match[1]);
  return template ? substituteArgs(template.content, (match[2] ?? "").trim()) : text;
}
