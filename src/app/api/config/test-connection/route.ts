import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { detectCLIPlatform, detectCLIPlatforms } from '@/lib/cli-detect'
import { platformLabel } from '@/lib/adapter/transport'
import { testLLMConnection } from '@/lib/llm-connection'

type DraftBody = {
  apiKey?: unknown
  model?: unknown
  baseUrl?: unknown
  platform?: unknown
  useSaved?: unknown
}

function sanitizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/sk-[A-Za-z0-9_-]{6,}/gi, 'sk-***').slice(0, 300)
}

export async function POST(request: Request) {
  let raw: DraftBody | null = null
  try {
    raw = await request.json() as DraftBody
  } catch {
    // 无 JSON body：保持旧的 CLI 检测语义。
  }

  let apiKey = typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : ''
  let model = typeof raw?.model === 'string' ? raw.model.trim() : ''
  let baseUrl = typeof raw?.baseUrl === 'string' ? raw.baseUrl.trim() : ''
  const useSaved = raw?.useSaved === true

  if (useSaved && !apiKey) {
    const orch = await prisma.agent.findFirst({
      where: { isOrchestrator: true },
      select: { apiKey: true, model: true, baseUrl: true },
    })
    if (orch?.apiKey) {
      const savedBaseUrl = (orch.baseUrl || '').trim().replace(/\/+$/, '')
      const requestedBaseUrl = baseUrl.replace(/\/+$/, '')
      // Never send persisted secret API key to an unverified custom baseUrl.
      if (requestedBaseUrl && requestedBaseUrl !== savedBaseUrl) {
        return NextResponse.json(
          { success: false, error: '修改接口地址时请重新填写 API Key，不能将已保存密钥发往新地址' },
          { status: 400 },
        )
      }
      apiKey = orch.apiKey
      if (!model && orch.model) model = orch.model
      if (!baseUrl && orch.baseUrl) baseUrl = orch.baseUrl
    }
  }

  const hasDraft = Boolean(apiKey || model || baseUrl)

  if (hasDraft) {
    if (!apiKey) {
      return NextResponse.json(
        { success: false, error: '测试手动配置需要 API Key' },
        { status: 400 },
      )
    }
    try {
      const response = await testLLMConnection({ apiKey, model, baseUrl })
      return NextResponse.json({
        success: true,
        platform: 'api',
        response,
        message: '模型连接成功',
      })
    } catch (error) {
      return NextResponse.json({ success: false, error: sanitizeError(error) })
    }
  }

  try {
    const requested = typeof raw?.platform === 'string' ? raw.platform : ''
    const detectedList = detectCLIPlatforms()
    const cli = requested
      ? detectedList.find(p => p.platform === requested)
      : (() => {
          const acpFirst = detectedList.find(p => p.acpAvailable)
          if (acpFirst) return acpFirst
          const legacy = detectCLIPlatform()
          const detected = legacy ? detectedList.find(p => p.platform === legacy) : undefined
          return detected || (legacy ? { platform: legacy, version: '', acpAvailable: true } : undefined)
        })()
    if (cli) {
      if ('acpAvailable' in cli && cli.acpAvailable === false) {
        return NextResponse.json({
          success: false,
          platform: cli.platform,
          error: `已检测到 ${platformLabel(cli.platform)}，但缺少对应的 ACP 转接程序（请检查 AGENTHUB_ACP_HOME 配置）`,
        })
      }
      return NextResponse.json({
        success: true,
        platform: cli.platform,
        message: `检测到 ${platformLabel(cli.platform)}${cli.version ? `（${cli.version}）` : ''} · ACP 就绪`,
      })
    }

    return NextResponse.json({
      success: false,
      error: requested
        ? `未检测到 ${platformLabel(requested)}`
        : '未检测到 CLI，请安装 Claude CLI / OpenCode CLI / Codex CLI',
    })
  } catch (e) {
    return NextResponse.json({
      success: false,
      error: sanitizeError(e),
    })
  }
}
