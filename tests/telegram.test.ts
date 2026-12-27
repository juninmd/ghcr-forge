import { expect, test } from "bun:test";
import { createNotify, failureMessage } from "../src/telegram.ts";
import type { Config } from "../src/types.ts";

const config = { telegramToken: "t", telegramChatIds: ["1"] } as Config;

test("Markdown recusado (400) é reenviado como texto puro e chega ao operador", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    return new Response("{}", { status: body.parse_mode ? 400 : 200 });
  }) as unknown as typeof fetch;
  const logs: string[] = [];
  const text = failureMessage("my_repo", "abcdef1234567890", "build: npm `ci` failed");

  await createNotify(config, (m) => logs.push(m), fetchFn)(text);

  expect(bodies).toHaveLength(2);
  expect(bodies[1]?.parse_mode).toBeUndefined();
  expect(bodies[1]?.text).toBe(text);
  expect(logs).toEqual([]);
});

test("erro que não é de parse (ex.: 403) não gera reenvio e é registrado", async () => {
  let calls = 0;
  const fetchFn = (async () => {
    calls++;
    return new Response("{}", { status: 403 });
  }) as unknown as typeof fetch;
  const logs: string[] = [];

  await createNotify(config, (m) => logs.push(m), fetchFn)("oi");

  expect(calls).toBe(1);
  expect(logs).toEqual(["[notify] chat 1 recusou (403)"]);
});

test("Telegram que não responde é abandonado no prazo e não derruba quem chamou", async () => {
  const fetchFn = ((_url: string, init: RequestInit) =>
    new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;
  const logs: string[] = [];

  const started = performance.now();
  await createNotify(config, (m) => logs.push(m), fetchFn, 30)("oi");

  expect(performance.now() - started).toBeLessThan(2000);
  expect(logs).toEqual(["[notify] chat 1 não recebeu (TimeoutError)"]);
});

test("um chat com falha de rede não cancela o aviso dos outros, e o token não vai para o log", async () => {
  const sent: unknown[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const { chat_id } = JSON.parse(String(init.body));
    if (chat_id === "1") throw new Error(`falha em ${url}`);
    sent.push(chat_id);
    return new Response("{}");
  }) as unknown as typeof fetch;
  const logs: string[] = [];

  await createNotify(
    { telegramToken: "123:segredo", telegramChatIds: ["1", "2"] } as Config,
    (m) => logs.push(m),
    fetchFn,
  )("oi");

  expect(sent).toEqual(["2"]);
  expect(logs.join("\n")).toContain("chat 1 não recebeu");
  expect(logs.join("\n")).not.toContain("segredo");
});
