import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { Resource } from "../discover.js";
import { buildRenderBlueprint, buildWranglerToml, deployName } from "../generate.js";
import { main } from "../main.js";

const SECRET = "sk_live_do-not-write-me-0123456789";

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

function backendServiceFiles(
  rel: string,
  port: number,
  pkg: Record<string, unknown>,
  extra: Record<string, string> = {},
): Record<string, string> {
  const name = path.basename(rel);
  const files: Record<string, string> = {
    [`${rel}/service.json`]: service({ appName: name, appType: "backend", port }),
    [`${rel}/package.json`]: JSON.stringify(pkg),
  };
  for (const [file, content] of Object.entries(extra)) files[`${rel}/${file}`] = content;
  return files;
}

function expectRenderBlock(
  output: string,
  opts: {
    name: string;
    rootDir: string;
    buildCommand: string;
    startCommand: string;
    bunVersion?: string;
    port?: number;
  },
): void {
  const lines = [
    `    name: "${opts.name}"`,
    "    runtime: node",
    `    rootDir: "${opts.rootDir}"`,
    `    buildCommand: "${opts.buildCommand}"`,
    `    startCommand: "${opts.startCommand}"`,
  ];
  if (opts.bunVersion !== undefined || opts.port !== undefined) {
    lines.push("    envVars:");
    if (opts.bunVersion !== undefined) {
      lines.push("      - key: BUN_VERSION", `        value: "${opts.bunVersion}"`);
    }
    if (opts.port !== undefined) {
      lines.push("      - key: PORT", `        value: "${opts.port}"`);
    }
  }
  expect(output).toContain(lines.join("\n"));
}

function service(config: Record<string, unknown>): string {
  return JSON.stringify(config);
}

/** A Flisk project with a Docker backend, a Node agent, a Worker and a library, every one carrying a secret. */
function exportProject(root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-"))): string {
  writeFiles(root, {
    ".flisk/project.json": "{}",
    "services/api/gateway/service.json": service({
      appName: "gateway",
      appType: "backend",
      port: 3100,
      healthCheckPath: "/ready",
      env: { STRIPE_KEY: SECRET, DATABASE_URL: `postgres://u:${SECRET}@db/app` },
    }),
    "services/api/gateway/Dockerfile": "FROM node:22\n",
    "services/api/helper/service.json": service({
      appName: "helper",
      appType: "agent",
      port: 4801,
      env: { OPENAI_API_KEY: SECRET },
    }),
    "services/api/helper/package.json": JSON.stringify({
      scripts: { build: "tsc", start: "node index.js" },
    }),
    "services/api/edge/service.json": service({
      appName: "edge",
      appType: "mcp",
      env: { API_TOKEN: SECRET },
    }),
    "services/api/edge/package.json": JSON.stringify({
      main: "./src/worker.ts",
      scripts: { start: "node worker.js" },
      devDependencies: { wrangler: "^4.0.0" },
    }),
    "services/api/edge/src/worker.ts": "export default {};\n",
    "services/api/shared/service.json": service({
      appName: "shared",
      appType: "library",
      env: { LIB_SECRET: SECRET },
    }),
  });
  return root;
}

/**
 * The next-postgres shape from flisk#5371: a frontend and a backend that serves HTTP, plus the database and the
 * migrator the API waits on, none of which a Render web service can be.
 */
function postgresProject(
  root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-pg-")),
): string {
  writeFiles(root, {
    ".flisk/project.json": "{}",
    "services/app/web/service.json": service({ appName: "web", appType: "frontend" }),
    "services/app/web/package.json": JSON.stringify({
      scripts: { build: "vite build", start: "vite preview" },
    }),
    "services/app/api/service.json": service({
      appName: "api",
      appType: "backend",
      port: 4000,
      dependsOn: ["api-migrator"],
    }),
    "services/app/api/package.json": JSON.stringify({
      scripts: { start: "node dist/index.js" },
    }),
    "services/app/api-migrator/service.json": service({
      appName: "api-migrator",
      appType: "migrator",
      dependsOn: ["postgres"],
    }),
    "services/app/db/service.json": service({
      appName: "db",
      appType: "database",
      framework: "postgres",
    }),
  });
  return root;
}

interface Run {
  status: number;
  stdout: string;
  stderr: string;
}

async function run(args: string[], cwd: string): Promise<Run> {
  let stdout = "";
  let stderr = "";
  const status = await main(args, {
    cwd,
    out: (text) => {
      stdout += text;
    },
    err: (text) => {
      stderr += text;
    },
  });
  return { status, stdout, stderr };
}

function listTree(root: string): string[] {
  return (fs.readdirSync(root, { recursive: true }) as string[]).map(String).sort();
}

function resource(root: string, rel: string, config: Record<string, unknown>): Resource {
  const dir = path.join(root, rel);
  fs.mkdirSync(dir, { recursive: true });
  return {
    name: String(config.appName),
    path: dir,
    type: typeof config.appType === "string" ? config.appType : undefined,
    config,
  };
}

