import { join } from "node:path";
import { cloneUrl, gitAuthEnv, tagForSha } from "./github.ts";
import { redact } from "./runner.ts";
import type { Config, Job, RepoConfig, Runner } from "./types.ts";
import { getYamlValue, setYamlValue } from "./yaml.ts";

export interface BuildIO {
  runner: Runner;
  log: (line: string) => void;
  readFile: (path: string) => Promise<string>;
  writeFile: (path: string, content: string) => Promise<void>;
  exists: (path: string) => Promise<boolean>;
}

export interface BuildResult {
  tag: string;
  image: string;
  chartUpdated: boolean;
}

/** Outro push da mesma branch já está na fila e publica por cima: este build seria jogado fora. */
export class SupersededError extends Error {
  constructor(sha: string) {
    super(`substituído por ${sha.slice(0, 12)}`);
  }
}

export class StepError extends Error {
  constructor(
    readonly step: string,
    message: string,
  ) {
    super(`${step}: ${message}`);
  }
}

/** Roda um comando, loga cada linha na hora, já sem credencial, e explode se falhar. */
async function exec(
  io: BuildIO,
  secrets: string[],
  step: string,
  cmd: string[],
  opts: { cwd?: string; display?: string; env?: Record<string, string>; stdin?: string } = {},
): Promise<string> {
  // O log sai linha a linha: um segredo com várias linhas (chave PEM) precisa ser mascarado em cada uma.
  const masks = secrets.flatMap((s) => [s, ...s.split("\n").filter((l) => l.length >= 8)]);
  const shown = opts.display ?? cmd.join(" ");
  io.log(`$ ${redact(shown, masks)}`);
  let streamed = false;
  const res = await io.runner(cmd, {
    cwd: opts.cwd,
    env: opts.env,
    stdin: opts.stdin,
    onLine: (line) => {
      streamed = true;
      io.log(redact(line, masks));
    },
  });
  const out = redact(`${res.stdout}${res.stderr}`, masks).trimEnd();
  if (out && !streamed) io.log(out);
  if (res.code !== 0) {
    const lastLine = out.split("\n").filter(Boolean).at(-1) ?? `exit ${res.code}`;
    throw new StepError(step, lastLine);
  }
  return res.stdout;
}

/** Login no registry com a senha pelo stdin: no argv ela ficaria visível em `ps` e /proc/<pid>/cmdline. */
export async function registryLogin(config: Config, io: BuildIO): Promise<void> {
  await exec(
    io,
    [config.githubToken],
    "login",
    ["docker", "login", config.registry, "-u", config.githubUser, "--password-stdin"],
    { stdin: config.githubToken },
  );
}

/** Clona (ou atualiza) o repo e deixa o working tree exatamente no commit pedido. */
async function syncRepo(
  io: BuildIO,
  secrets: string[],
  dir: string,
  repo: string,
  ref: string,
  token: string,
): Promise<void> {
  const url = cloneUrl(repo);
  const env = gitAuthEnv(token);
  // Checamos .git/HEAD (arquivo) e não .git (diretório): Bun.file().exists() só vê arquivo.
  if (!(await io.exists(join(dir, ".git", "HEAD")))) {
    await exec(io, secrets, "clone", ["git", "clone", url, dir], { env });
  }
  // Regravada a cada build: apaga o token que versões antigas deixavam na URL do .git/config.
  await exec(io, secrets, "remote", ["git", "remote", "set-url", "origin", url], { cwd: dir });
  await exec(io, secrets, "fetch", ["git", "fetch", "--prune", "origin"], { cwd: dir, env });
  await exec(io, secrets, "checkout", ["git", "checkout", "--force", ref], { cwd: dir });
  await exec(io, secrets, "clean", ["git", "clean", "-fdx"], { cwd: dir });
}

/** Commit do último `:latest` publicado, guardado no próprio workspace (fora do alcance do `fetch --prune`). */
const PUBLISHED_REF = "refs/forge/latest";

/**
 * O GitHub não garante a ordem dos webhooks e permite reentregar um antigo: o push velho seria construído
 * por último e tomaria o lugar do novo. Só webhook é barrado; `/api/build` com `sha` é rollback pedido.
 * O topo da branch sempre publica: é assim que um force push volta para um commit anterior.
 * Referência que o git não conhece (workspace novo, commit de fora) não barra nada.
 */
async function isOutdated(
  io: BuildIO,
  dir: string,
  repo: RepoConfig,
  job: Job,
  commit: string,
  current: string,
): Promise<boolean> {
  if (job.trigger !== "webhook") return false;
  const git = (...args: string[]) => io.runner(["git", ...args], { cwd: dir });
  const resolve = async (ref: string) =>
    (await git("rev-parse", "--verify", "--quiet", ref)).stdout.trim();
  if ((await resolve(`origin/${repo.branch ?? "main"}`)) === commit) return false;
  const live = await resolve(current);
  if (!live || live === commit) return false;
  return (await git("merge-base", "--is-ancestor", commit, live)).code === 0;
}

