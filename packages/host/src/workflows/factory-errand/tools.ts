import { assertPublicUrl, resolveWebDeps, type WebDeps } from '@agent-workflows/capabilities'
import type { Json } from '@agent-workflows/runtime'
import { z } from 'zod'
import type { LocalTool } from '../../tool-gate/index.ts'

// The three reads the Errand screen's shell sandbox refuses (no network, no setuid: `packages/opencode-host/README.md`
// §Shell sandbox), run by the host and granted through its tool gate. The agent reads secrets and untrusted words, and
// these run outside every sandbox, so what each can do is fixed here and not by its instructions:
// - `url_status`: one plain GET of a URL the Errand names, character for character, to a public address, redirects not
//   followed, the status alone answered. The agent composes no URL, so nothing it read leaves in one.
// - `github_get`: `gh api --method GET` of a relative REST path. The owner's token can write; no other method or flag exists.
// - `sudo_list`: `sudo -n -ll -- <argv>`, which lists and runs nothing.
// An answer that starts `not tried:` means nothing was sent or run.

export type CommandResult = { code: number; stdout: string; stderr: string }

export type RunCommand = (
  argv: string[],
  options: { env: Record<string, string>; signal: AbortSignal },
) => Promise<CommandResult>

export type ErrandReadPorts = {
  /** The resolver and the pinned fetch of `url_status`; default: production. */
  web?: Pick<WebDeps, 'fetch' | 'resolve'>
  /** Runs `gh` and `sudo`; default: a subprocess with exactly the given environment. */
  run?: RunCommand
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

/** Every http(s) URL the Errand's words hold, without the punctuation that closes a sentence or a Markdown span. */
export function urlsIn({ summary, detail, command }: ErrandWords): Set<string> {
  const text = [summary, detail ?? '', command ?? ''].join('\n')
  const found = text.match(/https?:\/\/[^\s<>"'`\\|{}^]+/g) ?? []
  return new Set(found.map((url) => url.replace(/[.,;:!?)\]*]+$/, '')))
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

const spawnCommand: RunCommand = async (argv, { env, signal }) => {
  const proc = Bun.spawn(argv, {
    cwd: '/',
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    // One read, not an agent run: a hang guard is fine here.
    timeout: READ_TIMEOUT_MS,
    signal,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

const clip = (text: string) =>
  text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[cut at ${MAX_OUTPUT_CHARS} characters]` : text

const answered = ({ code, stdout, stderr }: CommandResult) => ({
  exitCode: code,
  stdout: clip(stdout),
  stderr: clip(stderr),
})

/** The tools of one agent session: `url_status` holds its URL budget and answers a URL asked twice from the first ask. */
export function errandReads(
  errand: ErrandWords,
  ownerHome: string,
  { web, run = spawnCommand }: ErrandReadPorts = {},
): Record<'url_status' | 'github_get' | 'sudo_list', LocalTool> {
  const named = urlsIn(errand)
  const net = resolveWebDeps(web)
  const asked = new Map<string, Promise<Json>>()
  // `sudo -l` finds a bare program name on PATH, and the LaunchAgent's leaves out the system's sbin directories.
  const path = `${process.env.PATH ?? '/usr/bin'}:/bin:/usr/sbin:/sbin`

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
      const result = await run(['gh', 'api', '--method', 'GET', '--', target], {
        env: {
          PATH: path,
          HOME: ownerHome,
          GH_CONFIG_DIR: `${ownerHome}/.config/gh`,
          GH_PROMPT_DISABLED: '1',
          GH_NO_UPDATE_NOTIFIER: '1',
          NO_COLOR: '1',
        },
        signal,
      })
      return answered(result)
    },
    sudo_list: async (args, { signal }) => {
      const { argv } = parse(SudoArgs, args)
      const result = await run(['/usr/bin/sudo', '-n', '-ll', '--', ...argv], {
        env: { PATH: path, HOME: ownerHome, LANG: 'C' },
        signal,
      })
      return answered(result)
    },
  }
}
