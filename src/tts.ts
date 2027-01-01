import discordTTS from 'discord-tts';
import type { Readable } from 'node:stream';
import { logger } from './logger.js';

/** Same voice as before: discord-tts default language "en". */
const TTS_LANG = 'en';
/** Timeout passed to the Google TTS HTTP request (google-tts-api). */
const TTS_REQUEST_TIMEOUT_MS = 6_000;
/** Default timeout for one full TTS generation. */
const DEFAULT_GENERATION_TIMEOUT_MS = 8_000;
/** Countdown texts are only numbers 1-60 and "GO!", so the cache stays small. */
const MAX_CACHE_ENTRIES = 128;

const cache = new Map<string, Buffer>();

export interface PreparedSpeech {
  buffer: Buffer | null;
  durationMs: number;
}

/**
 * Run one TTS request and collect the full audio into one Buffer.
 *
 * discord-tts pipes the audio into a PassThrough stream. If its internal
 * HTTP request fails, that stream never ends and never emits an error.
 * A timeout here ends the wait and destroys the stream.
 */
function collectStream(text: string, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let stream: Readable;
    try {
      stream = discordTTS.getVoiceStream(text, { lang: TTS_LANG, timeout: TTS_REQUEST_TIMEOUT_MS });
    } catch (error) {
      reject(error);
      return;
    }

    const chunks: Buffer[] = [];
    let settled = false;

    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    };

    const timer = setTimeout(() => {
      finish(new Error(`TTS generation timed out after ${timeoutMs} ms.`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      if (!stream.destroyed) stream.destroy();
    };

    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(Buffer.concat(chunks));
    };

    const onEnd = () => finish();
    const onError = (error: Error) => finish(error);

    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
}

/**
 * Turn text into a complete audio Buffer and cache it.
 * Returns buffer: null when generation fails or times out.
 */
export async function prepareSpeech(
  text: string,
  timeoutMs = DEFAULT_GENERATION_TIMEOUT_MS,
): Promise<PreparedSpeech> {
  const cached = cache.get(text);
  if (cached) {
    logger.log(`TTS cache hit: "${text}".`);
    return { buffer: cached, durationMs: 0 };
  }

  const startedAt = Date.now();
  try {
    const buffer = await collectStream(text, Math.max(1_000, timeoutMs));
    if (buffer.length === 0) {
      throw new Error('TTS returned no audio.');
    }

    cache.set(text, buffer);
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }

    const durationMs = Date.now() - startedAt;
    logger.log(`TTS generated: "${text}". ${buffer.length} bytes in ${durationMs} ms.`);
    return { buffer, durationMs };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    logger.error(`TTS generation failed: "${text}" after ${durationMs} ms.`, error);
    return { buffer: null, durationMs };
  }
}
