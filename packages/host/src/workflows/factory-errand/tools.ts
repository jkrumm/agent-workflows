import { assertPublicUrl, resolveWebDeps, type WebDeps } from '@agent-workflows/capabilities'
import type { Json } from '@agent-workflows/runtime'
import { z } from 'zod'
import { createExec, type Env, type Exec, type ExecResult } from '../../process.ts'
import type { LocalTool } from '../../tool-gate/index.ts'

// The three reads the Errand screen's shell sandbox refuses (no network, no setuid: `packages/opencode-host/README.md`
// §Shell sandbox), run by the host and granted through its tool gate. The agent reads secrets and untrusted words, and
// these run outside every sandbox, so what each can do is fixed here and not by its instructions:
// - `url_status`: one plain GET of a URL the Errand names, character for character, to a public address, redirects not
//   followed, the status alone answered. The agent composes no URL, so nothing it read leaves in one.
// - `github_get`: `gh api --method GET` of a relative REST path. The owner's token can write; no other method or flag exists.
// - `sudo_list`: `sudo -n -ll -- <argv>`, which lists and runs nothing.
// An answer that starts `not tried:` is a read with no answer of its own: refused before anything was sent, or a command
// that did not run to its end.

export type ErrandReadPorts = {
  /** The resolver and the pinned fetch of `url_status`; default: production. */
  web?: Pick<WebDeps, 'fetch' | 'resolve'>
  /** Makes the runner of `gh` and `sudo` from the environment it may pass on (only `PATH`); default: `createExec`. */
  runner?: (source: Env) => Exec
}

/** The Errand's own words: where `url_status` takes its URLs from. */
export type ErrandWords = { summary: string; detail?: string | null; command?: string | null }

/** Distinct URLs one agent session may have requested: an Errand names one or two, and the choice among more says more. */
export const MAX_URLS = 3
const MAX_PATH_CHARS = 500
const MAX_OUTPUT_CHARS = 20_000
const MAX_ARGV = 64
const MAX_ARG_CHARS = 1_000
const READ_TIMEOUT_MS = 30_000

const count = (text: string, char: string) => text.split(char).length - 1

const WRAPPERS = ['""', "''", '``', '<>', '**']
const BRACKETS = ['()', '[]']

/** One step of taking off what a sentence or Markdown puts around a token; the token itself when there is none. */
function peel(token: string): string {
  if (/[.,;:!?]$/.test(token)) return token.slice(0, -1)
  if (WRAPPERS.some(([open, close]) => token.length > 1 && token.startsWith(open!) && token.endsWith(close!)))
    return token.slice(1, -1)
  if (BRACKETS.some(([open]) => token.startsWith(open!))) return token.slice(1)
  // A closing bracket the token never opened belongs to the sentence; one the URL opened is its own.
  if (BRACKETS.some(([open, close]) => token.endsWith(close!) && count(token, close!) > count(token, open!)))
    return token.slice(0, -1)
  return token
}

