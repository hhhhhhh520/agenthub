const QUIET_CARD_BASE =
  'bg-card text-card-foreground border border-border/80 border-l-[3px] shadow-[0_1px_2px_rgba(31,29,26,0.04),0_6px_20px_rgba(31,29,26,0.03)] dark:shadow-none'

const AGENT_COLORS = [
  { bg: `${QUIET_CARD_BASE} border-l-rose-400/75 dark:border-l-rose-400/65`, avatar: 'bg-rose-100 text-rose-800 dark:bg-rose-900/70 dark:text-rose-200' },
  { bg: `${QUIET_CARD_BASE} border-l-emerald-400/75 dark:border-l-emerald-400/65`, avatar: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/70 dark:text-emerald-200' },
  { bg: `${QUIET_CARD_BASE} border-l-amber-400/75 dark:border-l-amber-400/65`, avatar: 'bg-amber-100 text-amber-800 dark:bg-amber-900/70 dark:text-amber-200' },
  { bg: `${QUIET_CARD_BASE} border-l-sky-400/75 dark:border-l-sky-400/65`, avatar: 'bg-sky-100 text-sky-800 dark:bg-sky-900/70 dark:text-sky-200' },
  { bg: `${QUIET_CARD_BASE} border-l-indigo-400/75 dark:border-l-indigo-400/65`, avatar: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/70 dark:text-indigo-200' },
  { bg: `${QUIET_CARD_BASE} border-l-teal-400/75 dark:border-l-teal-400/65`, avatar: 'bg-teal-100 text-teal-800 dark:bg-teal-900/70 dark:text-teal-200' },
  { bg: `${QUIET_CARD_BASE} border-l-orange-400/75 dark:border-l-orange-400/65`, avatar: 'bg-orange-100 text-orange-800 dark:bg-orange-900/70 dark:text-orange-200' },
  { bg: `${QUIET_CARD_BASE} border-l-cyan-400/75 dark:border-l-cyan-400/65`, avatar: 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900/70 dark:text-cyan-200' },
]

function hashName(name: string): number {
  let hash = 0
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0
  }
  return Math.abs(hash)
}

function hexToHsl(hex: string): [number, number, number] {
  const r = parseInt(hex.slice(1, 3), 16) / 255
  const g = parseInt(hex.slice(3, 5), 16) / 255
  const b = parseInt(hex.slice(5, 7), 16) / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  let h = 0, s = 0
  const l = (max + min) / 2
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6
    else if (max === g) h = ((b - r) / d + 2) / 6
    else h = ((r - g) / d + 4) / 6
  }
  return [h * 360, s * 100, l * 100]
}

export const STATUS_COLORS: Record<string, string> = {
  idle: 'bg-gray-400',
  working: 'bg-emerald-500 animate-pulse',
  done: 'bg-primary',
  error: 'bg-destructive',
}

export function getAgentStyle(agentId: string, accentColor?: string) {
  if (accentColor) {
    const [h, s] = hexToHsl(accentColor)
    return {
      bg: `${QUIET_CARD_BASE} border-l-[hsl(${h},${Math.min(s, 52)}%,62%)] dark:border-l-[hsl(${h},${Math.min(s, 48)}%,56%)]`,
      avatarBg: `bg-[hsl(${h},${Math.min(s, 52)}%,88%)] text-[hsl(${h},${Math.min(s, 62)}%,24%)] dark:bg-[hsl(${h},${Math.min(s, 48)}%,26%)] dark:text-[hsl(${h},${Math.min(s, 58)}%,86%)]`,
      initial: agentId.charAt(0).toUpperCase(),
    }
  }
  const idx = hashName(agentId) % AGENT_COLORS.length
  const color = AGENT_COLORS[idx]
  return {
    bg: color.bg,
    avatarBg: color.avatar,
    initial: agentId.charAt(0).toUpperCase(),
  }
}
