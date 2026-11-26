/**
 * Audio stickers — teaching Baileys' WAProto three fields it does not have yet.
 *
 * WhatsApp ships a sticker that carries its own sound as (verified against whatsmeow's
 * `WAWebProtobufsE2E.proto`, which is ahead of Baileys here):
 *
 *     Message.audioStickerMessage = 134        FutureProofMessage { Message message = 1 }
 *       └ message.stickerMessage = 26          an ordinary StickerMessage, plus:
 *           premium      = 24  int32
 *           emojis       = 25  string
 *           audioMessage = 26  AudioMessage    its own encrypted blob, own mediaKey
 *
 * Baileys 7.0.0-rc14 — and its master branch — know none of them. Its generated decoder skips
 * unknown fields, so an inbound audio sticker arrives as a message with **no content at all**:
 * not a sticker without sound, nothing. That silent loss is why this patches the running proto
 * instead of waiting for upstream.
 *
 * One shape everywhere, by choice: a sticker with sound is `message.stickerMessage` carrying a
 * nested `audioMessage`. Inbound, the 134 wrapper is lifted away; outbound, a sticker that has an
 * `audioMessage` is wrapped back into 134 at encode time. The alternative — surfacing the wrapper
 * — would make a sent sticker and a received one look different in the same webhook, and would
 * hide the sticker from every consumer that already reads `stickerMessage`. It also keeps the
 * top-level `stickerMessage` that Baileys inspects to stamp `mediatype="sticker"` on the stanza.
 *
 * The generated code calls `$root.proto.Message.X.encode(...)` by property lookup on every nested
 * message, so replacing the properties is enough for the patch to apply at any depth.
 *
 * `audio-sticker-proto.test.ts` asserts that stock Baileys still lacks these fields. When an
 * upgrade makes that test fail, the sticker half of this file has become redundant — the
 * install below already steps aside for it — and the file can shrink to the lift and the wrap.
 */
import { proto } from "baileys";

const FIELD_AUDIO_STICKER = 134;
const FIELD_STICKER = 26;
const FIELD_PREMIUM = 24;
const FIELD_EMOJIS = 25;
const FIELD_AUDIO = 26;

/** Wire types. Groups (3, 4) are long deprecated and WhatsApp does not emit them. */
const VARINT = 0;
const FIXED64 = 1;
const LEN = 2;
const FIXED32 = 5;

const tag = (field: number, wire: number) => (field << 3) | wire;

type Writer = {
  uint32(v: number): Writer;
  int32(v: number): Writer;
  string(v: string): Writer;
  fork(): Writer;
  ldelim(): Writer;
};
type Loose = Record<string, any>;
type Codec = {
  encode(m: Loose, w?: Writer): Writer;
  decode(r: unknown, l?: number, e?: number): Loose;
  fromObject(d: Loose): Loose;
  toObject(m: Loose, o?: Loose): Loose;
};

type Raw = { wire: number; varint: bigint; bytes: Uint8Array };

/**
 * Read the top-level fields of one encoded message, keeping only the wanted numbers.
 *
 * A second pass over bytes the generated decoder has already consumed: it has no hook for
 * unknown fields, and it does not keep them. Last occurrence wins, as protobuf specifies.
 * Malformed input ends the scan rather than throwing — the stock decoder already accepted these
 * bytes, and an extra field we could not read must not cost the message it rode in on.
 */
export function scanFields(buf: Uint8Array, start: number, end: number, wanted: readonly number[]) {
  const found = new Map<number, Raw>();
  let pos = start;

  const varint = (): bigint | null => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (pos >= end) return null;
      const byte = buf[pos++]!;
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
    }
    return null;
  };

  while (pos < end) {
    const key = varint();
    if (key === null) break;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);

    let raw: Raw;
    if (wire === VARINT) {
      const v = varint();
      if (v === null) break;
      raw = { bytes: EMPTY, varint: v, wire };
    } else if (wire === LEN) {
      const len = varint();
      if (len === null || pos + Number(len) > end) break;
      raw = { bytes: buf.subarray(pos, pos + Number(len)), varint: 0n, wire };
      pos += Number(len);
    } else if (wire === FIXED64 || wire === FIXED32) {
      pos += wire === FIXED64 ? 8 : 4;
      if (pos > end) break;
      raw = { bytes: EMPTY, varint: 0n, wire };
    } else {
      break;
    }
    if (wanted.includes(field)) found.set(field, raw);
  }
  return found;
}

const EMPTY = new Uint8Array(0);

/**
 * Where the generated decoder is about to read, captured before it advances the reader.
 * It accepts either a protobufjs Reader (`buf`, `pos`, `len`) or a bare byte array.
 */
function span(r: unknown, l?: number): { buf: Uint8Array; start: number; end: number } {
  if (r instanceof Uint8Array) return { buf: r, end: l ?? r.length, start: 0 };
  const reader = r as { buf: Uint8Array; pos: number; len: number };
  return {
    buf: reader.buf,
    end: l === undefined ? reader.len : reader.pos + l,
    start: reader.pos,
  };
}

/** Does the proto Baileys shipped already understand the sticker's audio fields? */
export function stickerAudioIsNative(): boolean {
  const probe = (proto.Message.StickerMessage as unknown as Codec).fromObject({ premium: 1 });
  return probe["premium"] === 1;
}

let installed: { stickerPatched: boolean } | null = null;

/**
 * Idempotent, and global to the process: it edits the one `proto` object Baileys itself uses.
 *
 * Reports whether the sticker codec needed patching, because after the first call nothing else
 * can tell — the probe above would be answered by the patch.
 */
