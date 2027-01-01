import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { BinaryNode } from "baileys";
import { ackStatusStanzas } from "./status-ack.js";

const status: BinaryNode = {
  tag: "status",
  attrs: { id: "ABC123", from: "status@broadcast", participant: "111@lid", type: "media", t: "1" },
};

const socket = (sendNode: (node: BinaryNode) => Promise<void>) => ({ ws: new EventEmitter(), sendNode });

test("a status is acked under its own class", () => {
  const sent: BinaryNode[] = [];
  const sock = socket(async (node) => void sent.push(node));
  ackStatusStanzas(sock, { warn: () => {} });
  sock.ws.emit("CB:status", status);
  // class and type are what the server names when it closes the stream over a missing one.
  expect(sent).toEqual([
    {
      tag: "ack",
      attrs: { id: "ABC123", to: "status@broadcast", class: "status", participant: "111@lid", type: "media" },
    },
  ]);
});

test("a closed socket is logged, not thrown", async () => {
  let warned = 0;
  const sock = socket(() => Promise.reject(new Error("Connection Closed")));
  ackStatusStanzas(sock, { warn: () => void warned++ });
  sock.ws.emit("CB:status", status);
  await new Promise((r) => setTimeout(r, 0));
  expect(warned).toBe(1);
});

test("the pinned Baileys still needs this", () => {
  const source = readFileSync(new URL("./Socket/messages-recv.js", import.meta.resolve("baileys")), "utf8");
  expect(source).toContain("CB:message");
  expect(source).not.toContain("CB:status");
});
