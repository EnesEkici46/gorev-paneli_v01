export type StepStatus = 'pending' | 'in_progress' | 'completed'

export type Step = {
  content: string
  status: StepStatus
  startedAt: number | null
  doneAt: number | null
  // A step run by another session: a turn end does not close it.
  session?: string
}

export type Activity = {
  id: string
  tool: string
  label: string
  startedAt: number
  endedAt: number | null
  isError: boolean
}

export type Board = {
  steps: Step[]
  activity: Activity[]
  turnStartedAt: number | null
  turnSeconds: number | null
  lastEventAt: number | null
  isWorking: boolean
  // Why the last turn stopped when it was not a clean end (limit, API error).
  endReason: string | null
  now: number
}

declare module 'claude-code' {
  interface PluginState {
    'gorev-paneli': {
      board: Shaped<Board>
      isOpen: Shaped<boolean>
      isMuted: Shaped<boolean>
    }
  }
}
