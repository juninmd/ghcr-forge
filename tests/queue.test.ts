import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createQueue } from "../src/queue.ts";

const job = (over: Partial<{ repo: string; sha: string }> = {}) => ({
  repo: over.repo ?? "app",
  sha: over.sha ?? "a".repeat(40),
  ref: "refs/heads/main",
  trigger: "webhook" as const,
});

describe("queue", () => {
  test("enfileira como queued", () => {
    const q = createQueue(":memory:");
    expect(q.enqueue(job()).status).toBe("queued");
    q.close();
  });

  test("claimNext entrega em ordem de chegada e marca running", () => {
    let t = 0;
    const q = createQueue(":memory:", () => new Date(1_700_000_000_000 + t++ * 1000));
    q.enqueue(job({ sha: "1".repeat(40) }));
    q.enqueue(job({ sha: "2".repeat(40) }));
    const first = q.claimNext();
    expect(first?.sha).toBe("1".repeat(40));
    expect(first?.status).toBe("running");
    expect(q.claimNext()?.sha).toBe("2".repeat(40));
    q.close();
  });

  test("fila vazia devolve null", () => {
    const q = createQueue(":memory:");
    expect(q.claimNext()).toBeNull();
    q.close();
  });

  test("job já pego não é entregue de novo", () => {
    const q = createQueue(":memory:");
    q.enqueue(job());
    q.claimNext();
    expect(q.claimNext()).toBeNull();
    q.close();
  });

  test("finish grava status, tag e horário", () => {
    const q = createQueue(":memory:");
    const j = q.enqueue(job());
    q.claimNext();
    q.finish(j.id, "success", { tag: "sha-abc" });
    const done = q.get(j.id);
    expect(done?.status).toBe("success");
    expect(done?.tag).toBe("sha-abc");
    expect(done?.finished_at).toBeTruthy();
    q.close();
  });

  test("findPending acha job em voo do mesmo commit", () => {
    const q = createQueue(":memory:");
    q.enqueue(job());
    expect(q.findPending("app", "a".repeat(40))).not.toBeNull();
    expect(q.findPending("app", "b".repeat(40))).toBeNull();
    q.close();
  });

  test("findPending ignora job já concluído", () => {
    const q = createQueue(":memory:");
    const j = q.enqueue(job());
    q.claimNext();
    q.finish(j.id, "success", { tag: "t" });
    expect(q.findPending("app", "a".repeat(40))).toBeNull();
    q.close();
  });

  test("list devolve do mais novo para o mais antigo", () => {
    let t = 0;
    const q = createQueue(":memory:", () => new Date(1_700_000_000_000 + t++ * 1000));
    q.enqueue(job({ sha: "1".repeat(40) }));
    q.enqueue(job({ sha: "2".repeat(40) }));
    expect(q.list(10)[0]?.sha).toBe("2".repeat(40));
    q.close();
  });

  test("list e findPending usam índices em vez de ordenar/varrer a tabela", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-queue-"));
    const dbPath = join(dir, "forge.db");
    const q = createQueue(dbPath);
    q.close();
    const db = new Database(dbPath);
    const plan = (sql: string) =>
      db
        .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((r) => r.detail)
        .join("\n");

    const listPlan = plan("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 20");
    expect(listPlan).toContain("idx_jobs_created_at");
    expect(listPlan).not.toContain("TEMP B-TREE");

    const pendingPlan = plan(
      "SELECT * FROM jobs WHERE repo = 'app' AND sha = 'abc' AND status IN ('queued','running') LIMIT 1",
    );
    expect(pendingPlan).toContain("idx_jobs_repo_sha");

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("reinício do processo", () => {
  const dir = mkdtempSync(join(tmpdir(), "ghcr-forge-queue-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const job = { repo: "app", sha: "abc", ref: "refs/heads/main", trigger: "webhook" as const };

  test("build interrompido volta para a fila uma vez, na frente dos mais novos", () => {
    const file = join(dir, "restart.db");
    let queue = createQueue(file);
    const cut = queue.enqueue(job);
    queue.claimNext();
    queue.enqueue({ ...job, sha: "def" });
    queue.close();

    queue = createQueue(file);
    expect(queue.get(cut.id)).toMatchObject({ status: "queued", started_at: null, error: null });
    expect(queue.claimNext()?.id).toBe(cut.id);
    queue.close();

    // Caiu de novo no mesmo build: para de insistir.
    queue = createQueue(file);
    expect(queue.get(cut.id)?.status).toBe("failed");
    expect(queue.get(cut.id)?.error).toContain("duas vezes");
    expect(queue.claimNext()?.sha).toBe("def");
    queue.close();
  });

  test("abre banco criado antes da coluna attempts sem perder os jobs", () => {
    const file = join(dir, "old.db");
    createQueue(file).close();
    const db = new Database(file);
    db.run("ALTER TABLE jobs DROP COLUMN attempts");
    db.run(
      `INSERT INTO jobs (id, repo, sha, ref, trigger, status, created_at)
       VALUES ('old', 'app', 'abc', 'refs/heads/main', 'webhook', 'running', '2026-01-01')`,
    );
    db.close();

    const queue = createQueue(file);
    expect(queue.get("old")?.status).toBe("queued");
    queue.close();
  });
});