/** A whole http(s) URL: no quote, no placeholder, no shell variable or continuation. */
const WHOLE_URL = /^https?:\/\/[^"'`<>{}|^$\\]+$/

/**
 * The URLs the Errand's words write whole: a token between blanks that is a URL once its matched wrappers and closing
 * punctuation are off. Anything else around or inside it (shell quoting that goes on, a template, `--url=…`) names
 * none: finding where such a URL ends would let the screen ask for one the Errand never wrote, and not tried is safe.
 */
export function urlsIn({ summary, detail, command }: ErrandWords): Set<string> {
  const text = [summary, detail ?? '', command ?? ''].join('\n').replaceAll('](', '] (')
  const tokens = text.split(/\s+/).map((token) => {
    let bare = token
    for (let next = peel(bare); next !== bare; next = peel(bare)) bare = next
    return bare
  })
  return new Set(tokens.filter((token) => WHOLE_URL.test(token)))
}

/** A relative REST path with an optional query: no host, no scheme, no leading dash, no gh placeholder. */
const GITHUB_PATH = /^\/?[A-Za-z0-9][A-Za-z0-9_.~%:@+,/-]*(\?[A-Za-z0-9_.~%:@+,/&=!*-]*)?$/

const UrlArgs = z.object({ url: z.string().min(1).max(2_000) }).strict()
const GithubArgs = z.object({ path: z.string().min(1).max(MAX_PATH_CHARS) }).strict()
const SudoArgs = z
  .object({
    argv: z
      .array(
        z
          .string()
          .max(MAX_ARG_CHARS)
          .refine((arg) => !arg.includes('\0'), 'an argument holds a NUL byte'),
      )
      .min(1)
      .max(MAX_ARGV),
  })
  .strict()

const notTried = (why: string) => new Error(`not tried: ${why}`)

function parse<T>(schema: z.ZodType<T>, args: Record<string, Json>): T {
  const parsed = schema.safeParse(args)
  if (!parsed.success) throw notTried(z.prettifyError(parsed.error))
  return parsed.data
}

const clip = (text: string) =>
  text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[cut at ${MAX_OUTPUT_CHARS} characters]` : text

/** A command's own answer; one that was cut short or never ran answered nothing. */
function answered({ code, stdout, stderr, timedOut }: ExecResult) {
  if (timedOut) throw notTried(`the read did not end within ${READ_TIMEOUT_MS / 1000} s`)
  if (code === null) throw notTried(`the command did not run to its end: ${clip(stderr)}`)
  return { exitCode: code, stdout: clip(stdout), stderr: clip(stderr) }
}

/** The tools of one agent session: `url_status` holds its URL budget and answers a URL asked twice from the first ask. */
export function errandReads(
  errand: ErrandWords,
  ownerHome: string,
  { web, runner = createExec }: ErrandReadPorts = {},
): Record<'url_status' | 'github_get' | 'sudo_list', LocalTool> {
  const named = urlsIn(errand)
  const net = resolveWebDeps(web)
  const asked = new Map<string, Promise<Json>>()
  // `sudo -l` finds a bare program name on PATH, and the LaunchAgent's leaves out the system's sbin directories.
  const path = `${process.env.PATH ?? '/usr/bin'}:/bin:/usr/sbin:/sbin`

  const exec = runner({ PATH: path })

  // One read, not an agent run: a hang guard is fine here.
  const run = async (argv: string[], env: Record<string, string>, signal: AbortSignal) =>
    answered(await exec(argv, { cwd: '/', env, timeoutMs: READ_TIMEOUT_MS, signal }))

  async function status(url: string, signal: AbortSignal): Promise<Json> {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
    const pin = await assertPublicUrl(net, 'url_status', url).catch((error: unknown) => {
      throw notTried(error instanceof Error ? error.message : String(error))
    })
    const response = await net.fetch(
      url,
      {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': 'agent-workflows', accept: '*/*' },
        signal: bounded,
      },
      pin,
    )
    await response.body?.cancel().catch(() => undefined)
    return { status: response.status }
  }

  return {
    url_status: async (args, { signal }) => {
      const { url } = parse(UrlArgs, args)
      if (!named.has(url)) throw notTried('the Errand does not name this URL, character for character')
      // A query is where a token or a trigger's argument sits, and this GET is sent as it stands.
      if (url.includes('?')) throw notTried('a URL with a query may carry a token or do something')
      let answer = asked.get(url)
      if (!answer) {
        if (asked.size >= MAX_URLS) throw notTried(`${MAX_URLS} URLs were requested already`)
        answer = status(url, signal)
        asked.set(url, answer)
      }
      return answer
    },
    github_get: async (args, { signal }) => {
      const { path: target } = parse(GithubArgs, args)
      if (!GITHUB_PATH.test(target) || target.includes('://') || /^\/?graphql\b/i.test(target))
        throw notTried('only a relative REST path, such as repos/<owner>/<repo>')
      return run(
        ['gh', 'api', '--method', 'GET', '--', target],
        {
          HOME: ownerHome,
          GH_CONFIG_DIR: `${ownerHome}/.config/gh`,
          GH_PROMPT_DISABLED: '1',
          GH_NO_UPDATE_NOTIFIER: '1',
          NO_COLOR: '1',
        },
        signal,
      )
    },
    sudo_list: async (args, { signal }) => {
      const { argv } = parse(SudoArgs, args)
      return run(['/usr/bin/sudo', '-n', '-ll', '--', ...argv], { HOME: ownerHome, LANG: 'C' }, signal)
    },
  }
}
