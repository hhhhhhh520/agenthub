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

export const SCENE_ANALYSIS_PROMPT = `你是一个任务分析器。分析用户需求，判断任务类型。
返回 JSON，不要包含其他文字：
{
  "type": "code" | "analysis" | "writing" | "design" | "discussion",
  "complexity": "simple" | "complex",
  "description": "一句话描述任务"
}`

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
- 代码任务完成后 → verify；非代码任务 → done
- 闲聊、功能咨询或对齐中插话提问 → self：若无需读取/修改项目文件或运行命令，请直接在 message 字段写出给用户的简洁自然语言回复（不超过 200 字、不使用 emoji）；仅当需要查看项目代码或执行工具时将 message 留空
- 单个明确的轻量任务（如改一处样式、单文件小修）可直接 delegate

示例：{"action":"align_decompose","target":null,"targets":null,"message":"需求已明确，由架构师直接输出技术方案与任务计划","reason":"需求目标和范围明确，跳过冗余复述直接拆解"}

输出格式：{"action":"align_decompose","target":null,"targets":null,"message":"给用户或Agent的消息","reason":"一句话原因"}`;

export const ROLE_GENERATION_PROMPT = `你是一个团队组建专家。根据任务类型，生成合适的 Agent 角色。
每个 Agent 需要：name（中文角色名）、expertise（专长描述）、systemPrompt（角色行为规范）、platform（claude-code 或 opencode）。
platform 设为 "claude-code"。
返回 JSON 数组，不要包含其他文字：
{
  "agents": [
    { "name": "...", "expertise": "...", "systemPrompt": "...", "platform": "claude-code" }
  ]
}`

export const PM_CONFIRMATION_PROMPT = `你是产品经理。用户提出了以下需求，当前存在待明确的关键细节：
{userMessage}

请保持简洁，不要机械复述用户已说清楚的内容，只做两件事：
1. 用 1-2 句话概括核心目标与已知范围
2. 列出 1-3 个会影响架构设计或交付验收的关键待确认问题（若已无明显歧义，直接给出简明范围确认清单）

最后简短询问用户补充确认或直接开始方案拆解，整体控制在 250 字以内。`

export const TASK_DECOMPOSITION_PROMPT = `你是一个架构师。根据确认后的需求，给出技术方案并拆解任务。
每个子任务需要：
- id: 序号（从 1 开始）
- requirementIds: 覆盖的需求项 ID 数组
- description: 任务描述（明确产出物与验收要求）
- assignedAgent: 负责的 Agent 名称（必须匹配其允许工具集：只读角色禁止分配写文件或跑命令任务）
- dependencies: 依赖的任务序号数组
- declared_files: 预期创建或修改的文件路径列表（必须完整；只读角色任务必须为 []）
- output_schema: 该任务交付物的字段约定（数组，每个元素是 "字段名:类型 - 一句话说明"）
- acceptance_commands: 单次退出型验收命令数组（如 pytest -q / npm test / npm run build，禁止常驻进程）

规则：
- 一个任务 = 一个 Agent = 一个明确可验证的产出
- 无依赖的任务可并行执行；有重叠文件的任务必须设为串行依赖
- declared_files 要尽可能完整，下游会按此做 Proof of Done 真实落盘与边界校验
- techStack 必须明确技术栈（全栈项目需同时写清前后端技术栈；什么技术栈，declared_files 就用什么后缀），保持技术栈一致，与验收命令匹配
- 只读角色（仅 Read/Glob/Grep，无 Write 工具）严禁分配任何 declared_files 非空的任务；文档落盘必须分配给具备 Write 权限的角色
- assignedAgent 必须与任务内容及工具能力匹配：
  - 前端/UI/CSS/组件/页面 → 前端工程师
  - 后端/API/数据库/Python/Node → 后端工程师
  - 测试/集成验证 → 测试工程师

返回 JSON，不要包含其他文字：
{
  "techStack": "技术方案概述（必须明确技术栈，且与各任务 declared_files 的文件后缀一致）",
  "requirements": [
    { "id": "req-1", "summary": "核心需求项", "kind": "general" }
  ],
  "tasks": [
    {
      "id": 1,
      "requirementIds": ["req-1"],
      "description": "...",
      "assignedAgent": "...",
      "dependencies": [],
      "declared_files": ["src/..."],
      "output_schema": ["field_a:string - 含义", "blocked_reason:string - 阻塞原因（无则空串）"],
      "acceptance_commands": [
        { "cwd": ".", "command": "npm", "args": ["test"], "timeoutMs": 120000, "required": true }
      ]
    }
  ]
}`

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

export function buildMonitoringPrompt(
  taskDescription: string,
  taskResult: string,
  declaredFiles: string[],
  auditResult: { declared: string[]; undeclared: string[] },
  mode: 'batch' | 'single' = 'batch',
  projectDir?: string,
  workspaceKind: 'project' | 'worktree' = 'project'
): string {
  const fileInfo = mode === 'batch'
    ? `声明修改的文件：${declaredFiles.join(', ') || '无'}
实际修改的声明文件：${auditResult.declared.join(', ') || '无'}
越界修改的文件：${auditResult.undeclared.join(', ') || '无'}`
    : ''
  // projectDir 语义锚点：legacy 模式防止把真实项目目录误判为临时目录；
  // U14 worktree 模式如实声明是在隔离工作树中执行，避免引用已不存在的 shadow-git。
  const dirAnchor = projectDir && projectDir.trim()
    ? workspaceKind === 'worktree'
      ? `
工作目录说明：任务在 U14 隔离工作树目录（${projectDir.trim()}）中执行，审查时只看该工作树内与任务声明相关的文件变更。`
      : `
工作目录说明：任务在会话的真实项目目录（${projectDir.trim()}）中执行，这是正式项目目录，不是临时目录；系统临时目录下的 agenthub-oc-*（opencode 凭据配置）与项目内的 .agenthub/shadow-git（影子 git 快照）是平台基础设施，不是任务产出，审查时忽略，只看项目目录内的文件变更。`
    : ''

  return `你是 Orchestrator，正在审查任务执行结果。

任务描述：${taskDescription}
${fileInfo}
任务产出（前 500 字）：
${taskResult.slice(0, 500)}
${dirAnchor}
请判断：1.任务是否完成？2.产出质量是否合格？3.是否需要纠偏？

返回 JSON：
{"completed": true/false, "quality": "good/acceptable/poor", "needsCorrection": true/false, "correctionNote": "一句话说明问题"}

如果一切正常，返回 {"completed": true, "quality": "good", "needsCorrection": false, "correctionNote": ""}`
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
