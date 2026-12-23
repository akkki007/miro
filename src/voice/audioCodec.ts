/**
 * Pure-JS audio transcoding between Twilio Media Streams (8 kHz G.711 u-law)
 * and Gemini Live API (16 kHz PCM16 input / 24 kHz PCM16 output). Zero deps.
 */

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

/** Decodes one 8-bit ITU-T G.711 u-law sample to a signed 16-bit linear PCM sample. */
export function mulawDecodeSample(u: number): number {
  const inv = ~u & 0xff;
  const sign = inv & 0x80;
  const exponent = (inv >> 4) & 0x07;
  const mantissa = inv & 0x0f;
  const magnitude = ((mantissa << 3) + MULAW_BIAS) << exponent;
  const linear = magnitude - MULAW_BIAS;
  return sign ? -linear : linear;
}

/** Encodes one signed 16-bit linear PCM sample to 8-bit ITU-T G.711 u-law. */
export function mulawEncodeSample(sample: number): number {
  let sign = 0;
  let pcm = sample;
  if (pcm < 0) {
    sign = 0x80;
    pcm = -pcm;
  }
  if (pcm > MULAW_CLIP) pcm = MULAW_CLIP;
  pcm += MULAW_BIAS;

  let exponent = 7;
  for (let mask = 0x4000; (pcm & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent--;
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/**
 * Converts Twilio's 8 kHz G.711 u-law base64 payload into 16 kHz PCM16-LE base64
 * (linear 2x interpolation) for Gemini Live `realtimeInput.mediaChunks`.
 */
export function mulaw8kToPcm16kBase64(mulawBase64: string): string {
  const src = Buffer.from(mulawBase64, "base64");
  if (src.length === 0) return "";
  const out = Buffer.allocUnsafe(src.length * 4); // 2x samples * 2 bytes
  let prev = mulawDecodeSample(src[0]!);
  for (let i = 0; i < src.length; i++) {
    const curr = mulawDecodeSample(src[i]!);
    const mid = (prev + curr) >> 1;
    out.writeInt16LE(mid, i * 4);
    out.writeInt16LE(curr, i * 4 + 2);
    prev = curr;
  }
  return out.toString("base64");
}

/**
 * Converts Gemini Live's 24 kHz PCM16-LE base64 output into 8 kHz G.711 u-law base64
 * (3:1 box-averaged downsampling) for Twilio Media Streams `media.payload`.
 */
export function pcm24kToMulaw8kBase64(pcmBase64: string): string {
  const src = Buffer.from(pcmBase64, "base64");
  const sampleCount = Math.floor(src.length / 2);
  const outLen = Math.floor(sampleCount / 3);
  if (outLen === 0) return "";
  const out = Buffer.allocUnsafe(outLen);
  for (let i = 0; i < outLen; i++) {
    const base = i * 6;
    const avg = Math.round((src.readInt16LE(base) + src.readInt16LE(base + 2) + src.readInt16LE(base + 4)) / 3);
    out[i] = mulawEncodeSample(avg);
  }
  return out.toString("base64");
}
