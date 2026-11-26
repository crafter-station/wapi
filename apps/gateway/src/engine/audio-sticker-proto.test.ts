import { describe, expect, test } from "bun:test";
import { proto } from "baileys";
import { installAudioStickerProto, scanFields } from "./audio-sticker-proto.js";

// Captured before anything else runs: after the first install the proto can no longer say.
const { stickerPatched } = installAudioStickerProto();

const OPUS = "audio/ogg; codecs=opus";

/** One length-delimited field, written by hand so the tests do not trust the module's own tags. */
const len = (tagBytes: number[], body: Uint8Array | number[]) =>
  Uint8Array.from([...tagBytes, body.length, ...body]);
const ascii = (s: string) => [...new TextEncoder().encode(s)];

/**
 * An audio sticker as another client puts it on the wire, per whatsmeow's proto:
 *
 *   Message { 134: FutureProofMessage { 1: Message { 26: StickerMessage {
 *     5: mimetype, 24: premium, 25: emojis, 26: AudioMessage { 2: mimetype } } } } }
 *
 * Tags spelled out as bytes: 134/LEN is `b2 08`, 26/LEN is `d2 01`, 24/VARINT is `c0 01`,
 * 25/LEN is `ca 01`.
 */
function wireAudioSticker() {
  const audio = len([0x12], ascii(OPUS));
  const sticker = Uint8Array.from([
    ...len([0x2a], ascii("image/webp")),
    ...[0xc0, 0x01, 0x00],
    ...len([0xca, 0x01], ascii("🔔")),
    ...len([0xd2, 0x01], audio),
  ]);
  const inner = len([0xd2, 0x01], sticker);
  return len([0xb2, 0x08], len([0x0a], inner));
}

const sent = () => ({
  stickerMessage: {
    audioMessage: { mimetype: OPUS, url: "https://mmg.whatsapp.net/a.enc" },
    mimetype: "image/webp",
    premium: 0,
    url: "https://mmg.whatsapp.net/s.enc",
  },
});

describe("audio sticker proto", () => {
  /**
   * The premise of the whole module. When a Baileys upgrade turns this red, upstream has learned
   * the sticker's audio fields: the install already steps aside, so delete `extendSticker` and
   * this test, and keep the lift and the wrap.
   */
  test("stock Baileys still does not know the sticker's audio fields", () => {
    expect(stickerPatched).toBe(true);
  });

  test("an inbound audio sticker is no longer an empty message", () => {
    const m = proto.Message.decode(wireAudioSticker()) as unknown as Record<string, any>;

    // Lifted to where a plain sticker lives, so nothing that reads stickers has to change.
    expect(m["audioStickerMessage"]).toBeUndefined();
    expect(m["stickerMessage"].mimetype).toBe("image/webp");
    expect(m["stickerMessage"].premium).toBe(0);
    expect(m["stickerMessage"].emojis).toBe("🔔");
    expect(m["stickerMessage"].audioMessage.mimetype).toBe(OPUS);
  });

  test("the audio survives toJSON, which is how an event reaches the webhook", () => {
    const m = proto.Message.decode(wireAudioSticker());
    const json = JSON.parse(JSON.stringify(m));
    expect(json.stickerMessage.audioMessage.mimetype).toBe(OPUS);
    expect(json.stickerMessage.emojis).toBe("🔔");
  });

  test("a sticker with audio goes out wrapped in field 134, never as a bare sticker", () => {
    const bytes = proto.Message.encode(sent() as never).finish();

    const top = scanFields(bytes, 0, bytes.length, [26, 134]);
    expect(top.has(26)).toBe(false);

    const wrapper = top.get(134)!.bytes;
    const inner = scanFields(wrapper, 0, wrapper.length, [1]).get(1)!.bytes;
    const sticker = scanFields(inner, 0, inner.length, [26]).get(26)!.bytes;
    const fields = scanFields(sticker, 0, sticker.length, [1, 24, 26]);

    expect(new TextDecoder().decode(fields.get(1)!.bytes)).toBe("https://mmg.whatsapp.net/s.enc");
    expect(fields.get(24)!.varint).toBe(0n);
    const audio = fields.get(26)!.bytes;
    const mimetype = scanFields(audio, 0, audio.length, [2]).get(2)!.bytes;
    expect(new TextDecoder().decode(mimetype)).toBe(OPUS);
  });

  test("what we send decodes back to what we sent", () => {
    const bytes = proto.Message.encode(sent() as never).finish();
    const back = proto.Message.decode(bytes) as unknown as Record<string, any>;
    expect(back["stickerMessage"].url).toBe("https://mmg.whatsapp.net/s.enc");
    expect(back["stickerMessage"].audioMessage.url).toBe("https://mmg.whatsapp.net/a.enc");
  });

  test("a silent sticker is encoded exactly as before", () => {
    const plain = { stickerMessage: { mimetype: "image/webp", url: "https://x/s.enc" } };
    const bytes = proto.Message.encode(plain as never).finish();
    const top = scanFields(bytes, 0, bytes.length, [26, 134]);
    expect(top.has(26)).toBe(true);
    expect(top.has(134)).toBe(false);
  });

  test("encoding does not mutate the message — Baileys keeps it for retries and own-events", () => {
    const m = sent();
    proto.Message.encode(m as never).finish();
    expect(m.stickerMessage.audioMessage.mimetype).toBe(OPUS);
  });

  /**
   * Baileys addresses our own other devices with a `deviceSentMessage` around the real message,
   * so the wrap has to hold one level down — and for a nested decode reading from a shared
   * reader at an offset, which is the case `span` exists for.
   */
  test("the wrap and the lift both apply to a nested message", () => {
    const dsm = { deviceSentMessage: { destinationJid: "1@s.whatsapp.net", message: sent() } };
    const bytes = proto.Message.encode(dsm as never).finish();
    const back = proto.Message.decode(bytes) as unknown as Record<string, any>;
    expect(back["deviceSentMessage"].message.stickerMessage.audioMessage.mimetype).toBe(OPUS);
  });

  test("fromObject keeps the audio, since that is how Baileys builds a send", () => {
    const s = proto.Message.StickerMessage.fromObject(sent().stickerMessage as never) as any;
    expect(s.premium).toBe(0);
    expect(s.audioMessage.mimetype).toBe(OPUS);
  });

  test("a truncated extra field costs nothing but itself", () => {
    const whole = wireAudioSticker();
    // The stock decoder would throw on this too; the point is that the scan never does.
    expect(() => scanFields(whole, 0, whole.length - 3, [134])).not.toThrow();
  });
});
