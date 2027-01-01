declare module 'discord-tts' {
  import type { Readable } from 'node:stream';

  export interface VoiceStreamOptions {
    lang?: string;
    slow?: boolean;
    host?: string;
    timeout?: number;
  }

  export function getVoiceStream(text: string, options?: VoiceStreamOptions): Readable;
}
