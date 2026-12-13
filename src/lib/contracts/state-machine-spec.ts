/**
 * Pure state-machine specification (L0 contract layer, zero I/O or internal dependencies).
 *
 * Kept separate from `src/lib/orchestrator/state-machine.ts` (which owns DB CAS writes
 * and phase mapping) so trace/conformance/contract modules can consume the state types,
 * retry budget, and transition table without creating circular or upward imports.
 */

/** 复合状态 = phase × phaseStep（§5.1 状态集） */
export type State = 'idle' | 'align_pm' | 'align_arch' | 'align_qa' | 'exec' | 'done'

/** LLM 可提议的 9 种 action（escalate 为代码触发，不经转移表） */
export type Action =
  | 'self'
  | 'delegate'
  | 'discuss'
  | 'align_confirm'
  | 'align_decompose'
  | 'align_qa'
  | 'execute'
  | 'verify'
  | 'done'

/** 不转 phase 的旁路 action：合法于任何状态，nextState = 当前态 */
export const NON_TRANSITIONING: ReadonlySet<Action> = new Set(['self', 'delegate', 'discuss', 'verify'])

/** correction 统一重试上限（委派路径与 batch/U14 路径共用） */
export const MAX_CORRECTION_RETRIES = 3

/** 转移表（仅转 phase 的 action）：TRANSITIONS[from][action] = to */
export const TRANSITIONS: Record<State, Partial<Record<Action, State>>> = {
  idle: {
    align_confirm: 'align_pm',
    align_decompose: 'align_arch',
    execute: 'exec',
    done: 'done',
  },
  align_pm: {
    align_decompose: 'align_arch',
    align_confirm: 'align_pm',
  },
  align_arch: {
    align_qa: 'align_qa',
    execute: 'exec',
    align_decompose: 'align_arch',
  },
  align_qa: {
    execute: 'exec',
    align_qa: 'align_qa',
    align_decompose: 'align_arch',
  },
  exec: {
    done: 'done',
    execute: 'exec',
    align_decompose: 'align_arch',
  },
  done: {
    align_confirm: 'align_pm',
    align_decompose: 'align_arch',
    execute: 'exec',
    done: 'done',
  },
}
