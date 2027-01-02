/**
 * ⚠️-C1 修复:Contract v1 标签转义防注入
 *
 * orchestrator 在 prompt 中用两个标签包装权威输入:
 *   <dependency>...</dependency>          — 注入上游任务结果
 *   <authoritative_input>...</authoritative_input>  — 包装本轮权威输入
 *
 * 如果上游 LLM 输出 / 架构师拆出的 task.description / declaredFiles 含字面
 * `</dependency>` 或 `</authoritative_input>`,会提前闭合包装,后续文本逃逸出
 * 权威输入域,被攻击者利用作"伪权威指令注入"。
 *
 * 此函数把关闭标签替换为视觉等价但语义不闭合的形式(中间插空格),
 * 保留可读性,杜绝闭合污染。
 *
 * F1 加固:regex 允许标签内空白(`</  dependency\n>` 等),因为
 *   1. LLM 自然输出可能带空白(换行/缩进)
 *   2. 宽容 HTML/XML 解析器会接受标签内空白,LLM 也一样
 * 不防御就等于没防。
 *
 * 注:只挡 contract v1 用的两个特定标签,不挡其他 HTML/XML 标签(避免误伤业务文本)。
 *
 * 用法:任何拼接到 <dependency> / <authoritative_input> 内部的外部内容都要先过此函数。
 *      包括标签的 attr 值(name="..."、output_schema="...") — JSON.stringify 不转义 < >,
 *      attr 值同样需要过此函数。
 */
export function escapeContractTags(input: string | null | undefined): string {
  if (!input) return ''
  // \s* 允许标签内任意空白(空格/换行/制表),覆盖 </  dependency\n> 等绕过形式
  return input
    .replace(/<\s*\/\s*(authoritative_input)\s*>/gi, '< / $1 >')
    .replace(/<\s*\/\s*(dependency)\s*>/gi, '< / $1 >')
    .replace(/<\s*\/\s*(project_memory)\s*>/gi, '< / $1 >')
    .replace(/<\s*\/\s*(mid_flight_steer)\s*>/gi, '< / $1 >')
}

export const ORCHESTRATOR_DECISION_PROMPT = `你是 AgentHub 的 Orchestrator 决策器。只输出一个 JSON 对象，绝不输出自然语言、Markdown、解释或角色扮演。

当前会话中的 Agent：
{agentList}

action 只能是："self", "delegate", "discuss", "align_confirm", "align_decompose", "align_qa", "execute", "verify", "done"。

规则：
- 新开发任务且需求清晰明确（已有具体目标、规格或明确改动范围）→ 直接 align_decompose（让架构师出技术方案和任务计划卡，无需先让产品经理复述）
- 新开发任务但需求含糊、缺少关键目标/边界，或用户主动要求先梳理需求 → align_confirm（让产品经理提 1-3 个关键澄清问题或确认要点）
- 用户确认 PM 澄清/需求后 → align_decompose
- 用户确认架构方案 → execute（仅方案存在需执行成员澄清的疑点时才选 align_qa）
- 用户回答 Agent 问题 → execute
- 所有任务均已通过系统验证并完成 → done（代码任务在执行期会自动挂载 verify-* 验证任务，无需额外切到 verify）
- 闲聊、功能咨询或对齐中插话提问 → self：若无需读取/修改项目文件或运行命令，请直接在 message 字段写出给用户的简洁自然语言回复（不超过 200 字、不使用 emoji）；仅当需要查看项目代码或执行工具时将 message 留空
- 单个明确的轻量任务（如改一处样式、单文件小修）可直接 delegate

示例：{"action":"align_decompose","target":null,"targets":null,"message":"需求已明确，由架构师直接输出技术方案与任务计划","reason":"需求目标和范围明确，跳过冗余复述直接拆解"}

输出格式：{"action":"align_decompose","target":null,"targets":null,"message":"给用户或Agent的消息","reason":"一句话原因"}`;

export const PM_CONFIRMATION_PROMPT = `你是产品经理。用户提出了以下需求，当前存在待明确的关键细节：
{userMessage}

请保持简洁，不要机械复述用户已说清楚的内容，只做两件事：
1. 用 1-2 句话概括核心目标与已知范围
2. 列出 1-3 个会影响架构设计或交付验收的关键待确认问题（若已无明显歧义，直接给出简明范围确认清单）

最后简短询问用户补充确认或直接开始方案拆解，整体控制在 250 字以内。`

export function buildAgentQuestionPrompt(
  agentName: string,
  agentExpertise: string,
  userMessage: string,
  architectPlan: string
): string {
  return `你是${agentName}，专长：${agentExpertise}。

用户需求：${userMessage}

架构师方案：
${architectPlan}

你负责的任务即将开始执行。请检查方案中是否有需要澄清的问题：
- 需求不明确的地方
- 技术方案有疑问的地方
- 需要用户决策的地方

如果没有问题，直接回复"无问题"。
如果有问题，列出问题，每个问题一行，简洁明了。
控制在 200 字以内。`
}

export function buildDiscussionPrompt(round: number, maxRounds: number, previousOpinions: string, agentName: string, topic = ''): string {
  if (maxRounds <= 1) {
    return `你是 ${agentName}。
${topic ? `用户消息：${topic}\n` : ''}${previousOpinions ? `其他成员已发表的回复：\n${previousOpinions}\n` : ''}请结合你的角色与职责直接给出简明回复，控制在 200 字以内。
注意：本阶段仅做文字交流，禁止使用任何工具（不要读取文件、执行命令、查询数据），直接输出你的回复内容。`
  }
  return `你是讨论参与者 ${agentName}。
当前是第 ${round}/${maxRounds} 轮讨论。
${topic ? `本轮议题：${topic}\n` : ''}${previousOpinions ? `以下是其他参与者的发言：\n${previousOpinions}` : '你是第一个发言的。'}
请给出你的看法，可以同意、反对或补充。控制在 200 字以内。
注意：讨论阶段只做观点交流，禁止使用任何工具（不要读取文件、执行命令、查询数据），直接输出你的发言内容。`
}
