/** The name of a video encoder for people, from an OBS id such as `obs_nvenc_hevc_tex`; null when it is not one. */
export function encoderName(id: string): string | null {
  const codec = /av1/i.test(id) ? 'AV1' : /hevc|h265/i.test(id) ? 'HEVC' : 'H.264';
  if (/nvenc/i.test(id)) return `NVIDIA NVENC ${codec}`;
  if (/amf/i.test(id)) return `AMD AMF ${codec}`;
  if (/qsv/i.test(id)) return `Intel Quick Sync ${codec}`;
  if (/x264/i.test(id)) return 'x264 (runs on the processor)';
  return null;
}

/** A text with every raw encoder id in it replaced by its name. */
export function withEncoderNames(text: string): string {
  return text.replace(/\b\w*(?:nvenc|_amf|amf_|qsv|x264)\w*/gi, (id) => encoderName(id) ?? id);
}