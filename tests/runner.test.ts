import { describe, expect, test } from "bun:test";
import { type BuildIO, registryLogin, runBuild } from "../src/build.ts";
import { loadConfig, parseRepos } from "../src/config.ts";
import { createRunner } from "../src/runner.ts";
import type { Job, Runner } from "../src/types.ts";

const sh = (script: string) => ["sh", "-c", script];

describe("runner", () => {
  test("devolve código, stdout e stderr e entrega stdin", async () => {
    const run = createRunner(5000);
    const res = await run(sh("cat; echo aviso >&2; exit 3"), { stdin: "entrada" });
    expect(res).toEqual({ code: 3, stdout: "entrada", stderr: "aviso\n" });
  });

  test("entrega a linha antes de o comando terminar", async () => {
    const seen: { line: string; at: number }[] = [];
    const started = performance.now();
    await createRunner(5000)(sh("echo primeira; sleep 0.6; printf ultima"), {
      onLine: (line) => seen.push({ line, at: performance.now() - started }),
    });
    expect(seen.map((s) => s.line)).toEqual(["primeira", "ultima"]);
    expect(seen[0]!.at).toBeLessThan(400);
  });

  test("limite estourado diz que foi o limite", async () => {
    const res = await createRunner(150)(sh("echo passo; exec sleep 5"));
    expect(res.code).toBe(124);
    expect(res.stdout).toBe("passo\n");
    expect(res.stderr).toContain("tempo esgotado: passou de 0.15s");
  });

  test("neto que herda a saída não segura a fila depois do limite", async () => {
    const started = performance.now();
    const res = await createRunner(150, 100)(sh("sleep 4 & wait"));
    expect(res.code).toBe(124);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test("processo que ignora SIGTERM é morto", async () => {
    const started = performance.now();
    const res = await createRunner(150, 100)(sh("trap '' TERM; while :; do sleep 0.05; done"));
    expect(res.code).toBe(124);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test("saída grande fica fora da memória, mas toda ela chega linha a linha", async () => {
    let lines = 0;
    const res = await createRunner(20_000)(sh("yes 0123456789 | head -n 200000"), {
      onLine: () => {
        lines++;
      },
    });
    expect(lines).toBe(200_000);
    expect(res.stdout.length).toBe(64 * 1024);
  });
});

describe("log do job com o runner real", () => {
  const io = (log: string[], runner: Runner): BuildIO => ({
    runner,
    log: (line) => log.push(line),
    readFile: async () => "",
    writeFile: async () => {},
    exists: async () => true,
  });

  test("não repete a saída e tira o token de cada linha", async () => {
    const log: string[] = [];
    const real = createRunner(5000);
    const config = loadConfig({ githubToken: "segredo-123456" }, {});
    await registryLogin(config, io(log, (_cmd, opts) => real(sh("cat; echo; echo fim"), opts)));
    expect(log.slice(1)).toEqual(["***", "fim"]);
  });

  test("segredo de várias linhas é mascarado linha a linha", async () => {
    const log: string[] = [];
    const real = createRunner(5000);
    const pem = "-----BEGIN KEY-----\nMIIEabcdefgh\n-----END KEY-----";
    const [repo] = parseRepos([
      { name: "app", repo: "juninmd/app", image: "ghcr.io/juninmd/app", buildArgs: { PEM: pem } },
    ]);
    const runner: Runner = (cmd, { onLine } = {}) => {
      const opts = { onLine };
      if (cmd[1] === "rev-parse") return real(sh(`echo ${"b".repeat(40)}`), opts);
      return real(cmd[1] === "build" ? ["printf", "%s\n", pem] : ["true"], opts);
    };
    const job = { sha: "b".repeat(40), trigger: "manual" } as Job;
    await runBuild(repo!, job, loadConfig({ githubToken: "segredo-123456" }, {}), io(log, runner));
    expect(log.join("\n")).not.toContain("MIIEabcdefgh");
  });
});
