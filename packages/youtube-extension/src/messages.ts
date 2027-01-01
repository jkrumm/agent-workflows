/** What the content script asks the service worker for, and what comes back. */
export interface SummarizeRequest {
  type: 'summarize'
  videoId: string
}

export interface Summary {
  title: string
  tldr: string
  points: { emoji: string; heading: string; text: string; seconds: number }[]
  truncated: boolean
}

export type SummarizeResponse = { ok: true; summary: Summary } | { ok: false; message: string }