export async function runBuild(
  repo: RepoConfig,
  job: Job,
  config: Config,
  io: BuildIO,
  isPending: (sha: string) => boolean = () => false,
): Promise<BuildResult> {
  const secrets = [config.githubToken, config.apiToken, config.webhookSecret].filter(Boolean);
  const dir = join(config.workDir, repo.name);

  await syncRepo(io, secrets, dir, repo.repo, job.sha, config.githubToken);

  // O job pode ter vindo com um ref (`origin/main`) em vez de SHA: a tag sai do
  // commit realmente conferido, nunca do que o gatilho disse.
  const resolved = (
    await exec(io, secrets, "rev-parse", ["git", "rev-parse", "HEAD"], { cwd: dir })
  ).trim();
  // Vale o topo que o git acabou de trazer, não a ordem de chegada dos webhooks, que o GitHub não
  // garante. Sem job para o topo (webhook perdido ou a caminho), este build segue.
  if (job.trigger === "webhook") {
    const tip = (
      await io.runner(["git", "rev-parse", "--verify", "--quiet", `origin/${repo.branch ?? "main"}`], {
        cwd: dir,
      })
    ).stdout.trim();
    if (tip && tip !== resolved && isPending(tip)) throw new SupersededError(tip);
  }
  const tag = tagForSha(resolved);
  const tagged = `${repo.image}:${tag}`;
  const latest = `${repo.image}:latest`;

  io.log(`# ${repo.repo}@${resolved.slice(0, 12)} -> ${tagged}`);

  const buildArgEntries = Object.entries(repo.buildArgs ?? {});
  const buildArgs = buildArgEntries.flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]);
  const displayBuildArgs = buildArgEntries.flatMap(([k]) => ["--build-arg", `${k}=***`]);
  const buildSecrets = [...secrets, ...buildArgEntries.map(([, v]) => v).filter(Boolean)];
  await exec(io, buildSecrets, "build", [
    "docker",
    "build",
    "-f",
    repo.dockerfile ?? "Dockerfile",
    "-t",
    tagged,
    "-t",
    latest,
    // Vincula o pacote no GHCR ao repositorio, inclusive em push feito com PAT
    // (sem isso o GITHUB_TOKEN do Actions nao enxerga o pacote).
    "--label",
    `org.opencontainers.image.source=https://github.com/${repo.repo}`,
    ...buildArgs,
    repo.context ?? ".",
  ], {
    cwd: dir,
    // Values never reach the job log/Telegram; the runner still gets the real args.
    display: [
      "docker",
      "build",
      "-f",
      repo.dockerfile ?? "Dockerfile",
      "-t",
      tagged,
      "-t",
      latest,
      "--label",
      `org.opencontainers.image.source=https://github.com/${repo.repo}`,
      ...displayBuildArgs,
      repo.context ?? ".",
    ].join(" "),
  });

  await exec(io, secrets, "push", ["docker", "push", tagged], { cwd: dir });
  if (await isOutdated(io, dir, repo, job, resolved, PUBLISHED_REF)) {
    io.log(`# latest não movido: ${tag} é mais antigo que o commit já publicado`);
  } else {
    await exec(io, secrets, "push", ["docker", "push", latest], { cwd: dir });
    // Só anotação local: se falhar, o build publicado continua valendo.
    await io.runner(["git", "update-ref", PUBLISHED_REF, resolved], { cwd: dir });
  }

  let chartUpdated = false;
  if (repo.chart) {
    chartUpdated = await bumpChart(repo, tag, config, io, secrets, (current) =>
      isOutdated(io, dir, repo, job, resolved, current),
    );
  }

  io.log(`# ok: ${tagged}${chartUpdated ? " (chart atualizado)" : ""}`);
  return { tag, image: tagged, chartUpdated };
}

/**
 * Fixa a tag imutável no values.yaml do repo de charts e commita.
 * É o que fecha o buraco do `:latest`: o cluster passa a apontar para um SHA.
 */
export async function bumpChart(
  repo: RepoConfig,
  tag: string,
  config: Config,
  io: BuildIO,
  secrets: string[],
  isOlderThan: (commit: string) => Promise<boolean>,
): Promise<boolean> {
  const chart = repo.chart;
  if (!chart) return false;
  const branch = chart.branch ?? "main";
  const dir = join(config.workDir, "_charts", chart.repo.replace("/", "_"));

  await syncRepo(io, secrets, dir, chart.repo, `origin/${branch}`, config.githubToken);
  await exec(io, secrets, "chart-branch", ["git", "checkout", "-B", branch, `origin/${branch}`], {
    cwd: dir,
  });

  const file = join(dir, chart.path);
  const path = chart.key.split(".");
  const original = await io.readFile(file);
  const current = getYamlValue(original, path);
  if (current === tag) {
    io.log(`# chart já está em ${tag} — nada a commitar`);
    return false;
  }
  const deployed = /^sha-([0-9a-f]{12})$/.exec(current ?? "")?.[1];
  if (deployed && (await isOlderThan(deployed))) {
    io.log(`# chart não movido: ${tag} é mais antigo que ${current}, já no chart`);
    return false;
  }

  const updated = setYamlValue(original, path, tag);
  await io.writeFile(file, updated);
  io.log(`# ${chart.path}: ${chart.key} ${current ?? "?"} -> ${tag}`);

  await exec(io, secrets, "chart-add", ["git", "add", chart.path], { cwd: dir });
  await exec(
    io,
    secrets,
    "chart-commit",
    [
      "git",
      "-c",
      `user.name=${config.gitAuthorName}`,
      "-c",
      `user.email=${config.gitAuthorEmail}`,
      "commit",
      "-m",
      `chore(${repo.name}): ${tag}`,
    ],
    { cwd: dir },
  );
  await exec(io, secrets, "chart-push", ["git", "push", "origin", branch], {
    cwd: dir,
    env: gitAuthEnv(config.githubToken),
  });
  return true;
}
