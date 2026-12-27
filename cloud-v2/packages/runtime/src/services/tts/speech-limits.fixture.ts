/**
 * @fileoverview Test-only helpers for speech-limits: a stand-in for Redis that
 * several processes can share, and one Runtime copy that serves just the speech
 * route. `speech-limits.test.ts` starts this file twice.
 */
import { Hono } from "hono";

import { connectRedis } from "../../clients/redis.client";
import { ttsApi } from "../../api/tts.api";

/** Serves the few commands the speech limits use, over Redis's own protocol. */
export function startRedisStandIn(): { url: string; stop: () => void; store: Map<string, string> } {
  const store = new Map<string, string>();
  const reply = (args: string[]): string => {
    const [name, key = "", value = ""] = [args[0]?.toUpperCase(), args[1], args[2]];
    const add = (by: number) => {
      const next = Number(store.get(key) ?? "0") + by;
      store.set(key, String(next));
      return `:${next}\r\n`;
    };
    switch (name) {
      case "INFO":
        return "$19\r\nredis_version:7.0.0\r\n";
      case "INCRBY":
        return add(Number(value));
      case "DECRBY":
        return add(-Number(value));
      case "EXPIRE":
        return ":1\r\n";
      case "EXISTS":
        return store.has(key) ? ":1\r\n" : ":0\r\n";
      case "GET": {
        const found = store.get(key);
        return found === undefined ? "$-1\r\n" : `$${found.length}\r\n${found}\r\n`;
      }
      case "SET":
        store.set(key, value);
        return "+OK\r\n";
      case "CLIENT":
      case "QUIT":
        return "+OK\r\n";
      default:
        return `-ERR unexpected command ${name}\r\n`;
    }
  };
  const server = Bun.listen<{ rest: string }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { rest: "" };
      },
      data(socket, chunk) {
        socket.data.rest += chunk.toString("latin1");
        for (;;) {
          const parts = socket.data.rest.split("\r\n");
          const count = Number(parts[0]?.slice(1));
          // "*<n>", then "$<length>" and the argument n times, then the rest.
          if (!parts[0]?.startsWith("*") || parts.length < 2 * count + 2) return;
          socket.data.rest = parts.slice(2 * count + 1).join("\r\n");
          socket.write(reply(Array.from({ length: count }, (_, i) => parts[2 * i + 2]!)));
        }
      },
    },
  });
  return { url: `redis://127.0.0.1:${server.port}`, stop: () => server.stop(true), store };
}

if (import.meta.main) {
  // The speech provider answers from here: no test sends text anywhere.
  globalThis.fetch = (async () => new Response(new Uint8Array([1, 0, 2, 0]))) as unknown as typeof fetch;
  await connectRedis(process.env.REDIS_URL!);
  const app = new Hono().route("/api/tts", ttsApi);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  console.log(`listening ${server.port}`);
}
