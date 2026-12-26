import type { Config } from "./types.ts";

export type Notify = (text: string) => Promise<void>;

/** O worker espera o aviso antes de pegar o próximo job: Telegram mudo não pode segurar a fila. */
const SEND_TIMEOUT_MS = 10_000;

/** Sem token configurado vira log — o forge continua funcionando sem Telegram. */
export function createNotify(
  config: Config,
  log: (m: string) => void = console.log,
  fetchFn: typeof fetch = fetch,
  timeoutMs = SEND_TIMEOUT_MS,
): Notify {
  const send = (chatId: string, text: string, markdown: boolean) =>
    fetchFn(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: text.slice(0, 3800),
        ...(markdown ? { parse_mode: "Markdown" } : {}),
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

  return async (text) => {
    if (!config.telegramToken || !config.telegramChatIds.length) {
      log(`[notify] ${text}`);
      return;
    }
    // Em paralelo: um chat que falha ou demora não atrasa nem cancela o aviso dos outros.
    await Promise.all(
      config.telegramChatIds.map(async (chatId) => {
        try {
          let res = await send(chatId, text, true);
          // 400 = Markdown que o Telegram não parseia (crase/underscore vindo do log do build).
          if (res.status === 400) res = await send(chatId, text, false);
          if (!res.ok) log(`[notify] chat ${chatId} recusou (${res.status})`);
        } catch (err) {
          // O nome basta: a mensagem de alguns erros de rede traz a URL, e nela vai o token do bot.
          log(`[notify] chat ${chatId} não recebeu (${(err as Error).name})`);
        }
      }),
    );
  };
}

export function successMessage(repo: string, tag: string, seconds: number, chart: boolean): string {
  return `✅ *${repo}* → \`${tag}\` em ${seconds}s${chart ? "\nchart atualizado, ArgoCD assume daqui" : ""}`;
}

export function failureMessage(repo: string, sha: string, error: string, url?: string): string {
  const link = url ? `\n${url}` : "";
  return `❌ *${repo}* falhou em \`${sha.slice(0, 12)}\`\n\`${error.slice(0, 300)}\`${link}`;
}
