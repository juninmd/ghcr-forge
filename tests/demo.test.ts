import { expect, test } from "bun:test";
import { createServer } from "node:net";

const portaLivre = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });

// O pipeline inteiro com servidor e git de verdade; as capturas do README saem deste script.
test("demo: webhook assinado vira imagem e tag fixada no chart, e build quebrado não chega ao push", async () => {
  const p = Bun.spawn([process.execPath, "scripts/demo.ts", "--sair"], {
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, PORT: String(await portaLivre()) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [saida, erro, codigo] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  expect([erro, codigo]).toEqual(["", 0]);
  const tag = saida.match(/^success\s+api\s+(sha-[0-9a-f]{12})$/m)?.[1];
  expect(tag).toBeDefined();
  expect(saida).toContain(`tag: "${tag}" # trocada pelo forge`);
  expect(saida).toMatch(/^failed\s+worker\s+build: error: Cannot find module/m);
}, 30_000);
