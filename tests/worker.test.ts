import { describe, expect, test } from "bun:test";
import type { BuildIO } from "../src/build.ts";
import { loadConfig, parseRepos } from "../src/config.ts";
import { createQueue } from "../src/queue.ts";
import type { RepoConfig, RunResult } from "../src/types.ts";
import { createWorker } from "../src/worker.ts";

const config = loadConfig({ githubToken: "ghp_x123456789", workDir: "/tmp/forge" }, {});

const repos: RepoConfig[] = parseRepos([
  { name: "app", repo: "juninmd/app", image: "ghcr.io/juninmd/app" },
]);

function setup(fail?: (cmd: string[]) => RunResult | undefined, notifyImpl?: (t: string) => Promise<void>) {
  const queue = createQueue(":memory:");
  const notified: string[] = [];
  const logs: string[] = [];
  const io = (): BuildIO => ({
    runner: async (cmd) => {
      const bad = fail?.(cmd);
      if (bad) return bad;
      if (cmd[1] === "rev-parse") return { code: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    log: (l) => logs.push(l),
    readFile: async () => "",
    writeFile: async () => {},
    exists: async () => true,
  });
  const worker = createWorker({
    config,
    queue,
    repos: () => repos,
    io,
    notify:
      notifyImpl ??
      (async (t) => {
        notified.push(t);
      }),
    log: () => {},
  });
  return { queue, worker, notified, logs };
}

describe("worker", () => {
  test("fila vazia: tick não faz nada", async () => {
    const { worker, queue } = setup();
    expect(await worker.tick()).toBe(false);
    queue.close();
  });

  test("stop espera o build em andamento e não pega o próximo", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queue = createQueue(":memory:");
    const worker = createWorker({
      config: { ...config, pollIntervalMs: 1 },
      queue,
      repos: () => repos,
      io: () => ({
        runner: async (cmd) => {
          if (cmd[1] === "build") await gate;
          return { code: 0, stdout: cmd[1] === "rev-parse" ? `${"b".repeat(40)}\n` : "", stderr: "" };
        },
        log: () => {},
        readFile: async () => "",
        writeFile: async () => {},
        exists: async () => true,
      }),
      notify: async () => {},
      log: () => {},
    });
    const push = (sha: string) =>
      queue.enqueue({ repo: "app", sha, ref: "refs/heads/main", trigger: "webhook" });
    const running = push("b".repeat(40));
    const waiting = push("c".repeat(40));
    worker.start();
    while (queue.get(running.id)?.status !== "running") await Bun.sleep(1);

    let stopped = false;
    const done = worker.stop().then(() => {
      stopped = true;
    });
    await Bun.sleep(5);
    expect(stopped).toBe(false);
    release();
    await done;
    expect(queue.get(running.id)?.status).toBe("success");
    await Bun.sleep(5);
    expect(queue.get(waiting.id)?.status).toBe("queued");
    queue.close();
  });

  test("build ok marca success com a tag e avisa", async () => {
    const { worker, queue, notified } = setup();
    const job = queue.enqueue({
      repo: "app",
      sha: "b".repeat(40),
      ref: "refs/heads/main",
      trigger: "webhook",
    });
    expect(await worker.tick()).toBe(true);
    expect(queue.get(job.id)?.status).toBe("success");
    expect(queue.get(job.id)?.tag).toBe("sha-bbbbbbbbbbbb");
    expect(notified[0]).toContain("✅");
    queue.close();
  });

  test("build quebrado marca failed com a causa e avisa", async () => {
    const { worker, queue, notified } = setup((cmd) =>
      cmd[1] === "build" ? { code: 1, stdout: "", stderr: "no such file: Dockerfile" } : undefined,
    );
    const job = queue.enqueue({
      repo: "app",
      sha: "b".repeat(40),
      ref: "refs/heads/main",
      trigger: "webhook",
    });
    await worker.tick();
    const done = queue.get(job.id);
    expect(done?.status).toBe("failed");
    expect(done?.error).toContain("Dockerfile");
    expect(notified[0]).toContain("❌");
    queue.close();
  });

  test("job de repo que saiu do catálogo falha sem tentar buildar", async () => {
    const { worker, queue } = setup();
    const job = queue.enqueue({
      repo: "fantasma",
      sha: "b".repeat(40),
      ref: "refs/heads/main",
      trigger: "manual",
    });
    await worker.tick();
    expect(queue.get(job.id)?.error).toContain("não está no repos.json");
    queue.close();
  });

  test("uma falha não trava a fila: o próximo job roda", async () => {
    let calls = 0;
    const { worker, queue } = setup((cmd) => {
      if (cmd[1] !== "build") return undefined;
      calls++;
      return calls === 1 ? { code: 1, stdout: "", stderr: "erro transitório" } : undefined;
    });
    const a = queue.enqueue({
      repo: "app",
      sha: "b".repeat(40),
      ref: "refs/heads/main",
      trigger: "webhook",
    });
    const b = queue.enqueue({
      repo: "app",
      sha: "c".repeat(40),
      ref: "refs/heads/main",
      trigger: "webhook",
    });
    await worker.tick();
    await worker.tick();
    expect(queue.get(a.id)?.status).toBe("failed");
    expect(queue.get(b.id)?.status).toBe("success");
    queue.close();
  });

  test("Telegram fora do ar não reescreve um build bem-sucedido como failed", async () => {
    const { worker, queue } = setup(undefined, async () => {
      throw new Error("fetch failed");
    });
    const job = queue.enqueue({
      repo: "app",
      sha: "b".repeat(40),
      ref: "refs/heads/main",
      trigger: "webhook",
    });
    await worker.tick();
    expect(queue.get(job.id)?.status).toBe("success");
    queue.close();
  });

  test("Telegram fora do ar não derruba o tick de um build falho", async () => {
    const { worker, queue } = setup(
      (cmd) => (cmd[1] === "build" ? { code: 1, stdout: "", stderr: "boom" } : undefined),
      async () => {
        throw new Error("fetch failed");
      },
    );
    const job = queue.enqueue({
      repo: "app",
      sha: "b".repeat(40),
      ref: "refs/heads/main",
      trigger: "webhook",
    });
    await expect(worker.tick()).resolves.toBe(true);
    expect(queue.get(job.id)?.error).toContain("boom");
    queue.close();
  });

  test("o token não aparece no log do job", async () => {
    const { worker, queue, logs } = setup();
    queue.enqueue({ repo: "app", sha: "b".repeat(40), ref: "refs/heads/main", trigger: "webhook" });
    await worker.tick();
    expect(logs.join("\n")).not.toContain(config.githubToken);
    queue.close();
  });
});

describe("parseRepos", () => {
  test("aplica os padrões", () => {
    const [r] = parseRepos([{ name: "a", repo: "o/a", image: "ghcr.io/o/a" }]);
    expect(r).toMatchObject({ branch: "main", dockerfile: "Dockerfile", context: "." });
  });

  test("recusa repo mal formatado", () => {
    expect(() => parseRepos([{ name: "a", repo: "sem-barra", image: "x" }])).toThrow("owner/name");
  });

  test("recusa campos obrigatórios ausentes", () => {
    expect(() => parseRepos([{ repo: "o/a", image: "x" }])).toThrow('"name"');
    expect(() => parseRepos([{ name: "a", repo: "o/a" }])).toThrow('"image"');
  });

  test("recusa nome duplicado", () => {
    expect(() =>
      parseRepos([
        { name: "a", repo: "o/a", image: "x" },
        { name: "a", repo: "o/b", image: "y" },
      ]),
    ).toThrow("duplicado");
  });

  test("recusa chart incompleto", () => {
    expect(() =>
      parseRepos([
        { name: "a", repo: "o/a", image: "x", chart: { repo: "o/charts", path: "v.yaml" } },
      ]),
    ).toThrow("chart exige");
  });

  test("recusa arquivo que não é array", () => {
    expect(() => parseRepos({})).toThrow("array");
  });

  test("recusa entrada nula ou primitiva com erro claro", () => {
    expect(() => parseRepos([null])).toThrow("repos[0]");
    expect(() => parseRepos(["app"])).toThrow("repos[0]");
  });
});

describe("pushes seguidos da mesma branch", () => {
  const OLD = "a".repeat(40);
  const TIP = "b".repeat(40);
  /** O commit conferido é o do último `git checkout`; `origin/main` já está em TIP. */
  function burst() {
    const cmds: string[] = [];
    let head = "";
    const t = setup((cmd) => {
      cmds.push(cmd.slice(0, 2).join(" "));
      if (cmd[1] === "checkout") head = cmd.at(-1) ?? "";
      if (cmd[1] !== "rev-parse") return undefined;
      const sha = cmd.at(-1) === "origin/main" ? TIP : cmd.at(-1) === "HEAD" ? head : "";
      return { code: 0, stdout: `${sha}\n`, stderr: "" };
    });
    const push = (sha: string, trigger: "webhook" | "manual" = "webhook") =>
      t.queue.enqueue({ repo: "app", sha, ref: "refs/heads/main", trigger });
    const builds = () => cmds.filter((c) => c === "docker build").length;
    return { ...t, push, builds };
  }

  test("só o mais novo é construído, sem aviso para o cancelado", async () => {
    const { worker, queue, notified, push, builds } = burst();
    const old = push(OLD);
    const tip = push(TIP);
    await worker.tick();
    expect(queue.get(old.id)).toMatchObject({
      status: "canceled",
      error: "substituído por bbbbbbbbbbbb",
    });
    expect([builds(), notified.length]).toEqual([0, 0]);

    await worker.tick();
    expect(queue.get(tip.id)?.status).toBe("success");
    expect([builds(), notified.length]).toEqual([1, 1]);
    queue.close();
  });

  test("webhook antigo que chega por último não cancela o novo", async () => {
    const { worker, queue, push } = burst();
    const tip = push(TIP);
    push(OLD);
    await worker.tick();
    expect(queue.get(tip.id)?.status).toBe("success");
    queue.close();
  });

  test("constrói se o commit novo não está na fila, ou se o build foi pedido à mão", async () => {
    const { worker, queue, push, builds } = burst();
    const alone = push(OLD);
    await worker.tick();
    expect(queue.get(alone.id)?.status).toBe("success");

    const manual = push(OLD, "manual");
    push(TIP);
    await worker.tick();
    expect(queue.get(manual.id)?.status).toBe("success");
    expect(builds()).toBe(2);
    queue.close();
  });
});
