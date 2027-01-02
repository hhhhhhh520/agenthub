import { prisma } from '@/lib/db'
import { NextResponse } from 'next/server'
import { sessionEventBus, type SessionBusEvent } from '@/lib/services/session-event-bus'
import { isSessionRunning } from '@/lib/services/session-runner'

const DEFAULT_POLL_INTERVAL_MS = 3000

/**
 * roadmap §3.1 + 2C SSE 重放与实时订阅端点：GET /api/sessions/[id]/events
 *
 * 游标语义：EventSource 断线重连自动携带 Last-Event-ID 头；首次连接可用
 * ?after= 显式指定。两者都在时 Last-Event-ID 优先（断线重连语义）。
 *
 * 结构：
 * 1. 先补发 DB 存量（seq > after 按序，带 replay: true）；
 * 2. 订阅进程内 SessionEventBus 实现零延迟推送（带 seq 推进游标；当 ?live=1 时
 *    同步转发后台 SessionRunner 的非持久化实时帧如 text/status/phase_transition/done）；
 * 3. 保留 DB 定时轮询作为跨实例/多进程兜底（只查 seq > cursor，已由总线推过的不会重复）。
 *
 * ?pollMs= 仅测试注入用（默认 500ms）。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: sessionId } = await params
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { id: true } })
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 })
  }

  const url = new URL(request.url)
  const lastEventId = request.headers.get('last-event-id')
  const cursorFromHeader = lastEventId !== null ? Number.parseInt(lastEventId, 10) : NaN
  const cursorFromQuery = Number.parseInt(url.searchParams.get('after') ?? '', 10)
  const liveEnabled = url.searchParams.get('live') === '1'
  // 下界钳制防热轮询（无鉴权端点 + 本机任意进程可达，审查发现）
  const pollMs = Math.max(
    Number.parseInt(url.searchParams.get('pollMs') ?? '', 10) || DEFAULT_POLL_INTERVAL_MS,
    50,
  )

  let cursor = Number.isFinite(cursorFromHeader) && cursorFromHeader >= 0
    ? cursorFromHeader
    : (Number.isFinite(cursorFromQuery) && cursorFromQuery >= 0 ? cursorFromQuery : 0)

  const encoder = new TextEncoder()
  let closed = false
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const poll: { timer?: ReturnType<typeof setInterval>; unsubscribe?: () => void } = {}
  const cleanup = () => {
    if (closed) return
    closed = true
    request.signal.removeEventListener('abort', cleanup)
    if (poll.timer !== undefined) {
      clearInterval(poll.timer)
      poll.timer = undefined
    }
    poll.unsubscribe?.()
    poll.unsubscribe = undefined
    try { streamController?.close() } catch { /* 已关闭 */ }
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      streamController = controller
      // 清理监听必须在任何 await 之前注册（审查发现：backlog 期间客户端断开时
      // abort 已派发，后补监听器收不到 → setInterval 泄漏）；abort 先于注册
      // 触发的窗口由下方 signal.aborted 主动检查兜底。
      request.signal.addEventListener('abort', cleanup)

      let emittedAnyFrame = false
      const enqueueSafe = (frame: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(frame))
          emittedAnyFrame = true
        } catch {
          cleanup()
        }
      }

      const send = (row: { seq: number; type: string; agentId: string; content: string; data: string }, replay: boolean) => {
        const payload = {
          seq: row.seq,
          type: row.type,
          agentId: row.agentId,
          content: row.content,
          data: safeParse(row.data),
          // 补发帧统一标记（前端据此不重新弹 permission 确认框等交互动作）
          ...(replay ? { replay: true } : {}),
        }
        enqueueSafe(`id: ${row.seq}\ndata: ${JSON.stringify(payload)}\n\n`)
      }

      const deliveredAhead = new Set<number>()

      const advanceContiguousCursor = () => {
        while (deliveredAhead.has(cursor + 1)) {
          deliveredAhead.delete(cursor + 1)
          cursor += 1
        }
      }

      const dispatchBusEvent = (ev: SessionBusEvent) => {
        if (closed) return
        if (typeof ev.seq === 'number') {
          // For non-live replay subscribers, defer still-open coalescing thinking blocks
          // to DB poll so they receive the full persisted block rather than only chunk #1.
          if (!liveEnabled && (ev as { coalescing?: boolean }).coalescing) return
          if (ev.seq <= cursor || deliveredAhead.has(ev.seq)) return
          if (ev.seq === cursor + 1) {
            cursor = ev.seq
            advanceContiguousCursor()
          } else {
            // Preserve gap so DB catch-up can still backfill (cursor, ev.seq) without skipping rows.
            deliveredAhead.add(ev.seq)
          }
          enqueueSafe(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`)
          return
        }
        if (liveEnabled) {
          enqueueSafe(`data: ${JSON.stringify(ev)}\n\n`)
        }
      }

      // Buffer live bus events emitted during the async DB backlog query so no
      // event is lost in the handoff window between DB replay and live streaming.
      let replaying = true
      const bufferedLive: SessionBusEvent[] = []
      poll.unsubscribe = sessionEventBus.subscribe(sessionId, (ev) => {
        if (closed) return
        if (replaying) {
          bufferedLive.push(ev)
        } else {
          dispatchBusEvent(ev)
        }
      })

      // 1. 补发存量（封顶 MAX_EVENTS_PER_SESSION 天然限制补发体量）
      try {
        const backlog = await prisma.agentProcessEvent.findMany({
          where: { sessionId, seq: { gt: cursor } },
          orderBy: { seq: 'asc' },
        })
        for (const row of backlog) {
          send(row, true)
          cursor = row.seq
        }
      } catch (err) {
        console.warn(`[events] 补发查询失败 sessionId=${sessionId}:`, err instanceof Error ? err.message : err)
      }
      if (closed || request.signal.aborted) {
        cleanup()
        return
      }

      replaying = false
      let deliveredLiveTerminal = false
      for (const ev of bufferedLive) {
        if (ev.type === 'done' || ev.type === 'error') deliveredLiveTerminal = true
        dispatchBusEvent(ev)
      }
      bufferedLive.length = 0

      // If a background SessionRunner finished moments before this `?live=1`
      // client subscribed, replay its short-lived terminal frame so the client
      // doesn't hang forever waiting for a non-persisted `done`/`error` event.
      if (liveEnabled && !deliveredLiveTerminal && !isSessionRunning(sessionId)) {
        const recentTerminal = sessionEventBus.getRecentTerminal(sessionId)
        if (recentTerminal) {
          dispatchBusEvent({ ...recentTerminal, replay: true })
        }
      }

      // Flush an SSE comment immediately after initial replay if nothing was emitted yet,
      // so reverse proxies and fetch clients never hang waiting for first bytes on empty sessions.
      if (!emittedAnyFrame && !closed && !request.signal.aborted) {
        enqueueSafe(': connected\n\n')
      }

      // 2. 增量轮询兜底（跨实例共享 dev.db 时仍可补发，已由总线推送的 seq 会跳过）
      let polling = false
      let missingGapCursor: number | null = null
      let missingGapPolls = 0
      poll.timer = setInterval(async () => {
        if (closed || polling) return
        polling = true
        try {
          const rows = await prisma.agentProcessEvent.findMany({
            where: { sessionId, seq: { gt: cursor } },
            orderBy: { seq: 'asc' },
          })
          if (closed || request.signal.aborted) return
          for (const row of rows) {
            if (row.seq <= cursor) continue
            if (deliveredAhead.has(row.seq)) {
              // Only remove from deliveredAhead when cursor actually advances to row.seq;
              // deleting prematurely on a permanent gap causes an infinite resend loop.
              if (row.seq === cursor + 1) {
                deliveredAhead.delete(row.seq)
                cursor = row.seq
                advanceContiguousCursor()
              }
              continue
            }
            send(row, false)
            if (row.seq === cursor + 1) {
              cursor = row.seq
              advanceContiguousCursor()
            } else {
              deliveredAhead.add(row.seq)
            }
          }
          // Unblock cursor if cursor+1 stays permanently absent across 2 consecutive polls
          // (e.g. pruned by 500-event cap or dropped by a transient SQLITE_BUSY insert error).
          if (rows.length > 0 && rows[0].seq > cursor + 1) {
            if (missingGapCursor === cursor) {
              missingGapPolls++
              if (missingGapPolls >= 2) {
                cursor = rows[0].seq - 1
                advanceContiguousCursor()
                missingGapCursor = null
                missingGapPolls = 0
              }
            } else {
              missingGapCursor = cursor
              missingGapPolls = 1
            }
          } else {
            missingGapCursor = null
            missingGapPolls = 0
          }
        } catch {
          // 轮询失败静默
        } finally {
          polling = false
        }
      }, pollMs)
    },
    cancel() {
      // 消费端取消流但未触发 request.signal abort 时，必须回收轮询定时器与总线订阅
      cleanup()
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    },
  })
}

function safeParse(json: string): Record<string, unknown> {
  try {
    return JSON.parse(json || '{}') as Record<string, unknown>
  } catch {
    return {}
  }
}
