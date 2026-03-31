import fs from "node:fs/promises";
import { logger } from "../util/logger.js";

/** Default sample rate for Weixin voice messages. */
export const SILK_SAMPLE_RATE = 24_000;

/** Weixin voice encode type for SILK. */
export const SILK_ENCODE_TYPE = 6;

/**
 * Wrap raw pcm_s16le bytes in a WAV container.
 * Mono channel, 16-bit signed little-endian.
 */
function pcmBytesToWav(pcm: Uint8Array, sampleRate: number): Buffer {
  const pcmBytes = pcm.byteLength;
  const totalSize = 44 + pcmBytes;
  const buf = Buffer.allocUnsafe(totalSize);
  let offset = 0;

  buf.write("RIFF", offset);
  offset += 4;
  buf.writeUInt32LE(totalSize - 8, offset);
  offset += 4;
  buf.write("WAVE", offset);
  offset += 4;

  buf.write("fmt ", offset);
  offset += 4;
  buf.writeUInt32LE(16, offset);
  offset += 4; // fmt chunk size
  buf.writeUInt16LE(1, offset);
  offset += 2; // PCM format
  buf.writeUInt16LE(1, offset);
  offset += 2; // mono
  buf.writeUInt32LE(sampleRate, offset);
  offset += 4;
  buf.writeUInt32LE(sampleRate * 2, offset);
  offset += 4; // byte rate (mono 16-bit)
  buf.writeUInt16LE(2, offset);
  offset += 2; // block align
  buf.writeUInt16LE(16, offset);
  offset += 2; // bits per sample

  buf.write("data", offset);
  offset += 4;
  buf.writeUInt32LE(pcmBytes, offset);
  offset += 4;

  Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(buf, offset);

  return buf;
}

/**
 * Try to transcode a SILK audio buffer to WAV using silk-wasm.
 * silk-wasm's decode() returns { data: Uint8Array (pcm_s16le), duration: number }.
 *
 * Returns a WAV Buffer on success, or null if silk-wasm is unavailable or decoding fails.
 * Callers should fall back to passing the raw SILK file when null is returned.
 */
export async function silkToWav(silkBuf: Buffer): Promise<Buffer | null> {
  try {
    const { decode } = await import("silk-wasm");

    logger.debug(`silkToWav: decoding ${silkBuf.length} bytes of SILK`);
    const result = await decode(silkBuf, SILK_SAMPLE_RATE);
    logger.debug(
      `silkToWav: decoded duration=${result.duration}ms pcmBytes=${result.data.byteLength}`,
    );

    const wav = pcmBytesToWav(result.data, SILK_SAMPLE_RATE);
    logger.debug(`silkToWav: WAV size=${wav.length}`);
    return wav;
  } catch (err) {
    logger.warn(`silkToWav: transcode failed, will use raw silk err=${String(err)}`);
    return null;
  }
}

/**
 * Convert a local audio file (WAV, MP3, OGG, etc.) to SILK using silk-wasm + ffmpeg.
 *
 * Steps:
 *  1. If the file is not WAV/PCM, use ffmpeg to transcode to mono 24kHz s16le WAV.
 *  2. Use silk-wasm's encode() to convert WAV to SILK.
 *
 * Returns a Buffer of SILK audio data, or null on failure.
 */
export async function audioFileToSilk(filePath: string): Promise<{ silkBuf: Buffer; durationMs: number } | null> {
  try {
    const { encode, isWav, getWavFileInfo } = await import("silk-wasm");

    let wavBuf: Buffer;

    // Read the raw file and check if it's already a WAV
    const rawBuf = await fs.readFile(filePath);

    if (isWav(rawBuf)) {
      // Already WAV — check if it's mono 24kHz
      const info = getWavFileInfo(rawBuf);
      logger.debug(
        `audioFileToSilk: input is WAV channels=${info.channels} sampleRate=${info.sampleRate} bitsPerSample=${info.bitsPerSample}`,
      );

      if (info.channels === 1 && info.sampleRate === SILK_SAMPLE_RATE && info.bitsPerSample === 16) {
        wavBuf = rawBuf;
      } else {
        // Need to resample via ffmpeg
        wavBuf = await ffmpegToWav(filePath);
      }
    } else {
      // Not WAV — transcode via ffmpeg to mono 24kHz s16le WAV
      wavBuf = await ffmpegToWav(filePath);
    }

    logger.debug(`audioFileToSilk: WAV ready, ${wavBuf.length} bytes, encoding to SILK`);
    const result = await encode(wavBuf, SILK_SAMPLE_RATE);
    logger.debug(`audioFileToSilk: SILK encoded, ${result.data.byteLength} bytes, duration=${result.duration}ms`);

    return { silkBuf: Buffer.from(result.data.buffer, result.data.byteOffset, result.data.byteLength), durationMs: result.duration };
  } catch (err) {
    logger.warn(`audioFileToSilk: failed for ${filePath} err=${String(err)}`);
    return null;
  }
}

/**
 * Use ffmpeg to convert any audio file to mono 24kHz 16-bit WAV.
 */
async function ffmpegToWav(inputPath: string): Promise<Buffer> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);

  const tmpWav = inputPath + ".silk-convert.wav";

  try {
    await execFileAsync("ffmpeg", [
      "-y",
      "-i", inputPath,
      "-ar", String(SILK_SAMPLE_RATE),
      "-ac", "1",
      "-sample_fmt", "s16",
      "-f", "wav",
      tmpWav,
    ], { timeout: 30_000 });

    const wavBuf = await fs.readFile(tmpWav);
    logger.debug(`ffmpegToWav: converted ${inputPath} to WAV, ${wavBuf.length} bytes`);
    return wavBuf;
  } finally {
    await fs.unlink(tmpWav).catch(() => {});
  }
}
