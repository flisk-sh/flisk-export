import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../main.js";

const SECRET = "sk_live_do-not-write-me-0123456789";
const VITE = { scripts: { build: "vite build" }, devDependencies: { vite: "^7" } };

function project(files: Record<string, string> = {}, config: object = {}, pkg: object = VITE) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flisk-vercel-")));
  const all = {
    ".flisk/project.json": "{}",
    "apps/web/service.json": JSON.stringify({ appName: "web", appType: "frontend", ...config }),
    "apps/web/package.json": JSON.stringify(pkg),
    "apps/web/index.html": "<html></html>",
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

async function run(root: string, ...args: string[]) {
  let out = "";
  let err = "";
  const code = await main(["vercel", "--resource", "web", ...args], {
    cwd: root,
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

const written = (root: string) =>
  JSON.parse(fs.readFileSync(path.join(root, "apps/web/vercel.json"), "utf-8"));

describe("flisk-export vercel", () => {
  it("writes a Vite SPA config and reports env names, never values", async () => {
    const root = project(
      {},
      { env: { VITE_API_URL: SECRET }, secrets: { required: ["TOKEN"] }, dependsOn: ["api"] },
    );
    const result = await run(root);
    expect(result.code).toBe(0);
    expect(written(root)).toEqual({
      $schema: "https://openapi.vercel.sh/vercel.json",
      framework: "vite",
      installCommand: "npm install",
      buildCommand: "npm run build",
      outputDirectory: "dist",
      rewrites: [{ source: "/(.*)", destination: "/index.html" }],
    });
    expect(result.err).toContain("TOKEN, VITE_API_URL");
    expect(result.err).toContain("dependsOn api");
    expect(result.err).toContain("Root Directory to: apps/web");
    expect(result.out + result.err + JSON.stringify(written(root))).not.toContain(SECRET);
  });

  it("uses bun, pinned when packageManager names an exact version", async () => {
    const locked = project({ "apps/web/bun.lock": "" });
    await run(locked);
    expect(written(locked)).toMatchObject({
      installCommand: "bun install --frozen-lockfile",
      buildCommand: "bun run build",
    });
    const pinned = project({}, {}, { ...VITE, packageManager: "bun@1.3.1" });
    await run(pinned);
    expect(written(pinned).installCommand).toBe("bunx bun@1.3.1 install");
  });

  it("takes bun from the workspace root and warns about workspace dependencies", async () => {
    const root = project(
      { "package.json": JSON.stringify({ workspaces: ["apps/*"] }), "bun.lock": "" },
      {},
      { ...VITE, dependencies: { ui: "workspace:*" } },
    );
    const result = await run(root);
    expect(written(root).installCommand).toBe("bun install --frozen-lockfile");
    expect(result.err).toContain("local dependencies: ui");
  });

  it("leaves commands to Vercel for pnpm", async () => {
    const root = project({ "apps/web/pnpm-lock.yaml": "" });
    const result = await run(root);
    expect(written(root)).not.toHaveProperty("installCommand");
    expect(written(root)).not.toHaveProperty("buildCommand");
    expect(result.err).toContain("uses pnpm");
  });

  it("writes no Vite settings or rewrite for a Next app", async () => {
    const root = project({}, {}, { ...VITE, dependencies: { next: "^15" } });
    const result = await run(root);
    expect(Object.keys(written(root))).toEqual(["$schema", "installCommand", "buildCommand"]);
    expect(result.err).toContain("not a plain Vite app");
  });

  it.each(["backend", "agent", "mcp", "bring-your-own", "library", undefined])(
    "refuses appType %s",
    async (appType) => {
      const root = project({}, { appType });
      const result = await run(root);
      expect(result.code).toBe(1);
      expect(result.err).toContain("only covers frontend resources");
      expect(fs.existsSync(path.join(root, "apps/web/vercel.json"))).toBe(false);
    },
  );

  it("honours --dry-run, up to date, --force and --out", async () => {
    const root = project();
    const file = path.join(root, "apps/web/vercel.json");
    expect((await run(root, "--dry-run")).out).toContain('"framework": "vite"');
    expect(fs.existsSync(file)).toBe(false);
    await run(root);
    expect((await run(root)).out).toContain("already up to date");
    fs.writeFileSync(file, "{}");
    expect((await run(root)).code).toBe(1);
    expect(fs.readFileSync(file, "utf-8")).toBe("{}");
    expect((await run(root, "--force")).code).toBe(0);
    expect(written(root).framework).toBe("vite");
    expect((await run(root, "--out", "elsewhere")).code).toBe(0);
    expect(fs.existsSync(path.join(root, "elsewhere/vercel.json"))).toBe(true);
  });

  it.each([
    [{ build: "tsc && vite build --config .autogenerated/vite.config.build.ts" }],
    [{ prebuild: "cp .autogenerated/env.ts src/", build: "vite build" }],
  ])("refuses a build that needs .autogenerated/: %o", async (scripts) => {
    const root = project({}, {}, { ...VITE, scripts });
    const result = await run(root);
    expect(result.code).toBe(1);
    expect(result.err).toContain("only `flisk up` writes");
    expect(result.err).toContain("Commit your own vite.config.ts");
    expect(fs.existsSync(path.join(root, "apps/web/vercel.json"))).toBe(false);
  });

  it("warns on a non-root Vite base from the config or the script", async () => {
    const config = project({ "apps/web/vite.config.ts": 'export default { base: "/app/" };' });
    expect((await run(config)).err).toContain('Vite base is "/app/"');
    const flag = project({}, {}, { ...VITE, scripts: { build: "vite build --base=/docs/" } });
    expect((await run(flag)).err).toContain('Vite base is "/docs/"');
    const rootBase = project({ "apps/web/vite.config.ts": 'export default { base: "/" };' });
    expect((await run(rootBase)).err).not.toContain("Vite base");
  });

  it.each(["vike", "@analogjs/platform"])("writes no SPA defaults for %s", async (name) => {
    const root = project({}, {}, { ...VITE, dependencies: { [name]: "^1" } });
    await run(root);
    expect(written(root)).not.toHaveProperty("framework");
    expect(written(root)).not.toHaveProperty("rewrites");
    expect(written(root)).not.toHaveProperty("outputDirectory");
  });

  it.each(["pnpm-lock.yaml", "yarn.lock"])("lets its own %s win over the root", async (lock) => {
    const root = project({
      "package.json": JSON.stringify({ workspaces: ["apps/*"] }),
      "bun.lock": "",
      [`apps/web/${lock}`]: "",
    });
    await run(root);
    expect(written(root)).not.toHaveProperty("installCommand");
    expect(written(root)).not.toHaveProperty("buildCommand");
  });

  it("keeps --frozen-lockfile for a member with packageManager and a root lockfile", async () => {
    const root = project(
      { "package.json": JSON.stringify({ workspaces: ["apps/*"] }), "bun.lock": "" },
      {},
      { ...VITE, packageManager: "bun@1.3.1" },
    );
    await run(root);
    expect(written(root).installCommand).toBe("bunx bun@1.3.1 install --frozen-lockfile");
  });

  it("warns about a monorepo only for a dependency on a local package", async () => {
    const files = {
      "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
      "packages/ui/package.json": JSON.stringify({ name: "ui" }),
    };
    expect((await run(project(files))).err).not.toContain("local dependencies");
    const uses = project(files, {}, { ...VITE, dependencies: { ui: "*" } });
    expect((await run(uses)).err).toContain("local dependencies: ui");
  });

  it("suggests only an export that accepts the resource", async () => {
    const server = await run(project({}, { appType: "backend" }));
    expect(server.err).toContain("flisk export render");
    const edge = project({}, { appType: "backend" }, { devDependencies: { wrangler: "^4" } });
    const worker = await run(edge);
    expect(worker.err).toContain("flisk export wrangler");
    expect(worker.err).not.toContain("flisk export render");
    const library = await run(project({}, { appType: "library" }));
    expect(library.err).not.toMatch(/flisk export (render|wrangler)/);
  });

  it("says to copy the file when --out is not the Root Directory", async () => {
    const root = project();
    expect((await run(root, "--out", "elsewhere")).err).toContain("copy this file there");
    expect((await run(root, "--out", "apps/web")).err).not.toContain("copy this file there");
  });

  it.each([[[]], [["--force"]]])("never writes through a symlink %o", async (flags) => {
    const root = project({ "target.json": "{}" });
    const link = path.join(root, "apps/web/vercel.json");
    for (const target of ["target.json", "missing.json"]) {
      fs.rmSync(link, { force: true });
      fs.symlinkSync(path.join(root, target), link);
      const result = await run(root, ...flags);
      expect(result.code).toBe(1);
      expect(result.err).toContain("symbolic link");
    }
    expect(fs.readFileSync(path.join(root, "target.json"), "utf-8")).toBe("{}");
    expect(fs.existsSync(path.join(root, "missing.json"))).toBe(false);
  });
});
