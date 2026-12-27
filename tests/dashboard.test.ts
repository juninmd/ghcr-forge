import { describe, expect, test } from "bun:test";
import { ago, dashboard } from "../src/dashboard.ts";
import type { Job } from "../src/types.ts";

const failed = {
  id: "1",
  repo: "app",
  sha: "a".repeat(40),
  ref: "refs/heads/main",
  trigger: "manual",
  status: "failed",
  tag: null,
  error: `docker build falhou: ${"x".repeat(120)} <fim>`,
  created_at: "2026-11-20T10:00:00.000Z",
  started_at: "2026-11-20T10:00:01.000Z",
  finished_at: "2026-11-20T10:01:00.000Z",
} as unknown as Job;

describe("dashboard", () => {
  test("tabela rola dentro de um bloco próprio (sem rolagem lateral da página)", () => {
    expect(dashboard([], [failed])).toContain('<div class="table-wrap"');
  });

  test("logo no topo e favicon embutido, sem depender de rota de arquivo", () => {
    const html = dashboard([], []);
    expect(html).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    const icon = /<link rel="icon"[^>]*href="data:image\/svg\+xml,([^"]+)"/.exec(html)?.[1] ?? "";
    expect(decodeURIComponent(icon)).toStartWith("<svg");
  });

  test("erro truncado mantém o texto completo (escapado) no title", () => {
    const html = dashboard([], [failed]);
    expect(html).toContain("&#60;fim&#62;\"");
    expect(html).not.toContain("<fim>");
  });

  test("recarrega sozinha só enquanto há build na fila ou rodando", () => {
    expect(dashboard([], [failed])).not.toContain('http-equiv="refresh"');
    for (const status of ["queued", "running"] as const) {
      expect(dashboard([], [failed, { ...failed, status }])).toContain('http-equiv="refresh"');
    }
  });

  test("criação aparece como tempo decorrido, com a hora UTC no title", () => {
    const now = Date.parse("2026-11-20T13:00:00.000Z");
    expect(ago("2026-11-20T12:59:30.000Z", now)).toBe("agora");
    expect(ago("2026-11-20T12:57:00.000Z", now)).toBe("há 3 min");
    expect(ago("2026-11-20T10:00:00.000Z", now)).toBe("há 3 h");
    expect(ago("2026-11-19T10:00:00.000Z", now)).toBe("há 1 dia");
    expect(ago("2026-11-17T10:00:00.000Z", now)).toBe("há 3 dias");
    expect(ago("2026-11-20T13:00:05.000Z", now)).toBe("agora");
    expect(dashboard([], [failed])).toContain('title="2026-11-20 10:00:00 UTC"');
  });
});
