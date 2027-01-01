/**
 * Acknowledging `<status>` stanzas, which the pinned Baileys does not know exist.
 *
 * WhatsApp delivers contacts' status updates under a tag of their own, no longer only as a
 * `status@broadcast` message. Baileys 7.0.0-rc14 has no listener for it, so nothing acks it, and
 * an unacked stanza blocks the queue: the server withholds every message behind it and after 50
 * minutes closes the stream naming the one it was waiting for. The session reads `connected` the
 * whole time, and messages arrive only in a burst after each reconnect.
 *
 * Baileys 7.1 acks them itself. On that upgrade the test beside this file fails, and this goes.
 *
 * Only acked, never decoded: nothing here has ever forwarded a status that came this way.
 */
import { buildAckStanza, type BinaryNode } from "baileys";
import type { Logger } from "pino";

type StatusSocket = {
  ws: { on(event: string, listener: (node: BinaryNode) => void): unknown };
  sendNode(node: BinaryNode): Promise<void>;
};

export function ackStatusStanzas(sock: StatusSocket, logger: Pick<Logger, "warn">) {
  sock.ws.on("CB:status", (node) => {
    // A socket that closed meanwhile is redelivered the stanza on the next connect.
    sock.sendNode(buildAckStanza(node)).catch((err: unknown) => {
      logger.warn({ err }, "could not ack a status stanza");
    });
  });
}
