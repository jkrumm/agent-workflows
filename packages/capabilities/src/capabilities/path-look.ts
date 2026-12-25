import { collapseLine } from './one-line.ts'

/** What the host found for a path below a checkout, journaled by the `paths` step of the workflow that asked. */
export type PathLook =
  | { inside: false }
  | { inside: true; kind: 'none' | 'dir' }
  | { inside: true; kind: 'file'; lines: number; found: string[] }
export type PathLooks = Record<string, PathLook>

/** Whitespace collapsed and surrounding quote marks taken off, for matching a quote to a file. */
export const quoteKey = (text: string) =>
  collapseLine(text)
    .replace(/^[>\s"'`“”‘’]+|["'`“”‘’\s]+$/g, '')
    .trim()
