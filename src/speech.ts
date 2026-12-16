// Guards against silent recordings. A clip with no speech (the watch in a pocket,
// a tap on Record and straight away Stop) used to come back with an empty original
// but an invented "clean" text, and was saved as a junk note. These checks are
// pure string and header maths, so they cost microseconds of the 10 ms CPU budget.

/** Shorter than this, a recording can't hold a spoken note: skip the AI call. */
export const MIN_SPEECH_SECONDS = 0.5;
/** Fewer real words than this counts as "nothing heard". */
export const MIN_WORDS = 2;

/**
 * How long a WAV plays, from its header (byte rate in "fmt ", size of "data").
 * Falls back to 16 kHz 16-bit mono with a 44-byte header, which is what the
 * watch and the apps send, if the header is odd.
 */
export function wavDuration(b: Uint8Array): number {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  let byteRate = 0;
  let data = -1;
  // Walk the RIFF chunks after "RIFF....WAVE". Stops at "data", which runs to the end.
  for (let o = 12; o + 8 <= b.length;) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    if (id === "fmt " && o + 16 <= b.length) byteRate = v.getUint32(o + 16, true);
    if (id === "data") {
      // Streams often write 0 or 0xFFFFFFFF here, so trust the bytes we got.
      data = Math.min(size || Infinity, b.length - o - 8);
      break;
    }
    o += 8 + size + (size & 1);
  }
  if (!byteRate || byteRate > 1_000_000) byteRate = 32000;
  if (data < 0) data = Math.max(0, b.length - 44);
  return data / byteRate;
}

// Markers some models write instead of words: [silence], (inaudible), <noise>, *music*.
const MARKERS = /\[[^\]]*\]|\([^)]*\)|<[^>]*>|\*[^*]*\*|♪+/g;
// Sounds, not words. Lower case, without punctuation.
const FILLERS = new Set([
  "um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "ahh", "eh", "hm", "hmm", "hmmm", "mm", "mmm", "mhm",
  "uh-huh", "huh", "oh", "silence", "inaudible", "noise", "music", "blank_audio",
]);
// Whole answers that mean "nothing here" when a model writes them as plain text.
const NOTHING = /^(no (speech|audio|words?)( (detected|heard|found))?|nothing (said|heard)|silent|empty)$/;
// Scripts written without spaces between words: count each character as a word.
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;

/** Real words in a transcript, ignoring markers like [silence] and fillers like "um". */
export function realWords(text: string): number {
  let n = 0;
  for (const raw of text.replace(MARKERS, " ").split(/\s+/)) {
    const w = raw.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (!w || FILLERS.has(w) || !/[\p{L}\p{N}]/u.test(w)) continue;
    const cjk = w.match(NO_SPACES)?.length ?? 0;
    n += cjk ? cjk : 1;
  }
  return n;
}

/** True when a raw transcript holds no real speech: empty, only markers or fillers, or under MIN_WORDS words. */
export function isNoSpeech(original: string): boolean {
  const plain = original.toLowerCase().replace(MARKERS, " ").replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
  return NOTHING.test(plain) || realWords(original) < MIN_WORDS;
}
