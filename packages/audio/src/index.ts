// What the audio process's entry and its tests build the door from; everything else is imported from its own file.
export { audioConfig } from './config.ts'
export { createSpeechHandler } from './door/speech.ts'
export { createTranscriptionsHandler } from './door/transcriptions.ts'
export { loopbackUpstream } from './live/loopback.ts'
export { ffmpegMedia } from './media/audio.ts'
export { audioRoutes } from './routes.ts'
export type { AudioDeps } from './scope.ts'
