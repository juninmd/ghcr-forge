import type { RunOptions, RunResult, Runner } from "./types.ts";

/** Quanto de cada fluxo fica em memória: sobra para a mensagem de erro; o log completo vai linha a linha. */
const TAIL_CHARS = 64 * 1024;
/** Prazo entre o SIGTERM e o SIGKILL. */
const KILL_GRACE_MS = 5000;

/**
 * Executor real de processo. Único lugar do projeto que dá spawn.
 * Estourado o limite, volta em no máximo `killGraceMs`: um neto que herdou a saída
 * (plugin do docker, ssh do git) não segura a fila.
 */
export function createRunner(timeoutMs: number, killGraceMs = KILL_GRACE_MS): Runner {
  return async (cmd: string[], opts: RunOptions = {}): Promise<RunResult> => {
    const proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: "0" },
      stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = follow(proc.stdout, opts.onLine);
    const err = follow(proc.stderr, opts.onLine);
    const finished = Promise.all([out.done, err.done, proc.exited]);

    let limit: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      limit = setTimeout(() => resolve("expired"), timeoutMs);
    });
    const first = await Promise.race([finished, expired]);
    clearTimeout(limit);
    if (first !== "expired") return { code: first[2], stdout: out.text(), stderr: err.text() };

    proc.kill();
    await Promise.race([finished, Bun.sleep(killGraceMs)]);
    proc.kill("SIGKILL");
    await Promise.all([out.stop(), err.stop()]);
    const reason = `tempo esgotado: passou de ${timeoutMs / 1000}s (BUILD_TIMEOUT_MS)`;
    opts.onLine?.(reason);
    // 124 é o código do `timeout` do coreutils: 143 não diz se foi o limite ou outro SIGTERM.
    return { code: 124, stdout: out.text(), stderr: `${err.text()}\n${reason}` };
  };
}

/** Lê um fluxo entregando cada linha completa na hora e guardando só o final em memória. */
function follow(stream: ReadableStream<Uint8Array>, onLine?: (line: string) => void) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let partial = "";

  const take = (chunk: string) => {
    tail = (tail + chunk).slice(-TAIL_CHARS);
    if (!onLine) return;
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  };

  const done = (async () => {
    for (;;) {
      const { done: ended, value } = await reader.read();
      if (ended) break;
      take(decoder.decode(value, { stream: true }));
    }
    take(decoder.decode());
    if (partial) onLine?.(partial);
  })();

  return {
    done,
    text: () => tail,
    /** Desiste do que ainda viria e espera a leitura pendente encerrar. */
    async stop() {
      await reader.cancel();
      await done;
    },
  };
}

/**
 * Remove credenciais de qualquer texto antes de virar log.
 * Aplicado em TODA saída de comando — token não pode existir em disco.
 */
export function redact(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (s) out = out.split(s).join("***");
  }
  return out
    .replace(/(x-access-token|oauth2):[^@\s]+@/g, "$1:***@")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{8,})/g, "***")
    .replace(/(--password[= ])\S+/g, "$1***")
    // O lookbehind evita casar o "token" de `x-access-token:` e comer a URL inteira.
    .replace(/((?<![\w-])"?(api[_-]?key|token|authorization)"?\s*[:=]\s*"?)[^"',\s]+/gi, "$1***");
}