describe("flisk-export render", () => {
  it("writes a Render Blueprint with docker and node web services, PORT set from service.json", async () => {
    const root = exportProject();
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Nothing was deployed");

    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expect(yaml).toContain(
      [
        "services:",
        "  - type: web",
        '    name: "edge"',
        "    runtime: node",
        '    rootDir: "services/api/edge"',
        '    buildCommand: "npm install"',
        '    startCommand: "npm start"',
        "    envVars:",
        "      - key: API_TOKEN",
        "        sync: false",
        "  - type: web",
        '    name: "gateway"',
        "    runtime: docker",
        '    dockerfilePath: "./services/api/gateway/Dockerfile"',
        '    dockerContext: "./services/api/gateway"',
        '    healthCheckPath: "/ready"',
        "    envVars:",
        "      - key: PORT",
        '        value: "3100"',
        "      - key: DATABASE_URL",
        "        sync: false",
        "      - key: STRIPE_KEY",
        "        sync: false",
        "  - type: web",
        '    name: "helper"',
        "    runtime: node",
        '    rootDir: "services/api/helper"',
        '    buildCommand: "npm install && npm run build"',
        '    startCommand: "npm start"',
        "    envVars:",
        "      - key: PORT",
        '        value: "4801"',
      ].join("\n"),
    );
    expect(yaml).not.toContain("shared");
    expect(yaml).not.toContain(SECRET);
  });

  it("exports required secret names to Render without copying values or duplicating env vars", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-secrets-"));
    try {
      writeFiles(root, {
        ".flisk/project.json": "{}",
        "services/a/service.json": service({
          appName: "a",
          appType: "backend",
          port: 4201,
          env: { ALREADY_PRESENT: SECRET },
          secrets: {
            required: ["MISSING_EXPORT_SECRET", "ALREADY_PRESENT", "PORT", "BAD-NAME", 123],
            optional: ["OPTIONAL_EXPORT_SECRET"],
          },
        }),
        "services/a/Dockerfile": "FROM node:22\n",
        ".env": `MISSING_EXPORT_SECRET=${SECRET}\n`,
      });
      const result = await run(["render", "--dry-run"], root);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('      - key: PORT\n        value: "4201"');
      expect(result.stdout).toContain("      - key: MISSING_EXPORT_SECRET\n        sync: false");
      expect(result.stdout).toContain("      - key: ALREADY_PRESENT\n        sync: false");
      expect(result.stdout.match(/- key: ALREADY_PRESENT\b/g)).toHaveLength(1);
      expect(result.stdout.match(/- key: PORT\b/g)).toHaveLength(1);
      expect(result.stdout).not.toContain("OPTIONAL_EXPORT_SECRET");
      expect(result.stdout).not.toContain("BAD-NAME");
      expect(result.stdout).not.toContain(SECRET);
      expect(fs.existsSync(path.join(root, "render.yaml"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["without", [], ["apple_KEY", "Mango_KEY", "zebra_KEY"]],
    ["with", ["postgres"], ["apple_KEY", "DATABASE_URL", "Mango_KEY", "zebra_KEY"]],
  ])("orders mixed-case env names the same way %s DATABASE_URL", async (_, dependsOn, expected) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-order-"));
    try {
      writeFiles(root, {
        ".flisk/project.json": "{}",
        "services/a/service.json": service({
          appName: "a",
          appType: "backend",
          dependsOn,
          env: { zebra_KEY: "1", apple_KEY: "2" },
          secrets: { required: ["Mango_KEY"] },
        }),
        "services/a/Dockerfile": "FROM node:22\n",
      });
      const result = await run(["render", "--dry-run"], root);
      expect(result.status).toBe(0);
      const keys = [...result.stdout.matchAll(/- key: (\w+)/g)].map((match) => match[1]);
      expect(keys).toEqual(expected);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("renders an image-only resource as runtime: image with no build paths", async () => {
    const root = exportProject();
    writeFiles(root, {
      "services/api/proxy/service.json": service({
        appName: "proxy",
        appType: "bring-your-own",
        image: "nginx:1.27",
        port: 8080,
        healthCheckPath: "/healthz",
      }),
    });
    const result = await run(["render", "--resource", "proxy", "--dry-run"], root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      [
        '    name: "proxy"',
        "    runtime: image",
        "    image:",
        '      url: "nginx:1.27"',
        '    healthCheckPath: "/healthz"',
        "    envVars:",
        "      - key: PORT",
        '        value: "8080"',
      ].join("\n"),
    );
    expect(result.stdout).not.toContain("dockerfilePath");
    expect(result.stdout).not.toContain("dockerContext");
    expect(result.stdout).not.toContain("rootDir");
    expect(result.stdout).not.toContain("buildCommand");
  });

  it("exports a database, a broker and a service without a public route as private services", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-private-"));
    const image = (appName: string, config: Record<string, unknown>) =>
      service({ appName, appType: "bring-your-own", ...config });
    writeFiles(root, {
      ".flisk/project.json": "{}",
      // From `flisk import` of a Compose file with redis:7.
      "s/cache/service.json": image("cache", {
        image: "redis:7",
        port: 6379,
        exposeViaProxy: false,
      }),
      "s/pg/service.json": image("pg", {
        image: "registry.example.com:5000/library/postgres:18-alpine",
        params: { POSTGRES_PASSWORD: SECRET },
        volumes: [{ source: "pg-data", target: "/var/lib/postgresql" }],
      }),
      "s/hidden/service.json": image("hidden", {
        image: "nginx",
        exposeViaProxy: false,
        healthCheckPath: "/up",
      }),
      "s/ui/service.json": image("ui", { image: "nginx", healthCheck: { path: "/ok" } }),
      "s/plain/service.json": image("plain", { image: "nginx" }),
    });
    const result = await run(["render", "--dry-run"], root);
    expect(result.status).toBe(0);
    const types = Object.fromEntries(
      [...result.stdout.matchAll(/- type: (\w+)\n {4}name: "([^"]+)"/g)].map((m) => [m[2], m[1]]),
    );
    expect(types).toEqual({
      cache: "pserv",
      pg: "pserv",
      hidden: "pserv",
      ui: "web",
      plain: "web",
    });
    // Only a path that service.json names, and only on a web service.
    expect(result.stdout.match(/healthCheckPath: .*/g)).toEqual(['healthCheckPath: "/ok"']);
    expect(result.stdout).toContain("- key: POSTGRES_PASSWORD\n        sync: false");
    expect(result.stdout + result.stderr).not.toContain(SECRET);
    expect(result.stderr).toContain("pg: its volumes are not in render.yaml");
  });

  it("refuses an image reference that still has Compose variables", async () => {
    const root = exportProject();
    writeFiles(root, {
      "services/api/db/service.json": service({
        appName: "db",
        appType: "bring-your-own",
        image: "postgres:${VERSION:-18}",
      }),
    });
    const result = await run(["render", "--resource", "db", "--dry-run"], root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("variables");
    expect(result.stderr).toContain("VERSION");
  });

  it("writes paths relative to the git repository root when the project is in a subfolder", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-repo-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const root = exportProject(path.join(repo, "apps", "shop"));
    fs.mkdirSync(root, { recursive: true });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    const yaml = fs.readFileSync(path.join(repo, "render.yaml"), "utf-8");
    expect(yaml).toContain('dockerfilePath: "./apps/shop/services/api/gateway/Dockerfile"');
    expect(yaml).toContain('dockerContext: "./apps/shop/services/api/gateway"');
    expect(yaml).toContain('rootDir: "apps/shop/services/api/edge"');
    expect(fs.existsSync(path.join(root, "render.yaml"))).toBe(false);
  });

  it("exports the build context and Dockerfile of an imported Compose service", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      "services/app/api/service.json": service({
        appName: "api",
        appType: "bring-your-own",
        buildContext: "../../../app",
        dockerfile: "docker/api.Dockerfile",
      }),
      "app/docker/api.Dockerfile": "FROM node:22\nCOPY package.json .\n",
      "app/package.json": "{}",
    });

    const result = await run(["render", "--resource", "api", "--dry-run"], root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("runtime: docker");
    expect(result.stdout).toContain('dockerfilePath: "./app/docker/api.Dockerfile"');
    expect(result.stdout).toContain('dockerContext: "./app"');
  });

  it("exports one resource into --out", async () => {
    const root = exportProject();
    const out = path.join(root, "deploy");
    const result = await run(["render", "--resource", "gateway", "--out", out], root);
    expect(result.status).toBe(0);
    const yaml = fs.readFileSync(path.join(out, "render.yaml"), "utf-8");
    expect(yaml).toContain('name: "gateway"');
    expect(yaml).not.toContain('name: "helper"');
    expect(fs.existsSync(path.join(root, "render.yaml"))).toBe(false);
  });

  it("prints the Blueprint, never a secret, and writes nothing with --dry-run", async () => {
    const root = exportProject();
    const before = listTree(root);
    const result = await run(["render", "--dry-run"], root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Dry run - would write render.yaml");
    expect(result.stdout).toContain("runtime: docker");
    expect(result.stdout + result.stderr).not.toContain(SECRET);
    expect(listTree(root)).toEqual(before);
  });

  it.each([false, true])(
    "honors absolute (case %s) and relative Render output paths",
    async (absolute) => {
      const root = exportProject();
      const out = absolute ? path.join(fs.realpathSync(root), "deploy") : "deploy";
      const file = path.join(out, "render.yaml");
      const args = ["render", "--resource", "gateway", "--out", out];
      const dryRun = await run([...args, "--dry-run"], root);
      expect(dryRun.status).toBe(0);
      expect(dryRun.stdout).toContain(`Dry run - would write ${file} (`);
      expect(fs.existsSync(path.join(root, "deploy"))).toBe(false);

      const written = await run(args, root);
      expect(written.status).toBe(0);
      expect(written.stdout).toContain(`Wrote ${file}.`);
      expect(fs.existsSync(path.join(root, "deploy", "render.yaml"))).toBe(true);
    },
  );

  it("refuses to replace an existing render.yaml unless --force", async () => {
    const root = exportProject();
    const file = path.join(root, "render.yaml");
    fs.writeFileSync(file, "# mine\n");
    const refused = await run(["render"], root);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("already exists");
    expect(fs.readFileSync(file, "utf-8")).toBe("# mine\n");
    const forced = await run(["render", "--force"], root);
    expect(forced.status).toBe(0);
    expect(fs.readFileSync(file, "utf-8")).toContain("services:");
  });

  it("leaves an identical render.yaml alone and exits 0 on a re-run", async () => {
    const root = exportProject();
    expect((await run(["render"], root)).status).toBe(0);
    const file = path.join(root, "render.yaml");
    const written = fs.readFileSync(file, "utf-8");
    const again = await run(["render"], root);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("already up to date");
    expect(fs.readFileSync(file, "utf-8")).toBe(written);
  });

  it("refuses a resource that does not serve HTTP", async () => {
    const root = exportProject();
    const result = await run(["render", "--resource", "shared"], root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not serve HTTP");
  });

  it("treats a resource with no appType the same way with and without --resource", async () => {
    const root = exportProject();
    writeFiles(root, {
      "services/api/untyped/service.json": service({ appName: "untyped" }),
      "services/api/untyped/Dockerfile": "FROM node:22\n",
    });
    const all = await run(["render", "--dry-run"], root);
    expect(all.status).toBe(0);
    expect(all.stdout).not.toContain("untyped");
    const one = await run(["render", "--resource", "untyped", "--dry-run"], root);
    expect(one.status).toBe(1);
    expect(one.stderr).toContain("no appType");
  });

  it("refuses two resources that become the same service name", async () => {
    const root = exportProject();
    writeFiles(root, {
      "services/api/a/service.json": service({ appName: "api_v1", appType: "backend" }),
      "services/api/a/Dockerfile": "FROM node:22\n",
      "services/api/b/service.json": service({ appName: "api-v1", appType: "backend" }),
      "services/api/b/Dockerfile": "FROM node:22\n",
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('both become the service name "api-v1"');
    expect(result.stderr).toContain('"api_v1"');
    expect(fs.existsSync(path.join(root, "render.yaml"))).toBe(false);
  });

  it("warns about env names it leaves out", async () => {
    const root = exportProject();
    writeFiles(root, {
      "services/api/odd/service.json": service({
        appName: "odd",
        appType: "backend",
        env: { "MY-KEY": SECRET, GOOD: SECRET },
      }),
      "services/api/odd/Dockerfile": "FROM node:22\n",
    });
    const result = await run(["render", "--resource", "odd", "--dry-run"], root);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("odd: env names left out");
    expect(result.stderr).toContain("MY-KEY");
    expect(result.stdout).toContain("- key: GOOD");
    expect(result.stdout + result.stderr).not.toContain(SECRET);
  });

  it("exports Bun backend with bun commands and BUN_VERSION env var", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-bun-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      "services/main/api/service.json": service({
        appName: "api",
        appType: "backend",
        port: 4000,
        healthCheckPath: "/health",
      }),
      "services/main/api/package.json": JSON.stringify({
        scripts: {
          build: "tsc",
          start: "bun run dist/index.js",
        },
      }),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expect(yaml).toContain(
      [
        "services:",
        "  - type: web",
        '    name: "api"',
        "    runtime: node",
        '    rootDir: "services/main/api"',
        '    buildCommand: "bun install && bun run build"',
        '    startCommand: "bun run start"',
        '    healthCheckPath: "/health"',
        "    envVars:",
        "      - key: BUN_VERSION",
        '        value: "1.3"',
        "      - key: PORT",
        '        value: "4000"',
      ].join("\n"),
    );
  });

  it("reads BUN_VERSION from packageManager or engines.bun when present", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-bun-ver-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      ...backendServiceFiles("services/pkgmgr", 4001, {
        packageManager: "bun@1.2.4",
        scripts: { start: "bun run src/index.ts" },
      }),
      ...backendServiceFiles("services/engine", 4002, {
        engines: { bun: ">=1.1.0" },
        scripts: { start: "bun run src/index.ts" },
      }),
      ...backendServiceFiles(
        "services/locked",
        4003,
        { scripts: { start: "node server.js" } },
        { "bun.lock": "" },
      ),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expectRenderBlock(yaml, {
      name: "pkgmgr",
      rootDir: "services/pkgmgr",
      buildCommand: "bun install",
      startCommand: "bun run start",
      bunVersion: "1.2.4",
      port: 4001,
    });
    expectRenderBlock(yaml, {
      name: "engine",
      rootDir: "services/engine",
      buildCommand: "bun install",
      startCommand: "bun run start",
      bunVersion: "1.1.0",
      port: 4002,
    });
    expectRenderBlock(yaml, {
      name: "locked",
      rootDir: "services/locked",
      buildCommand: "bun install --frozen-lockfile",
      startCommand: "bun run start",
      bunVersion: "1.3",
      port: 4003,
    });
  });

  it("uses --frozen-lockfile for both bun.lock and bun.lockb with and without build scripts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-bun-locks-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      ...backendServiceFiles(
        "services/text-lock",
        4010,
        { scripts: { build: "tsc", start: "bun run dist/index.js" } },
        { "bun.lock": "" },
      ),
      ...backendServiceFiles(
        "services/bin-lock",
        4011,
        { scripts: { build: "tsc", start: "bun run dist/index.js" } },
        { "bun.lockb": "" },
      ),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expectRenderBlock(yaml, {
      name: "text-lock",
      rootDir: "services/text-lock",
      buildCommand: "bun install --frozen-lockfile && bun run build",
      startCommand: "bun run start",
    });
    expectRenderBlock(yaml, {
      name: "bin-lock",
      rootDir: "services/bin-lock",
      buildCommand: "bun install --frozen-lockfile && bun run build",
      startCommand: "bun run start",
    });
  });

  it("detects Bun across chained commands and build/start lifecycle hooks", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-bun-hooks-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      ...backendServiceFiles("services/chained", 4020, {
        scripts: {
          build: "tsc",
          start: "prisma migrate deploy && NODE_ENV=production bun run dist/index.js",
        },
      }),
      ...backendServiceFiles("services/prestart", 4021, {
        scripts: { prestart: "bun run src/migrate.ts", start: "node dist/index.js" },
      }),
      ...backendServiceFiles("services/buildhook", 4022, {
        scripts: {
          build: "tsc",
          postbuild: "dotenv -e .env -- bun run scripts/verify.ts",
          start: "node dist/index.js",
        },
      }),
      ...backendServiceFiles("services/indirect", 4023, {
        scripts: { serve: "bun run dist/index.js", start: "npm run serve" },
      }),
      ...backendServiceFiles("services/nested-hook", 4024, {
        scripts: {
          start: "npm run serve",
          preserve: "bun run migrate.ts",
          serve: "node server.js",
        },
      }),
      ...backendServiceFiles("services/cyclic-hook", 4025, {
        scripts: {
          start: "npm run serve",
          preserve: "npm run serve",
          postserve: "bun run cleanup.ts",
          serve: "node server.js",
        },
      }),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    for (const name of [
      "chained",
      "prestart",
      "buildhook",
      "indirect",
      "nested-hook",
      "cyclic-hook",
    ]) {
      expect(yaml).toContain(`    name: "${name}"`);
    }
    expect(yaml.match(/startCommand: "bun run start"/g)).toHaveLength(6);
    expect(yaml.match(/key: BUN_VERSION/g)).toHaveLength(6);
  });

  it("preserves explicit npm configurations and warns only when Bun is not provisioned", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-npm-warn-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      ...backendServiceFiles("services/npm-pkgmgr", 4030, {
        packageManager: "npm@10.9.0",
        scripts: { build: "tsc", start: "bun run dist/index.js" },
      }),
      ...backendServiceFiles(
        "services/npm-lock",
        4031,
        { scripts: { start: "prisma migrate deploy && bun run dist/index.js" } },
        { "package-lock.json": "{}" },
      ),
      ...backendServiceFiles(
        "services/npm-shrinkwrap",
        4032,
        { scripts: { start: "bun run dist/index.js" } },
        { "npm-shrinkwrap.json": "{}" },
      ),
      ...backendServiceFiles("services/npm-engines", 4033, {
        engines: { npm: ">=10.0.0" },
        scripts: { start: "bun run dist/index.js" },
      }),
      ...backendServiceFiles(
        "services/npm-with-bunlock",
        4034,
        { packageManager: "npm@10.9.0", scripts: { start: "bun run dist/index.js" } },
        { "bun.lock": "" },
      ),
      ...backendServiceFiles(
        "services/npm-with-bunver",
        4035,
        { packageManager: "npm@10.9.0", scripts: { start: "bun run dist/index.js" } },
        { ".bun-version": "1.3.0\n" },
      ),
      ...backendServiceFiles("services/deno-app", 4036, {
        scripts: { start: "deno run --allow-net src/main.ts" },
      }),
    });

    const dry = await run(["render", "--dry-run"], root);
    expect(dry.status).toBe(0);
    for (const [name, buildCommand] of [
      ["npm-pkgmgr", "npm install && npm run build"],
      ["npm-lock", "npm install"],
      ["npm-shrinkwrap", "npm install"],
      ["npm-engines", "npm install"],
      ["npm-with-bunlock", "npm install"],
      ["npm-with-bunver", "npm install"],
    ]) {
      expectRenderBlock(dry.stdout, {
        name,
        rootDir: `services/${name}`,
        buildCommand,
        startCommand: "npm start",
      });
    }
    expect(dry.stdout).not.toContain("BUN_VERSION");
    for (const name of ["npm-pkgmgr", "npm-lock", "npm-shrinkwrap", "npm-engines"]) {
      expect(dry.stderr).toContain(`Warning: ${name}: build/start scripts invoke "bun"`);
    }
    expect(dry.stderr).toContain('Warning: deno-app: build/start scripts invoke "deno"');
    expect(dry.stderr).not.toContain("npm-with-bunlock");
    expect(dry.stderr).not.toContain("npm-with-bunver");
  });

  it("avoids false positives on dev/test scripts, bundle flags, quoted args, command -v, and unexecuted prebuild", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-no-fp-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      ...backendServiceFiles("services/node-dev-bun", 4040, {
        scripts: {
          dev: "bun --watch src/index.ts",
          test: "bun test",
          prebuild: "echo ok",
          build: "esbuild src/index.ts --bundle --outfile=dist/bundle.js",
          start: 'echo "bun run start" && node dist/bundle.js',
        },
      }),
      ...backendServiceFiles("services/no-build-hook", 4041, {
        scripts: { prebuild: "bun run scripts/gen.ts", start: "node dist/index.js" },
      }),
      ...backendServiceFiles("services/command-lookup", 4042, {
        scripts: {
          start:
            "command -v bun >/dev/null || true; command -V bun >/dev/null || true; node dist/index.js",
        },
      }),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expect(yaml).toContain('buildCommand: "npm install && npm run build"');
    expect(yaml).toContain('buildCommand: "npm install"');
    expect(yaml).toContain('startCommand: "npm start"');
    expect(yaml).not.toContain("bun install");
    expect(yaml).not.toContain("bun run");
    expect(yaml).not.toContain("BUN_VERSION");
  });

  it("exports frontend without start script as static site with dist publish path", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-static-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      "apps/web/service.json": service({
        appName: "web",
        appType: "frontend",
        port: 5173,
        healthCheckPath: "/health",
        env: { VITE_API_URL: "https://api.example.com" },
      }),
      "apps/web/package.json": JSON.stringify({
        scripts: { build: "vite build" },
      }),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expect(yaml).toContain(
      [
        "services:",
        "  - type: web",
        '    name: "web"',
        "    runtime: static",
        '    rootDir: "apps/web"',
        '    buildCommand: "npm install && npm run build"',
        '    staticPublishPath: "dist"',
        "    envVars:",
        "      - key: VITE_API_URL",
        "        sync: false",
      ].join("\n"),
    );
    expect(yaml).not.toContain("healthCheckPath");
    expect(yaml).not.toContain("PORT");
  });

  it("warns once per dropped database or migrator and lists DATABASE_URL for the service that waits on it", async () => {
    const root = postgresProject();
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      "skipped api-migrator (migrator): run it as a preDeployCommand or a one-off job",
    );
    expect(result.stderr).toContain(
      "skipped db (database): add a Render Postgres (databases:) and set DATABASE_URL",
    );
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expect(yaml).toContain("- key: DATABASE_URL\n        sync: false");
    expect(yaml).not.toContain("api-migrator");
    expect(yaml).not.toContain("databases:");
    expect(yaml.match(/- key: DATABASE_URL/g)).toHaveLength(1);
  });

  it("keeps the skipped-resource warnings on stderr so dry-run stdout stays deploy YAML", async () => {
    const root = postgresProject();
    const result = await run(["render", "--dry-run"], root);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("skipped db (database)");
    expect(result.stderr).toContain("skipped api-migrator (migrator)");
    expect(result.stdout).not.toContain("skipped");
    expect(result.stdout).toContain("- key: DATABASE_URL");
  });

  it("does not infer DATABASE_URL for a service that depends only on another service", async () => {
    const root = postgresProject();
    writeFiles(root, {
      "services/app/calls-api/service.json": service({
        appName: "calls-api",
        appType: "backend",
        dependsOn: ["api"],
      }),
      "services/app/calls-api/package.json": JSON.stringify({
        scripts: { start: "node server.js" },
      }),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expect(yaml.match(/- key: DATABASE_URL/g)).toHaveLength(1);
  });

  it("lists DATABASE_URL for the database resource name, the shared postgres alias and object dependsOn", async () => {
    const root = postgresProject();
    writeFiles(root, {
      "services/app/direct/service.json": service({
        appName: "direct",
        appType: "backend",
        dependsOn: ["db"],
      }),
      "services/app/direct/package.json": JSON.stringify({
        scripts: { start: "node d.js" },
      }),
      "services/app/alias/service.json": service({
        appName: "alias",
        appType: "backend",
        dependsOn: ["postgres"],
      }),
      "services/app/alias/package.json": JSON.stringify({
        scripts: { start: "node a.js" },
      }),
      "services/app/healthy/service.json": service({
        appName: "healthy",
        appType: "backend",
        dependsOn: [{ name: "db", condition: "service_healthy" }],
      }),
      "services/app/healthy/package.json": JSON.stringify({
        scripts: { start: "node h.js" },
      }),
      "services/app/legacy/service.json": service({
        appName: "legacy",
        appType: "backend",
        dependencies: ["db"],
      }),
      "services/app/legacy/package.json": JSON.stringify({
        scripts: { start: "node l.js" },
      }),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expect(yaml.match(/- key: DATABASE_URL/g)).toHaveLength(5);
  });

  it("does not list DATABASE_URL twice when service.json env already declares it", async () => {
    const root = postgresProject();
    writeFiles(root, {
      "services/app/api/service.json": service({
        appName: "api",
        appType: "backend",
        port: 4000,
        dependsOn: ["api-migrator"],
        env: { DATABASE_URL: "postgres://elsewhere/app" },
      }),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(0);
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expect(yaml.match(/- key: DATABASE_URL/g)).toHaveLength(1);
    expect(yaml).not.toContain("postgres://elsewhere/app");
  });

  it("still lists DATABASE_URL under --resource, and --resource on a database names the manual step", async () => {
    const root = postgresProject();
    const one = await run(["render", "--resource", "api", "--dry-run"], root);
    expect(one.status).toBe(0);
    expect(one.stdout).toContain("- key: DATABASE_URL");
    expect(one.stderr).not.toContain("skipped db");
    const db = await run(["render", "--resource", "db"], root);
    expect(db.status).toBe(1);
    expect(db.stderr).toContain("does not serve HTTP");
    expect(db.stderr).toContain("Render Postgres");
  });

  it("says why a library or an untyped resource is skipped too", async () => {
    const root = exportProject();
    writeFiles(root, {
      "services/api/untyped/service.json": service({ appName: "untyped" }),
      "services/api/untyped/Dockerfile": "FROM node:22\n",
    });
    const result = await run(["render", "--dry-run"], root);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("skipped shared (library): it does not serve HTTP");
    expect(result.stderr).toContain("skipped untyped (no appType): set appType");
    expect(result.stdout).not.toContain("skipped");
  });

  it("throws ExportError when non-frontend service has no start script", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-nostart-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      "services/api/service.json": service({
        appName: "api",
        appType: "backend",
        port: 3000,
      }),
      "services/api/package.json": JSON.stringify({
        scripts: { build: "tsc" },
      }),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Resource "api" has no start script');
  });

  it("exports the renderable resources and names the skipped ones when one cannot be built (#585)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-partial-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      "services/api/service.json": service({
        appName: "api",
        appType: "backend",
        port: 3000,
      }),
      "services/api/package.json": JSON.stringify({
        scripts: { start: "node index.js" },
      }),
      "services/proxy/service.json": service({
        appName: "proxy",
        appType: "bring-your-own",
      }),
    });
    const dry = await run(["render", "--dry-run"], root);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('name: "api"');
    expect(dry.stdout).not.toContain('name: "proxy"');
    expect(dry.stderr).toContain("skipped proxy");
    expect(dry.stderr).toContain(
      'Resource "proxy" has neither a Dockerfile, a package.json nor an image',
    );

    const written = await run(["render"], root);
    expect(written.status).toBe(0);
    const yaml = fs.readFileSync(path.join(root, "render.yaml"), "utf-8");
    expect(yaml).toContain('name: "api"');
    expect(yaml).not.toContain('name: "proxy"');

    const single = await run(["render", "--resource", "proxy"], root);
    expect(single.status).toBe(1);
    expect(single.stderr).toContain(
      'Resource "proxy" has neither a Dockerfile, a package.json nor an image',
    );
  });

  it("still fails when no resource can be built (#585)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-none-"));
    writeFiles(root, {
      ".flisk/project.json": "{}",
      "services/api/service.json": service({
        appName: "api",
        appType: "backend",
        port: 3000,
      }),
      "services/api/package.json": JSON.stringify({
        scripts: { build: "tsc" },
      }),
      "services/proxy/service.json": service({
        appName: "proxy",
        appType: "bring-your-own",
      }),
    });
    const result = await run(["render"], root);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/has no start script|has neither a Dockerfile/);
    expect(fs.existsSync(path.join(root, "render.yaml"))).toBe(false);
  });
});

