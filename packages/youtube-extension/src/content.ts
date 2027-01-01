// The panel above the related videos on a watch page. YouTube navigates without loading a page, so the panel is
// rebuilt whenever the video in the address changes. Model and video text is set as text, never as HTML.
import type { SummarizeRequest, SummarizeResponse, Summary } from './messages.ts'

const PANEL_ID = 'agw-summary'
const CHECK_MS = 500

let panel: HTMLElement | null = null
let shownFor: string | null = null

const videoId = () => (location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null)

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const clock = (seconds: number) => {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = String(seconds % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

function seek(seconds: number) {
  const video = document.querySelector<HTMLVideoElement>('#movie_player video')
  if (!video) return
  video.currentTime = seconds
  void video.play().catch(() => undefined) // autoplay rules may refuse: the position is set either way
}

function summaryView(summary: Summary) {
  const view = element('div', 'agw-result')
  view.append(element('div', 'agw-label', 'TL;DR'), element('p', 'agw-tldr', summary.tldr))
  view.append(element('hr', 'agw-divider'), element('div', 'agw-label', 'Key points'))
  const list = element('ul', 'agw-points')
  for (const point of summary.points) {
    const time = element('button', 'agw-time', clock(point.seconds))
    time.type = 'button'
    time.addEventListener('click', () => seek(point.seconds))
    const head = element('div', 'agw-head')
    head.append(element('strong', 'agw-heading', point.heading), time)
    const main = element('div', 'agw-main')
    main.append(head, element('p', 'agw-text', point.text))
    const item = element('li', 'agw-point')
    item.append(element('span', 'agw-emoji', point.emoji), main)
    list.append(item)
  }
  view.append(list)
  if (summary.truncated)
    view.append(element('p', 'agw-note', 'The transcript was cut: the end of the video is not covered.'))
  return view
}

function createPanel(id: string) {
  const root = element('section', 'agw-panel')
  root.id = PANEL_ID
  const button = element('button', 'agw-button', 'Summarize')
  button.type = 'button'
  const body = element('div', 'agw-body')
  const run = async () => {
    button.disabled = true
    body.replaceChildren(element('p', 'agw-note', 'Summarizing…'))
    const request: SummarizeRequest = { type: 'summarize', videoId: id }
    let response: SummarizeResponse
    try {
      response = (await chrome.runtime.sendMessage(request)) as SummarizeResponse
    } catch (error) {
      console.error('summarize failed', error)
      response = { ok: false, message: 'The extension was restarted. Reload the page.' }
    }
    // The viewer moved on while it ran: this panel is gone from the page, and its answer with it.
    if (!root.isConnected) return
    if (response.ok) {
      button.hidden = true
      body.replaceChildren(summaryView(response.summary))
      return
    }
    body.replaceChildren(element('p', 'agw-error', response.message))
    button.disabled = false
  }
  button.addEventListener('click', () => void run())
  root.append(button, body)
  return root
}

function sync() {
  const id = videoId()
  if (id !== shownFor) {
    panel?.remove()
    panel = id ? createPanel(id) : null
    shownFor = id
  }
  if (!panel || panel.isConnected) return
  // Beside the player on a wide window, below it on a narrow one: YouTube moves #related, the panel goes with it.
  document.querySelector('ytd-watch-flexy #related')?.before(panel)
}

document.addEventListener('yt-navigate-finish', sync)
setInterval(sync, CHECK_MS)
sync()
