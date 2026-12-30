import { gatewayBases } from '@agent-workflows/capabilities'

export type Env = Record<string, string | undefined>

/**
 * The local inference gateway: its bearer (the host's API secret, which the gateway accepts as the caller `agw`) and
 * the bases of the four wires audio calls, derived from `AGW_GATEWAY_URL`.
 */
export interface AudioTransports {
  token: string
  /** `<origin>/anthropic`: the Messages route (the prep call on an `anthropic` route). */
  anthropicBase: string
  /** `<root>/openai/v1`: chat completions, `/audio/speech`, `/audio/transcriptions`. */
  openaiBase: string
  /** `<root>/gemini/v1beta`: native `generateContent`. */
  geminiBase: string
  /** `<root>/replicate/v1`: ElevenLabs predictions. */
  replicateBase: string
}

/** Tuning knobs. Only `sttPrompt` (`STT_PROMPT`) and `sttContextBias` (`STT_CONTEXT_BIAS`) are read from the environment; the rest are the defaults below. */
export interface AudioTuning {
  /** `always`: prep every request of a prep model; `long`: only at or above `ttsChunkCharThreshold`; `off`: never. */
  ttsPrep: 'always' | 'long' | 'off'
  /** Whole-file requests on a prep-off ElevenLabs model whose text is at least this long get the spoken summary. 0 = off. */
  ttsAutoSummarizeMinChars: number
  /** The longest speech `input` a request may carry without being summarized first (OpenAI's limit); over it is a 400. */
  ttsMaxInputChars: number
  ttsBitrateKbps: number
  ttsOpusBitrateKbps: number
  ttsChunkCharThreshold: number
  ttsChunkTargetWords: number
  ttsChunkMaxWords: number
  ttsChunkMaxBytes: number
  /** Chunks synthesized at once, an integer in [1, 8]. */
  ttsConcurrency: number
  ttsElevenLabsVoice: string
  ttsDefaultLanguage: 'de' | 'en'
  ttsElevenLabsStability: number
  ttsElevenLabsStyle: number
  ttsElevenLabsSimilarity: number
  ttsReplicateChunkTargetWords: number
  ttsReplicateChunkMaxWords: number
  /** Default STT `language` when the client sends none. */
  sttLanguage: string
  /** Default STT `prompt` when the client sends none; also stripped when a chunk echoes it. */
  sttPrompt: string
  /** Default Voxtral `context_bias`: names to spell as listed, one field each, when the client sends none. */
  sttContextBias: string[]
  sttMaxUploadBytes: number
  sttCompressBitrateKbps: number
  sttMaxChunks: number
  /** Output quality collapses past ~240 s on the 4o transcribe model; also Whisper's ~230 s timeout. */
  sttMaxChunkSeconds: number
  /** The least a Voxtral request is waited for; a longer part gets a tenth of its own length. */
  sttDeadlineMinSeconds: number
  sttSilenceNoiseDb: number
  sttSilenceMinSec: number
  sttSilenceWindowSec: number
  /** Parts transcribed at once, an integer in [1, 8]. */
  sttChunkConcurrency: number
  /** Transcription requests in flight at once, an integer in [1, 8]: each holds its whole upload (up to 128 MiB) in memory. */
  sttMaxConcurrentRequests: number
}

export interface AudioConfig extends AudioTuning {
  transports: AudioTransports
}

export class AudioConfigError extends Error {}

const AUDIO_TUNING_DEFAULTS: Readonly<AudioTuning> = Object.freeze({
  ttsPrep: 'always',
  ttsAutoSummarizeMinChars: 120,
  ttsMaxInputChars: 4096,
  ttsBitrateKbps: 48,
  ttsOpusBitrateKbps: 32,
  ttsChunkCharThreshold: 700,
  ttsChunkTargetWords: 110,
  ttsChunkMaxWords: 150,
  ttsChunkMaxBytes: 1100,
  ttsConcurrency: 4,
  ttsElevenLabsVoice: 'Mark',
  ttsDefaultLanguage: 'de',
  ttsElevenLabsStability: 0.5,
  ttsElevenLabsStyle: 0,
  ttsElevenLabsSimilarity: 0.75,
  ttsReplicateChunkTargetWords: 60,
  ttsReplicateChunkMaxWords: 80,
  sttLanguage: '',
  sttPrompt: '',
  sttContextBias: [],
  sttMaxUploadBytes: 24 * 1024 * 1024,
  sttCompressBitrateKbps: 32,
  sttMaxChunks: 32,
  sttMaxChunkSeconds: 240,
  sttDeadlineMinSeconds: 120,
  sttSilenceNoiseDb: -30,
  sttSilenceMinSec: 0.2,
  sttSilenceWindowSec: 90,
  sttChunkConcurrency: 4,
  sttMaxConcurrentRequests: 2,
})

/** The capabilities package's bases, its refusal as an `AudioConfigError` with the same text. */
function gatewayOf(env: Env) {
  try {
    return gatewayBases(env)
  } catch (error) {
    throw new AudioConfigError(error instanceof Error ? error.message : String(error))
  }
}

/** The gateway from `AGW_GATEWAY_URL` and `AGW_API_SECRET` only. Messages never echo a value. */
export function audioTransports(env: Env): AudioTransports {
  const { anthropicBase, openaiBase, replicateBase } = gatewayOf(env)
  const token = env.AGW_API_SECRET?.trim()
  if (!token) throw new AudioConfigError('AGW_API_SECRET is not set')
  return { token, anthropicBase, openaiBase, geminiBase: `${new URL(openaiBase).origin}/gemini/v1beta`, replicateBase }
}

/** The whole config: the gateway, `STT_PROMPT` and `STT_CONTEXT_BIAS` (comma separated) from the environment, every other knob its default. */
export function audioConfig(env: Env): AudioConfig {
  return {
    ...AUDIO_TUNING_DEFAULTS,
    transports: audioTransports(env),
    sttPrompt: env.STT_PROMPT ?? AUDIO_TUNING_DEFAULTS.sttPrompt,
    sttContextBias: (env.STT_CONTEXT_BIAS ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
  }
}