describe("flisk-export wrangler", () => {
  it("writes wrangler.toml next to the resource with a custom-domain route", async () => {
    const root = exportProject();
    const result = await run(
      ["wrangler", "--resource", "edge", "--route", "mcp.example.com"],
      root,
    );
    expect(result.status).toBe(0);
    const toml = fs.readFileSync(path.join(root, "services/api/edge/wrangler.toml"), "utf-8");
    expect(toml).toContain('name = "edge"\nmain = "src/worker.ts"\n');
    expect(toml).toMatch(/^compatibility_date = "\d{4}-\d{2}-\d{2}"$/m);
    expect(toml).toContain('routes = [{ pattern = "mcp.example.com", custom_domain = true }]');
    expect(toml).toContain("#   API_TOKEN");
    expect(toml).not.toContain(SECRET);
  });

  it("writes no routes without --route, and main is relative to --out", async () => {
    const root = exportProject();
    const out = path.join(root, "workers", "edge");
    const result = await run(["wrangler", "--resource", "edge", "--out", out], root);
    expect(result.status).toBe(0);
    const toml = fs.readFileSync(path.join(out, "wrangler.toml"), "utf-8");
    expect(toml).toContain('main = "../../services/api/edge/src/worker.ts"');
    expect(toml).not.toContain("routes");
  });

  it("prints the file, never a secret, and writes nothing with --dry-run", async () => {
    const root = exportProject();
    const before = listTree(root);
    const result = await run(["wrangler", "--resource", "edge", "--dry-run"], root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('name = "edge"');
    expect(result.stdout + result.stderr).not.toContain(SECRET);
    expect(listTree(root)).toEqual(before);
  });

  it("refuses to replace an existing wrangler.toml unless --force", async () => {
    const root = exportProject();
    const file = path.join(root, "services/api/edge/wrangler.toml");
    fs.writeFileSync(file, "# mine\n");
    expect((await run(["wrangler", "--resource", "edge"], root)).status).toBe(1);
    expect(fs.readFileSync(file, "utf-8")).toBe("# mine\n");
    expect((await run(["wrangler", "--resource", "edge", "--force"], root)).status).toBe(0);
    expect(fs.readFileSync(file, "utf-8")).toContain('name = "edge"');
  });

  it("leaves an identical wrangler.toml alone and exits 0 on a re-run", async () => {
    const root = exportProject();
    expect((await run(["wrangler", "--resource", "edge"], root)).status).toBe(0);
    const file = path.join(root, "services/api/edge/wrangler.toml");
    const written = fs.readFileSync(file, "utf-8");
    const again = await run(["wrangler", "--resource", "edge"], root);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("already up to date");
    expect(fs.readFileSync(file, "utf-8")).toBe(written);
  });

  it("rejects a --route that is a URL or a wildcard", async () => {
    const root = exportProject();
    const url = await run(
      ["wrangler", "--resource", "edge", "--route", "https://x.example.com/a"],
      root,
    );
    expect(url.status).toBe(1);
    expect(url.stderr).toContain("--route must be a host name");
    const wildcard = await run(
      ["wrangler", "--resource", "edge", "--route", "*.example.com"],
      root,
    );
    expect(wildcard.status).toBe(1);
    expect(wildcard.stderr).toContain("do not accept a wildcard");
    expect(fs.existsSync(path.join(root, "services/api/edge/wrangler.toml"))).toBe(false);
  });

  it("refuses a Docker or non-Worker resource unless --allow-non-worker", async () => {
    const root = exportProject();
    writeFiles(root, { "services/api/gateway/src/index.js": "export default {};\n" });
    const docker = await run(["wrangler", "--resource", "gateway", "--dry-run"], root);
    expect(docker.status).toBe(1);
    expect(docker.stderr).toContain("has a Dockerfile");

    writeFiles(root, {
      "services/api/helper/package.json": JSON.stringify({ dependencies: { express: "^5" } }),
      "services/api/helper/index.js": "export default {};\n",
    });
    const express = await run(["wrangler", "--resource", "helper", "--dry-run"], root);
    expect(express.status).toBe(1);
    expect(express.stderr).toContain("does not look like a Cloudflare Worker");

    const allowed = await run(
      ["wrangler", "--resource", "helper", "--allow-non-worker", "--dry-run"],
      root,
    );
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toContain('main = "index.js"');
  });

  it("reports an unknown resource", async () => {
    const root = exportProject();
    const result = await run(["wrangler", "--resource", "nope"], root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("nope");
  });
});

describe("builders", () => {
  it("never copy a secret value, whatever the env names are", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-b-"));
    const gateway = resource(root, "gateway", {
      appName: "gateway",
      appType: "backend",
      env: { GOOD_NAME: SECRET, "bad name": SECRET, "x\ny": SECRET },
    });
    fs.writeFileSync(path.join(gateway.path, "Dockerfile"), "FROM node:22\n");
    const yaml = buildRenderBlueprint(root, [gateway]);
    expect(yaml).not.toContain(SECRET);
    expect(yaml).toContain("- key: GOOD_NAME");
    expect(yaml).not.toContain("bad name");

    const worker = resource(root, "worker", {
      appName: "worker",
      appType: "backend",
      env: { GOOD_NAME: SECRET },
    });
    fs.writeFileSync(path.join(worker.path, "index.js"), "export default {};\n");
    fs.writeFileSync(
      path.join(worker.path, "package.json"),
      JSON.stringify({ dependencies: { hono: "^4" } }),
    );
    const toml = buildWranglerToml(worker, worker.path, { now: new Date("2026-10-01T12:00:00Z") });
    expect(toml).not.toContain(SECRET);
    expect(toml).toContain('compatibility_date = "2026-10-01"');
    expect(toml).toContain('main = "index.js"');
  });

  it("does not list PORT twice when service.json env also names it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flisk-export-p-"));
    const api = resource(root, "api", {
      appName: "api",
      appType: "backend",
      port: 3000,
      env: { PORT: "3000" },
    });
    fs.writeFileSync(path.join(api.path, "Dockerfile"), "FROM node:22\n");
    const yaml = buildRenderBlueprint(root, [api]);
    expect(yaml.match(/key: PORT/g)).toHaveLength(1);
    expect(yaml).toContain('value: "3000"');
  });

  it("turns a resource name into one Render and Cloudflare accept", () => {
    expect(deployName("My_API.v2")).toBe("my-api-v2");
    expect(deployName("___")).toBe("service");
    const repeated = `a${"-".repeat(10000)}b`;
    expect(deployName(repeated)).toBe(repeated);
  });
});