export function installAudioStickerProto(): { stickerPatched: boolean } {
  if (installed) return installed;
  const stickerPatched = !stickerAudioIsNative();
  installed = { stickerPatched };

  const Message = proto.Message as unknown as Codec;
  const Sticker = proto.Message.StickerMessage as unknown as Codec;
  const Audio = proto.Message.AudioMessage as unknown as Codec;

  // Step aside for an upstream that has caught up, rather than writing each field twice.
  if (stickerPatched) extendSticker(Sticker, Audio);

  const encode = Message.encode.bind(Message);
  const decode = Message.decode.bind(Message);

  /**
   * Outbound: a sticker with sound never travels as a bare `stickerMessage`.
   *
   * The caller hands Baileys a top-level sticker so its own logic — the `mediatype` stanza
   * attribute above all — treats it as one; only the bytes on the wire are rearranged.
   */
  Message.encode = (m, w) => {
    const sticker = m["stickerMessage"] as Loose | null | undefined;
    if (sticker == null || sticker["audioMessage"] == null) return encode(m, w);

    // A shallow copy, never a mutation: Baileys keeps this object for retries and own-events.
    const rest = Object.assign(Object.create(Object.getPrototypeOf(m)), m) as Loose;
    delete rest["stickerMessage"];
    const out = encode(rest, w);

    out.uint32(tag(FIELD_AUDIO_STICKER, LEN)).fork(); // FutureProofMessage
    out.uint32(tag(1, LEN)).fork(); //                    .message
    Sticker.encode(sticker, out.uint32(tag(FIELD_STICKER, LEN)).fork()).ldelim();
    out.ldelim();
    out.ldelim();
    return out;
  };

  /** Inbound: lift the wrapped sticker to where every consumer already looks for one. */
  Message.decode = (r, l, e) => {
    const { buf, start, end } = span(r, l);
    const m = decode(r, l, e);

    // `audioStickerMessage` is only ever set here by a Baileys new enough to know field 134.
    let inner = (m["audioStickerMessage"] as Loose | undefined)?.["message"] as Loose | undefined;
    if (!inner) {
      const wrapper = scanFields(buf, start, end, [FIELD_AUDIO_STICKER]).get(FIELD_AUDIO_STICKER);
      if (wrapper?.wire !== LEN) return m;
      const body = scanFields(wrapper.bytes, 0, wrapper.bytes.length, [1]).get(1);
      if (body?.wire !== LEN) return m;
      inner = Message.decode(body.bytes);
    }
    if (inner["stickerMessage"] != null) {
      m["stickerMessage"] = inner["stickerMessage"];
      delete m["audioStickerMessage"];
    }
    return m;
  };

  return installed;
}

/**
 * Add `premium`, `emojis` and `audioMessage` to a StickerMessage codec.
 *
 * All four directions, because Baileys uses all four: `fromObject` when it builds a message
 * from send content, `encode`/`decode` on the wire, and `toObject` behind `toJSON` — which is
 * what serialises the event on its way to the webhook, and drops anything it was not generated
 * to know about.
 */
function extendSticker(Sticker: Codec, Audio: Codec) {
  const encode = Sticker.encode.bind(Sticker);
  const decode = Sticker.decode.bind(Sticker);
  const fromObject = Sticker.fromObject.bind(Sticker);
  const toObject = Sticker.toObject.bind(Sticker);

  Sticker.encode = (m, w) => {
    const out = encode(m, w);
    if (m["premium"] != null) out.uint32(tag(FIELD_PREMIUM, VARINT)).int32(m["premium"]);
    if (m["emojis"] != null) out.uint32(tag(FIELD_EMOJIS, LEN)).string(m["emojis"]);
    if (m["audioMessage"] != null) {
      Audio.encode(m["audioMessage"], out.uint32(tag(FIELD_AUDIO, LEN)).fork()).ldelim();
    }
    return out;
  };

  Sticker.decode = (r, l, e) => {
    const { buf, start, end } = span(r, l);
    const m = decode(r, l, e);
    const extra = scanFields(buf, start, end, [FIELD_PREMIUM, FIELD_EMOJIS, FIELD_AUDIO]);

    const premium = extra.get(FIELD_PREMIUM);
    if (premium?.wire === VARINT) m["premium"] = Number(BigInt.asIntN(32, premium.varint));
    const emojis = extra.get(FIELD_EMOJIS);
    if (emojis?.wire === LEN) m["emojis"] = new TextDecoder().decode(emojis.bytes);
    const audio = extra.get(FIELD_AUDIO);
    if (audio?.wire === LEN) m["audioMessage"] = Audio.decode(audio.bytes);
    return m;
  };

  Sticker.fromObject = (d) => {
    const m = fromObject(d);
    // An existing instance is returned as-is and already carries whatever was set on it.
    if (m === d) return m;
    if (d["premium"] != null) m["premium"] = d["premium"] | 0;
    if (d["emojis"] != null) m["emojis"] = String(d["emojis"]);
    if (d["audioMessage"] != null) m["audioMessage"] = Audio.fromObject(d["audioMessage"]);
    return m;
  };

  Sticker.toObject = (m, o) => {
    const d = toObject(m, o);
    if (m["premium"] != null) d["premium"] = m["premium"];
    if (m["emojis"] != null) d["emojis"] = m["emojis"];
    if (m["audioMessage"] != null) d["audioMessage"] = Audio.toObject(m["audioMessage"], o);
    return d;
  };
}
