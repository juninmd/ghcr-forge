/**
 * Demonstração sem Docker, sem token e sem GitHub: `bun run demo`.
 *
 * Sobe o ghcr-forge de verdade contra repositórios git locais e um `docker` de
 * mentira, manda três webhooks assinados e deixa o painel aberto. Fila, git, log
 * e bump do chart são o código real; só o docker é falso. As capturas do README
 * saem daqui. Precisa de git e de um shell POSIX.
 *
 * `bun run demo --sair` espera os builds, imprime o resultado e termina.
 */
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sair = process.argv.includes("--sair");
const porta = Number(process.env.PORT) || 8080;
const base = `http://127.0.0.1:${porta}`;
const dir = mkdtempSync(join(tmpdir(), "ghcr-forge-demo-"));
const segredo = () => randomBytes(16).toString("hex");
const env = {
  PATH: `${join(dir, "bin")}:${process.env.PATH}`,
  HOME: dir,
  // Todo https://github.com/ vira pasta local: nada sai da máquina.
  GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  PORT: String(porta),
  GITHUB_TOKEN: segredo(),
  API_TOKEN: segredo(),
  WEBHOOK_SECRET: segredo(),
  REPOS_FILE: join(dir, "repos.json"),
  WORK_DIR: join(dir, "data/work"),
  LOG_DIR: join(dir, "data/logs"),
  POLL_INTERVAL_MS: "200",
};

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().trim();
}

/** Cria o "remoto" acme/<nome> com um commit e devolve o SHA. */
function criarRepo(nome: string, arquivos: Record<string, string>): string {
  const remoto = join(dir, "remotes/acme", `${nome}.git`);
  const local = join(dir, "src", nome);
  mkdirSync(remoto, { recursive: true });
  git(remoto, "init", "-q", "--bare");
  mkdirSync(local, { recursive: true });
  git(local, "init", "-q");
  for (const [arquivo, texto] of Object.entries(arquivos)) {
    mkdirSync(join(local, arquivo, ".."), { recursive: true });
    writeFileSync(join(local, arquivo), texto);
  }
  git(local, "add", ".");
  git(local, "commit", "-qm", "feat: primeira versão");
  git(local, "push", "-q", remoto, "main");
  return git(local, "rev-parse", "HEAD");
}

const DOCKER_FALSO = `#!/bin/sh
case "$1" in
  login) cat > /dev/null; echo "Login Succeeded" ;;
  build)
    if grep -q quebrado Dockerfile; then echo "#5 RUN bun run build"; echo "error: Cannot find module './rota'" >&2; exit 1; fi
    echo "#1 FROM oven/bun:1.3-alpine"; echo "#2 COPY . ."; echo "#3 RUN bun install"
    n="$(sed -n 's/^# demora //p' Dockerfile)"
    # Para também quando a demonstração apaga a pasta: sem isso o build ficaria órfão.
    while [ "$n" -gt 0 ] && [ -f "$0" ]; do sleep 1; n=$((n - 1)); done ;;
  push) echo "$2: digest: sha256:demonstracao" ;;
esac
`;

mkdirSync(join(dir, "bin"), { recursive: true });
writeFileSync(join(dir, "bin/docker"), DOCKER_FALSO);
chmodSync(join(dir, "bin/docker"), 0o755);
writeFileSync(
  env.GIT_CONFIG_GLOBAL,
  `[user]\n\tname = demo\n\temail = demo@example.com\n[init]\n\tdefaultBranch = main\n[url "file://${join(dir, "remotes")}/"]\n\tinsteadOf = https://github.com/\n`,
);

const imagem = (demora: number, extra = "") => `FROM oven/bun:1.3-alpine\n# demora ${demora}\n${extra}`;
const api = criarRepo("api", { Dockerfile: imagem(1) });
const worker = criarRepo("worker", { Dockerfile: imagem(0, "# quebrado\n") });
const site = criarRepo("site", { Dockerfile: imagem(sair ? 0 : 3600) });
criarRepo("charts", { "charts/api/values.yaml": "image:\n  repository: ghcr.io/acme/api\n  tag: latest # trocada pelo forge\n" });
writeFileSync(
  env.REPOS_FILE,
  JSON.stringify([
    {
      name: "api", repo: "acme/api", image: "ghcr.io/acme/api",
      chart: { repo: "acme/charts", path: "charts/api/values.yaml", key: "image.tag" },
    },
    { name: "worker", repo: "acme/worker", image: "ghcr.io/acme/worker" },
    { name: "site", repo: "acme/site", image: "ghcr.io/acme/site" },
  ]),
);

const forge = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../src/index.ts")], {
  cwd: dir, env, stdout: "ignore", stderr: "inherit",
});
function limpar(): void {
  forge.kill();
  rmSync(dir, { recursive: true, force: true });
}
for (const sinal of ["SIGINT", "SIGTERM"] as const) {
  process.on(sinal, () => { limpar(); process.exit(0); });
}

async function push(repo: string, sha: string): Promise<void> {
  const corpo = JSON.stringify({ ref: "refs/heads/main", after: sha, deleted: false, repository: { full_name: `acme/${repo}` } });
  const assinatura = createHmac("sha256", env.WEBHOOK_SECRET).update(corpo).digest("hex");
  const r = await fetch(`${base}/hooks/github`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": `sha256=${assinatura}` },
    body: corpo,
  });
  if (!r.ok) throw new Error(`webhook de acme/${repo}: ${r.status} ${await r.text()}`);
}

type Linha = { repo: string; status: string; tag: string | null; error: string | null };
async function jobs(): Promise<Linha[]> {
  const r = await fetch(`${base}/api/jobs`, { headers: { authorization: `Bearer ${env.API_TOKEN}` } });
  return (await r.json()) as Linha[];
}
async function ate(condicao: () => Promise<boolean>, oQue: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (forge.exitCode !== null) throw new Error(`o forge não subiu (a porta ${porta} está livre?)`);
    if (await condicao().catch(() => false)) return;
    await Bun.sleep(100);
  }
  throw new Error(`tempo esgotado esperando ${oQue}`);
}

try {
  await ate(async () => (await fetch(`${base}/health`)).ok, "o servidor");
  await push("api", api);
  await push("worker", worker);
  await push("site", site);
  const prontos = sair ? 3 : 2;
  await ate(async () => (await jobs()).filter((j) => j.status === "success" || j.status === "failed").length === prontos, "os builds");

  for (const j of (await jobs()).reverse()) console.log(`${j.status.padEnd(8)} ${j.repo.padEnd(7)} ${j.tag ?? j.error ?? "construindo"}`);
  const charts = join(dir, "remotes/acme/charts.git");
  console.log(`\nacme/charts: ${git(charts, "log", "-1", "--format=%s", "main")}`);
  console.log(git(charts, "show", "main:charts/api/values.yaml"));
  if (!sair) {
    console.log(`\npainel: ${base}\nCtrl+C encerra e apaga tudo.`);
    await forge.exited;
  }
} catch (erro) {
  console.error((erro as Error).message);
  process.exitCode = 1;
} finally {
  limpar();
}
