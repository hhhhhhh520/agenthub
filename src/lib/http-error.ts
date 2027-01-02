export async function readHttpError(
  res: Response,
  fallback: string,
  opts?: { alwaysIncludeStatus?: boolean },
): Promise<string> {
  try {
    const data = await res.clone().json() as { message?: unknown; error?: unknown }
    const detail = (typeof data?.message === 'string' && data.message.trim())
      || (typeof data?.error === 'string' && data.error.trim())
      || ''
    if (detail) return opts?.alwaysIncludeStatus ? `${detail} (${res.status})` : detail
  } catch {
    // 非 JSON 错误体不直接展示（可能是 HTML/网关文本），统一用调用方 fallback。
  }
  return `${fallback} (${res.status})`
}

export async function assertOkResponse(res: Response, fallback: string): Promise<Response> {
  if (res.ok) return res
  throw new Error(await readHttpError(res, fallback, { alwaysIncludeStatus: true }))
}
