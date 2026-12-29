// 类案检索里的纯函数：案情长度上限和对话里的预填问题。不依赖浏览器和 React，node 下可直接测试。
// 题面保持简洁，具体案情和案例原文由服务端按检索记录回读；工具过程在对话中可见。

/** 案情文本上限，与服务端 text 的 maxLength 一致；超过时在提交前提示，绝不悄悄截断。 */
export const QUERY_TEXT_MAX = 6000;
/** 案情文本下限。 */
export const QUERY_TEXT_MIN = 2;

/** 从一段空白案情开始检索。 */
export const PROMPT_SEARCH = "查找与这段案情相近的案例。";
/** 只对比选中的一个案例。 */
export const PROMPT_COMPARE_ONE = "这个案例和我的案情有哪些关键异同？哪些地方可以参考？";
/** 对比整个结果集的前 3 个案例。 */
export const PROMPT_COMPARE_TOP = "对比前 3 个案例，说明它们各自在哪些事实条件下可供参考。";
/** 生成当前检索的报告。 */
export const PROMPT_REPORT = "生成本次类案检索报告。";

export interface QuickQuestion {
  label: string;
  question: string;
}

/** 对话上下文卡片里的快捷问题：整次检索的两个，选中案例时再多一个单案对比。 */
export function quickQuestions(hasFocus: boolean): QuickQuestion[] {
  return [
    ...(hasFocus ? [{ label: "这个案例的关键异同", question: PROMPT_COMPARE_ONE }] : []),
    { label: "对比前 3 个案例", question: PROMPT_COMPARE_TOP },
    { label: "生成检索报告", question: PROMPT_REPORT },
  ];
}

/** 从检索结果点「追问智能体」时输入框里的预填内容：有选中案例就是单案对比，否则是整个结果集的对比。 */
export function prefillFor(hasFocus: boolean): string {
  return hasFocus ? PROMPT_COMPARE_ONE : PROMPT_COMPARE_TOP;
}
