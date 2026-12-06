import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import { expect, it } from "vitest";
import { main } from "../main.js";

it.skipIf(process.platform !== "win32")(
  "keeps Compose paths usable across Windows drives",
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "flisk export ")));
    try {
      const service = join(dir, "services", "shop", "web");
      mkdirSync(join(service, "content"), { recursive: true });
      writeFileSync(join(service, "Dockerfile"), "FROM scratch\n");
      writeFileSync(
        join(service, "service.json"),
        JSON.stringify({
          schemaVersion: 1,
          appName: "web",
          appType: "bring-your-own",
          stack: "shop",
          dockerfile: "Dockerfile",
          volumes: [{ source: "./content", target: "/web/content" }],
        }),
      );

      const otherDrive = parse(dir).root.toUpperCase().startsWith("Z:") ? "Y:" : "Z:";
      async function dryRun(outDir: string) {
        let out = "";
        let err = "";
        const code = await main(["compose", dir, "--out", outDir, "--dry-run"], {
          cwd: dir,
          out: (fragment) => (out += fragment),
          err: (fragment) => (err += fragment),
        });
        expect(code, err).toBe(0);
        return out;
      }

      const crossVolume = await dryRun(otherDrive + "\\flisk-export-test");
      const absolute = service.split(sep).join("/");
      expect(crossVolume).toContain(`context: ${JSON.stringify(absolute)}`);
      expect(crossVolume).toContain(JSON.stringify(absolute + "/content:/web/content"));

      const sameVolume = await dryRun(join(dir, "out"));
      expect(sameVolume).toContain('context: "../services/shop/web"');
      expect(sameVolume).toContain('"../services/shop/web/content:/web/content"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
