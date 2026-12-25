/**
 * Builds the text of a Render Blueprint (render.yaml), a Cloudflare Workers config (wrangler.toml) and a Vercel
 * project config (vercel.json) from Flisk service.json files.
 *
 * These functions only return text. Nothing here deploys, creates DNS records or calls a cloud API, and no
 * environment value is ever copied, only the names (Render asks for each value itself because of `sync: false`).
 * The one value written is the service port, which is not a secret.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Resource } from "./discover.js";
import { ExportError } from "./errors.js";

/** The resource types that serve HTTP, which is what a Render web service and a Worker are. */
export const EXPORTABLE_TYPES: readonly string[] = [
  "backend",
  "frontend",
  "agent",
  "mcp",
  "bring-your-own",
];

/**
 * The appTypes that hold data and never serve HTTP, so they are left out of a Blueprint. A service that names one
 * in dependsOn still reads its connection string from the environment, which is why the Blueprint lists
 * DATABASE_URL for it.
 */
const DATA_RESOURCE_TYPES: readonly string[] = ["database", "migrator"];

/**
 * The dependsOn names that mean the shared platform Postgres even when the project declares no `database`
 * resource, the same names the Flisk CLI accepts in shared-platform-postgres.ts.
 */
const SHARED_POSTGRES_NAMES: readonly string[] = ["postgres", "database-management"];

/** The manual step a skipped appType needs on Render, when Render has a place for it at all. */
const SKIPPED_TYPE_ADVICE: Record<string, string> = {
  database: "add a Render Postgres (databases:) and set DATABASE_URL on the services that read it",
  migrator: "run it as a preDeployCommand or a one-off job",
  worker: "add it as a Render background worker (type: worker)",
};

/** Images and Flisk frameworks that are a database, cache or message broker: they answer their own protocol, not HTTP. */
const DATA_SERVERS: ReadonlySet<string> = new Set([
  "cassandra",
  "clickhouse",
  "clickhouse-server",
  "kafka",
  "mariadb",
  "memcached",
  "mongo",
  "mongodb",
  "mysql",
  "nats",
  "pgvector",
  "postgis",
  "postgres",
  "postgresql",
  "rabbitmq",
  "redis",
  "timescaledb",
  "valkey",
]);

/** Candidate Worker entry points, relative to the resource directory, tried in order when package.json has no main. */
export const WORKER_ENTRY_CANDIDATES: readonly string[] = [
  "src/index.ts",
  "src/index.js",
  "src/worker.ts",
  "src/worker.js",
  "index.ts",
  "index.js",
];

/** A package.json dependency that marks a resource as written for Cloudflare Workers. */
export const WORKER_DEPENDENCIES: readonly string[] = [
  "wrangler",
  "@cloudflare/workers-types",
  "hono",
];

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// No wildcard: Cloudflare Custom Domains (custom_domain = true) do not accept one.
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** A name Render and Cloudflare both accept: lowercase letters, digits and dashes. */
export function deployName(name: string): string {
  const dashed = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  let start = 0;
  while (start < dashed.length && dashed[start] === "-") start++;
  let end = dashed.length;
  while (end > start && dashed[end - 1] === "-") end--;
  return dashed.slice(start, end) || "service";
}

/** The non-secret settings in service.json `params`, or `envVars`, its older name (as the Flisk CLI reads them). */
export function paramsOf(config: Record<string, unknown>): Record<string, unknown> {
  return record("params" in config ? config.params : config.envVars);
}

function envKeys(resource: Resource): string[] {
  return [
    ...new Set([
      ...Object.keys(paramsOf(resource.config)),
      ...Object.keys(record(resource.config.env)),
    ]),
  ];
}

/** The environment variable names a service declares in service.json `env` and `params`. Values are never read out. */
export function envVarNames(resource: Resource): string[] {
  return envKeys(resource)
    .filter((name) => ENV_NAME.test(name))
    .sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
}

/** Required environment-variable secrets from service.json, never their values. */
function requiredSecretNames(resource: Resource): string[] {
  const required = record(resource.config.secrets).required;
  return (Array.isArray(required) ? required : []).filter(
    (name): name is string => typeof name === "string" && ENV_NAME.test(name),
  );
}

/** The env names that are not valid variable names and so are left out of the export (the CLI warns about them). */
export function skippedEnvNames(resource: Resource): string[] {
  return envKeys(resource)
    .filter((name) => !ENV_NAME.test(name))
    .sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
}

/** The name of one dependsOn entry: the string itself, or `name` of a `{ name, condition }` object. */
function dependsOnEntryName(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const name = (entry as { name?: unknown }).name;
    if (typeof name === "string" && name !== "") return name;
  }
  return null;
}

/** Every dependency name a service declares: `dependsOn`, plus the deprecated `dependencies` spelling. */
export function dependsOnNames(config: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const key of ["dependsOn", "dependencies"] as const) {
    const value = config[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      const name = dependsOnEntryName(entry);
      if (name !== null) names.push(name);
    }
  }
  return [...new Set(names)];
}

/** The names of the project's data resources, which a service can name in dependsOn. */
export function dataResourceNames(resources: readonly Resource[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const resource of resources) {
    if (resource.type !== undefined && DATA_RESOURCE_TYPES.includes(resource.type)) {
      names.add(resource.name);
    }
  }
  return names;
}

/**
 * True when the service names a data resource or the shared Postgres in dependsOn, which is when the Flisk runtime
 * hands it DATABASE_URL. The Blueprint lists the name so Render asks for the value; nothing here derives a URL.
 */
export function readsDatabaseUrl(resource: Resource, dataNames: ReadonlySet<string>): boolean {
  return dependsOnNames(resource.config).some(
    (name) => dataNames.has(name) || SHARED_POSTGRES_NAMES.includes(name),
  );
}

/**
 * What to tell the user about a resource the export leaves out: the step still needed on Render, or why there is
 * none. A resource with no appType is told to set one first.
 */
export function skippedResourceAdvice(resource: Resource): string {
  if (resource.type === undefined) {
    return "set appType in its service.json; only resources that serve HTTP are exported";
  }
  return SKIPPED_TYPE_ADVICE[resource.type] ?? "it does not serve HTTP, so it is not exported";
}

/** The port service.json declares, or undefined. */
export function servicePort(resource: Resource): number | undefined {
  const port = resource.config.port;
  const value = typeof port === "string" ? Number(port) : port;
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 65536
    ? value
    : undefined;
}

/** A string quoted the way both YAML and TOML read it (a JSON string is a valid double-quoted scalar in each). */
function quote(value: string): string {
  return JSON.stringify(value);
}

export function relPath(from: string, to: string): string {
  return relative(from, to).split(sep).join("/");
}

/** A repository-relative path written with forward slashes and a leading `./`. */
function repoPath(repoRoot: string, absolute: string): string {
  const rel = relPath(repoRoot, absolute);
  return rel ? `./${rel}` : ".";
}

export interface PackageJson {
  main?: string;
  packageManager?: string;
  engines?: Record<string, unknown>;
  scripts: Record<string, unknown>;
  dependencies: Record<string, unknown>;
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function readPackageJson(dir: string): PackageJson | null {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const pkg = parsed as Record<string, unknown>;
  return {
    main: typeof pkg.main === "string" && pkg.main ? pkg.main : undefined,
    packageManager: typeof pkg.packageManager === "string" ? pkg.packageManager : undefined,
    engines: record(pkg.engines),
    scripts: record(pkg.scripts),
    dependencies: { ...record(pkg.devDependencies), ...record(pkg.dependencies) },
  };
}

export function dockerBuildOf(resource: Resource): { context: string; dockerfile: string } | null {
  // `flisk create` writes build: { dockerfile, context }; the flat fields are the bring-your-own ones.
  const build = record(resource.config.build);
  const buildContext = resource.config.buildContext ?? build.context;
  const declared = resource.config.dockerfile ?? build.dockerfile;
  const context = resolve(resource.path, typeof buildContext === "string" ? buildContext : ".");
  const dockerfile = resolve(context, typeof declared === "string" ? declared : "Dockerfile");
  return existsSync(dockerfile) ? { context, dockerfile } : null;
}

/** The prebuilt image in service.json, when it names one as a string. */
export function imageOf(resource: Resource): string | undefined {
  const image = resource.config.image;
  return typeof image === "string" && image.trim() ? image : undefined;
}

/**
 * A Blueprint has no shell or Compose interpolation, so an image with `${VAR}` cannot be pulled. Fail before writing
 * a URL Render would reject, naming the image so the user can see which variable is still unresolved.
 */
function assertResolvableImage(resource: Resource, image: string): void {
  if (!image.includes("${")) return;
  throw new ExportError(
    `Resource "${resource.name}" image ${quote(image)} still has Compose variables, which a Render Blueprint cannot resolve`,
    [
      "Set image in service.json to a literal image reference, such as nginx:1.27",
      "Or export this resource after its image has been resolved to a fixed version",
    ],
  );
}

/** Whether a resource is exported: it must declare one of EXPORTABLE_TYPES. A resource with no type is not. */
export function isExportable(resource: Resource): boolean {
  return resource.type !== undefined && EXPORTABLE_TYPES.includes(resource.type);
}

/** Refuses a resource that does not serve HTTP, so the export never writes a web service for a library or a job. */
export function assertExportable(resource: Resource): void {
  if (isExportable(resource)) return;
  const what = resource.type ? `a ${resource.type}` : "a resource with no appType";
  const hints = [`Exported types: ${EXPORTABLE_TYPES.join(", ")}`];
  const advice =
    resource.type === undefined
      ? "Set appType in its service.json"
      : SKIPPED_TYPE_ADVICE[resource.type];
  if (advice !== undefined) hints.push(`${advice.charAt(0).toUpperCase()}${advice.slice(1)}`);
  throw new ExportError(
    `Resource "${resource.name}" is ${what}, which does not serve HTTP, so it is not exported`,
    hints,
  );
}

/** Refuses two resources whose deploy names are the same, which Render would reject as one name used twice. */
export function assertUniqueDeployNames(resources: readonly Resource[]): void {
  const seen = new Map<string, string>();
  for (const resource of resources) {
    const name = deployName(resource.name);
    const other = seen.get(name);
    if (other !== undefined) {
      throw new ExportError(
        `Resources "${other}" and "${resource.name}" both become the service name "${name}"`,
        ["Rename one of them (appName in service.json)", "Or export one with --resource <name>"],
      );
    }
    seen.set(name, resource.name);
  }
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPERS = new Set(["command", "cross-env", "env", "exec", "nohup", "time"]);
const DOUBLE_DASH_WRAPPERS = new Set(["dotenv", "dotenvx"]);

function splitShellSegments(script: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  const pushToken = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < script.length) {
        current += script[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < script.length) {
      current += script[++i];
      hasToken = true;
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "(" ||
      ch === ")" ||
      ch === "\n" ||
      ch === "\r"
    ) {
      if ((ch === "&" || ch === "|") && script[i + 1] === ch) i++;
      pushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  pushSegment();
  return segments;
}

function commandOfSegment(
  tokens: readonly string[],
): { command: string; args: readonly string[] } | undefined {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (ENV_ASSIGNMENT.test(token)) {
      i++;
      continue;
    }
    const base = token.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    if (SHELL_WRAPPERS.has(base)) {
      let j = i + 1;
      let isLookupOnly = false;
      while (j < tokens.length && tokens[j].startsWith("-")) {
        if (tokens[j] === "--") {
          j++;
          break;
        }
        if (base === "command" && /^-[a-zA-Z]*[vV]/.test(tokens[j])) {
          isLookupOnly = true;
        }
        j++;
      }
      if (isLookupOnly) {
        return { command: base, args: tokens.slice(i + 1) };
      }
      i = j;
      continue;
    }
    if (DOUBLE_DASH_WRAPPERS.has(base)) {
      const dashIdx = tokens.indexOf("--", i + 1);
      if (dashIdx !== -1 && dashIdx + 1 < tokens.length) {
        i = dashIdx + 1;
        continue;
      }
    }
    return base ? { command: base, args: tokens.slice(i + 1) } : undefined;
  }
  return undefined;
}

function collectScriptCommands(
  scripts: Record<string, unknown>,
  scriptName: string,
  commands: string[],
  visited: Set<string>,
): void {
  if (visited.has(scriptName)) return;
  const raw = scripts[scriptName];
  if (typeof raw !== "string") return;
  visited.add(scriptName);

  for (const segment of splitShellSegments(raw)) {
    const parsed = commandOfSegment(segment);
    if (!parsed) continue;
    commands.push(parsed.command);
    if (
      (parsed.command === "npm" || parsed.command === "bun") &&
      (parsed.args[0] === "run" || parsed.args[0] === "run-script")
    ) {
      const target = parsed.args.slice(1).find((arg) => !arg.startsWith("-"));
      if (target) collectScriptWithHooks(scripts, target, commands, visited);
    }
  }
}

function collectScriptWithHooks(
  scripts: Record<string, unknown>,
  scriptName: string,
  commands: string[],
  visited: Set<string>,
): void {
  if (typeof scripts[scriptName] !== "string") return;
  collectScriptCommands(scripts, `pre${scriptName}`, commands, visited);
  collectScriptCommands(scripts, scriptName, commands, visited);
  collectScriptCommands(scripts, `post${scriptName}`, commands, visited);
}

function executedLifecycleCommands(pkg: PackageJson, hasBuild: boolean): string[] {
  const commands: string[] = [];
  const visited = new Set<string>();
  collectScriptWithHooks(pkg.scripts, "start", commands, visited);
  if (hasBuild) collectScriptWithHooks(pkg.scripts, "build", commands, visited);
  return commands;
}

/** How a file is looked up: on disk, or as a git checkout would see it. */
type Exists = (file: string) => boolean;

function hasBunLockfile(dir: string, exists: Exists = existsSync): boolean {
  return exists(join(dir, "bun.lock")) || exists(join(dir, "bun.lockb"));
}

function hasNpmLockfile(dir: string, exists: Exists = existsSync): boolean {
  return exists(join(dir, "package-lock.json")) || exists(join(dir, "npm-shrinkwrap.json"));
}

/** Whether the file exists and git does not ignore it, which is what a build from a git checkout sees. */
function isCommittable(file: string): boolean {
  if (!existsSync(file)) return false;
  // Exit 0 means ignored (a tracked file is never reported); 1 means not, and 128 means no git repository.
  // The user's own `git`, found on their PATH, as `findRepoRoot` does: this runs on their machine and no shell is used.
  return spawnSync("git", ["check-ignore", "-q", file], { cwd: dirname(file) }).status !== 0; // NOSONAR
}

function isBunPackageManager(pkg: PackageJson): boolean {
  return pkg.packageManager === "bun" || Boolean(pkg.packageManager?.startsWith("bun@"));
}

function isExplicitNpmConfig(dir: string, pkg: PackageJson, exists: Exists = existsSync): boolean {
  if (pkg.packageManager === "npm" || pkg.packageManager?.startsWith("npm@")) return true;
  if (isBunPackageManager(pkg) || hasBunLockfile(dir, exists)) return false;
  if (hasNpmLockfile(dir, exists)) return true;
  return typeof pkg.engines?.npm === "string" && typeof pkg.engines?.bun !== "string";
}

function selectPackageManager(
  dir: string,
  pkg: PackageJson,
  invokedCommands: readonly string[],
  exists: Exists = existsSync,
): "bun" | "npm" {
  if (isBunPackageManager(pkg)) return "bun";
  if (pkg.packageManager || isExplicitNpmConfig(dir, pkg, exists)) return "npm";
  if (hasBunLockfile(dir, exists)) return "bun";
  if (invokedCommands.some((cmd) => cmd === "bun" || cmd === "bunx")) return "bun";
  return "npm";
}

function hasBunProvisionedOnRender(
  repoRoot: string,
  resourceDir: string,
  bunVersion: string | null,
): boolean {
  return (
    bunVersion !== null ||
    hasBunLockfile(resourceDir) ||
    existsSync(join(resourceDir, ".bun-version")) ||
    existsSync(join(repoRoot, ".bun-version"))
  );
}

function runtimeMismatchWarnings(
  resourceName: string,
  invokedCommands: readonly string[],
  bunProvisioned: boolean,
): string[] {
  const unique = [...new Set(invokedCommands)];
  const warnings: string[] = [];
  if (!bunProvisioned) {
    const bunCmds = unique.filter((cmd) => cmd === "bun" || cmd === "bunx");
    if (bunCmds.length > 0) {
      const list = bunCmds.map((cmd) => `"${cmd}"`).join(", ");
      warnings.push(
        `${resourceName}: build/start scripts invoke ${list} while render.yaml uses runtime: node without BUN_VERSION, .bun-version, or bun.lock/bun.lockb. Add one of those, or switch the script to Node.`,
      );
    }
  }
  if (unique.includes("deno")) {
    warnings.push(
      `${resourceName}: build/start scripts invoke "deno" while render.yaml uses runtime: node, which does not include Deno. Add a Dockerfile or switch the script to Node/Bun.`,
    );
  }
  return warnings;
}

function extractBunVersion(pkg: PackageJson): string | null {
  if (typeof pkg.packageManager === "string" && pkg.packageManager.startsWith("bun@")) {
    const ver = pkg.packageManager.slice(4).trim();
    if (ver) return ver;
  }
  const engineBun = pkg.engines?.bun;
  if (typeof engineBun === "string") {
    const cleaned = engineBun.replace(/^[^\d]*/, "").trim();
    if (cleaned) return cleaned;
  }
  return null;
}

/** The path service.json names for the HTTP health check, or undefined. */
function healthCheckPathOf(resource: Resource): string | undefined {
  const { healthCheck, healthCheckPath } = resource.config;
  if (healthCheck === false || record(healthCheck).enabled === false) return undefined;
  const path = record(healthCheck).path ?? healthCheckPath;
  return typeof path === "string" && path ? path : undefined;
}

/**
 * Whether only the other services may reach this one, so it becomes a Render private service: service.json turns the
 * public route off, or it is a database or broker image, which answers no HTTP request.
 */
function isPrivateService(resource: Resource): boolean {
  if (resource.type !== "bring-your-own") return false;
  if (resource.config.exposeViaProxy === false) return true;
  if (healthCheckPathOf(resource) !== undefined) return false;
  const { framework } = resource.config;
  const image = imageOf(resource)?.split("@")[0]?.split("/").pop()?.split(":")[0];
  return [framework, image].some(
    (name) => typeof name === "string" && DATA_SERVERS.has(name.toLowerCase()),
  );
}

/** One service block of a Render Blueprint, indented for the `services:` list. */
function renderService(
  repoRoot: string,
  resource: Resource,
  dataNames: ReadonlySet<string>,
  warnings: string[],
): string[] {
  assertExportable(resource);
  const isPrivate = isPrivateService(resource);
  const lines = [
    `  - type: ${isPrivate ? "pserv" : "web"}`,
    `    name: ${quote(deployName(resource.name))}`,
  ];
  const docker = dockerBuildOf(resource);
  const pkg = readPackageJson(resource.path);
  const image = imageOf(resource);
  let bunVersion: string | null = null;
  let isStatic = false;
  if (docker) {
    lines.push(
      "    runtime: docker",
      `    dockerfilePath: ${quote(repoPath(repoRoot, docker.dockerfile))}`,
      `    dockerContext: ${quote(repoPath(repoRoot, docker.context))}`,
    );
  } else if (pkg) {
    const hasBuild = typeof pkg.scripts.build === "string";
    const hasStart = typeof pkg.scripts.start === "string";
    if (resource.type === "frontend" && !hasStart) {
      isStatic = true;
      lines.push(
        "    runtime: static",
        `    rootDir: ${quote(relPath(repoRoot, resource.path) || ".")}`,
        `    buildCommand: ${quote(hasBuild ? "npm install && npm run build" : "npm install")}`,
        `    staticPublishPath: ${quote("dist")}`,
      );
    } else if (!hasStart) {
      throw new ExportError(`Resource "${resource.name}" has no start script`, [
        "Add a start script to package.json, add a Dockerfile to the resource directory, or export one resource with --resource",
      ]);
    } else {
      const invokedCommands = executedLifecycleCommands(pkg, hasBuild);
      const pm = selectPackageManager(resource.path, pkg, invokedCommands);
      bunVersion = pm === "bun" ? (extractBunVersion(pkg) ?? "1.3") : null;
      const bunInstall = hasBunLockfile(resource.path)
        ? "bun install --frozen-lockfile"
        : "bun install";
      const buildCmd =
        pm === "bun"
          ? hasBuild
            ? `${bunInstall} && bun run build`
            : bunInstall
          : hasBuild
            ? "npm install && npm run build"
            : "npm install";
      const bunProvisioned = hasBunProvisionedOnRender(repoRoot, resource.path, bunVersion);
      warnings.push(...runtimeMismatchWarnings(resource.name, invokedCommands, bunProvisioned));
      lines.push(
        "    runtime: node",
        `    rootDir: ${quote(relPath(repoRoot, resource.path) || ".")}`,
        `    buildCommand: ${quote(buildCmd)}`,
        `    startCommand: ${quote(pm === "bun" ? "bun run start" : "npm start")}`,
      );
    }
  } else if (image !== undefined) {
    assertResolvableImage(resource, image);
    lines.push("    runtime: image", "    image:", `      url: ${quote(image)}`);
  } else {
    throw new ExportError(
      `Resource "${resource.name}" has neither a Dockerfile, a package.json nor an image, so Render has nothing to build`,
      [
        "Add a Dockerfile to the resource directory, or set dockerfile in service.json",
        "Or set image in service.json to a prebuilt image reference for runtime: image",
      ],
    );
  }
  // Render checks the path of web services only, and one the service does not answer fails its deploy.
  const health = isStatic || isPrivate ? undefined : healthCheckPathOf(resource);
  if (health !== undefined) lines.push(`    healthCheckPath: ${quote(health)}`);
  if (Array.isArray(resource.config.volumes) && resource.config.volumes.length > 0) {
    warnings.push(
      `${resource.name}: its volumes are not in render.yaml, so Render loses that data on every deploy; add a disk: to the service`,
    );
  }
  const port = isStatic ? undefined : servicePort(resource);
  // Render routes traffic to $PORT (10000 by default), so a service listening on its own port needs PORT set.
  const declared = new Set([...envVarNames(resource), ...requiredSecretNames(resource)]);
  if (readsDatabaseUrl(resource, dataNames)) declared.add("DATABASE_URL");
  const names = [...declared]
    .filter(
      (name) => (port === undefined || name !== "PORT") && (!bunVersion || name !== "BUN_VERSION"),
    )
    .sort((a, b) => a.localeCompare(b));
  const hasEnvVars = port !== undefined || bunVersion !== null || names.length > 0;
  if (hasEnvVars) {
    lines.push("    envVars:");
    if (bunVersion !== null)
      lines.push("      - key: BUN_VERSION", `        value: ${quote(bunVersion)}`);
    if (port !== undefined)
      lines.push("      - key: PORT", `        value: ${quote(String(port))}`);
    for (const name of names) lines.push(`      - key: ${name}`, "        sync: false");
  }
  return lines;
}

export interface RenderOptions {
  warn?: (message: string) => void;
  /**
   * Called for each resource that cannot be built, whose block is then left out instead of throwing its
   * ExportError. Only the all-resources export passes this; a single-resource export keeps throwing (#585).
   */
  skip?: (resource: Resource, error: ExportError) => void;
}

/**
 * A Render Blueprint for the given resources. `repoRoot` is the git repository root, which Render reads every path
 * against. Every env var is listed by name with `sync: false`, never a value. `catalog` is every discovered
 * resource, exported or not, so a dependsOn on a database or migrator adds the DATABASE_URL name the service reads
 * locally; it defaults to `resources` for callers that already filtered.
 */
export function buildRenderBlueprint(
  repoRoot: string,
  resources: readonly Resource[],
  optionsOrCatalog: RenderOptions | readonly Resource[] = {},
  catalogArgument?: readonly Resource[],
): string {
  assertUniqueDeployNames(resources);
  const catalogFromThird = Array.isArray(optionsOrCatalog)
    ? (optionsOrCatalog as readonly Resource[])
    : undefined;
  const options = catalogFromThird ? {} : (optionsOrCatalog as RenderOptions);
  const catalog = catalogFromThird ?? catalogArgument ?? resources;
  const warnings: string[] = [];
  const dataNames = dataResourceNames(catalog);
  const header = [
    "# Render Blueprint written by `flisk export render` from service.json. Nothing was deployed.",
    "# Review it, commit it at the root of the git repository, then on render.com: New -> Blueprint.",
    "# Render asks for every envVars value marked sync: false; no secret value is in this file.",
    "services:",
  ];
  const blocks: string[] = [];
  for (const resource of resources) {
    try {
      blocks.push(...renderService(repoRoot, resource, dataNames, warnings));
    } catch (error) {
      if (options.skip && error instanceof ExportError) {
        options.skip(resource, error);
        continue;
      }
      throw error;
    }
  }
  for (const warning of warnings) options.warn?.(warning);
  return `${[...header, ...blocks].join("\n")}\n`;
}

/** The Worker entry point, relative to the resource directory. */
export function workerEntry(resource: Resource): string {
  const pkg = readPackageJson(resource.path);
  if (pkg?.main && existsSync(join(resource.path, pkg.main))) {
    return pkg.main.replace(/^\.\//, "");
  }
  const found = WORKER_ENTRY_CANDIDATES.find((candidate) =>
    existsSync(join(resource.path, candidate)),
  );
  if (!found) {
    throw new ExportError(`Resource "${resource.name}" has no Worker entry point`, [
      `Set "main" in its package.json, or add one of: ${WORKER_ENTRY_CANDIDATES.join(", ")}`,
    ]);
  }
  return found;
}

/**
 * Refuses a resource that does not look like a Cloudflare Worker: one with a Dockerfile, or one whose package.json
 * has none of WORKER_DEPENDENCIES. A Docker or Express service cannot run as a Worker, so its wrangler.toml would
 * look valid and then fail.
 */
export function assertWorkerShaped(resource: Resource): void {
  const hints = [
    "Pass --allow-non-worker if it really is a Worker",
    "Use `flisk export render` for a Docker or Node service",
  ];
  if (dockerBuildOf(resource)) {
    throw new ExportError(
      `Resource "${resource.name}" has a Dockerfile, so it does not run as a Cloudflare Worker`,
      hints,
    );
  }
  const deps = readPackageJson(resource.path)?.dependencies ?? {};
  if (!WORKER_DEPENDENCIES.some((name) => name in deps)) {
    throw new ExportError(
      `Resource "${resource.name}" does not depend on ${WORKER_DEPENDENCIES.join(", ")}, so it does not look like a Cloudflare Worker`,
      hints,
    );
  }
}

/** Validates a --route value: a bare host name such as api.example.com, no scheme, port, path or wildcard. */
export function assertRouteHost(host: string): void {
  if (!HOSTNAME.test(host)) {
    const hints = host.startsWith("*.")
      ? [
          "Cloudflare Custom Domains do not accept a wildcard; name one host such as api.example.com",
        ]
      : ["Leave out https:// and any path"];
    throw new ExportError(
      `--route must be a host name such as api.example.com, got "${host}"`,
      hints,
    );
  }
}

/**
 * A wrangler.toml for one resource. `outDir` is where the file will be written, so `main` is relative to it.
 * Secrets are listed by name in a comment, for `wrangler secret put`; no value is ever written.
 */
export function buildWranglerToml(
  resource: Resource,
  outDir: string,
  options: { route?: string; now?: Date; allowNonWorker?: boolean } = {},
): string {
  assertExportable(resource);
  if (!options.allowNonWorker) assertWorkerShaped(resource);
  if (options.route) assertRouteHost(options.route);
  const entry = join(resource.path, workerEntry(resource));
  const main = relPath(outDir, entry);
  const date = (options.now ?? new Date()).toISOString().slice(0, 10);
  const lines = [
    "# Written by `flisk export wrangler` from service.json. Nothing was deployed and no DNS record was created.",
    `name = ${quote(deployName(resource.name))}`,
    `main = ${quote(main)}`,
    `compatibility_date = ${quote(date)}`,
  ];
  if (options.route) {
    lines.push("", `routes = [{ pattern = ${quote(options.route)}, custom_domain = true }]`);
  }
  const names = envVarNames(resource);
  if (names.length > 0) {
    lines.push(
      "",
      "# Environment from service.json, by name only. Set each one with `wrangler secret put <NAME>`:",
    );
    for (const name of names) lines.push(`#   ${name}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Frameworks built on Vite that have their own output and routing, so the plain Vite SPA settings would break them. */
const VITE_META_FRAMEWORKS: readonly string[] = [
  "@analogjs/platform",
  "@builder.io/qwik-city",
  "@react-router/dev",
  "@remix-run/dev",
  "@solidjs/start",
  "@sveltejs/kit",
  "@tanstack/react-start",
  "@tanstack/solid-start",
  "astro",
  "next",
  "nuxt",
  "vike",
  "vitepress",
];

const VITE_CONFIGS = ["js", "mjs", "cjs", "ts", "mts", "cts"].map((ext) => `vite.config.${ext}`);

/** The nearest directory from `dir` up to `repoRoot`, above `dir`, that declares a package workspace. */
function workspaceRootOf(
  repoRoot: string,
  dir: string,
  exists: Exists = existsSync,
): string | undefined {
  let current = dir;
  while (current !== repoRoot && dirname(current) !== current) {
    current = dirname(current);
    if (exists(join(current, "pnpm-workspace.yaml"))) return current;
    const file = join(current, "package.json");
    if (!exists(file)) continue;
    try {
      if (record(JSON.parse(readFileSync(file, "utf-8"))).workspaces) return current;
    } catch {
      // An unreadable package.json declares no workspace.
    }
  }
  return undefined;
}

/** The package names found under a workspace root, so a dependency on one is seen whatever version range it uses. */
function packageNamesUnder(dir: string, depth = 0): string[] {
  if (depth > 5) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
        return [];
      }
      return packageNamesUnder(join(dir, entry.name), depth + 1);
    }
    // The root's own package.json is not a package a member depends on.
    if (depth === 0 || entry.name !== "package.json") return [];
    try {
      const name = record(JSON.parse(readFileSync(join(dir, entry.name), "utf-8"))).name;
      return typeof name === "string" ? [name] : [];
    } catch {
      return [];
    }
  });
}

/** The `--base` and `base:` values that are not "/". Only literal values can be read. */
function nonRootBases(scripts: readonly string[], configs: readonly string[]): string[] {
  const found = [
    ...scripts.flatMap((text) => [...text.matchAll(/--base(?:=|\s+)["']?([^\s"';&|]+)/g)]),
    ...configs.flatMap((text) => [...text.matchAll(/\bbase\s*:\s*["'`]([^"'`]*)["'`]/g)]),
  ].map((match) => match[1]);
  return [...new Set(found)].filter((base) => base !== "/");
}

/** pnpm or yarn when the package uses one; Vercel detects those itself from the lock file. */
function otherPackageManager(dir: string, pkg: PackageJson): string | undefined {
  const declared = pkg.packageManager?.split("@")[0];
  if (declared) return declared === "pnpm" || declared === "yarn" ? declared : undefined;
  if (hasBunLockfile(dir, isCommittable) || hasNpmLockfile(dir, isCommittable)) return undefined;
  if (isCommittable(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  return isCommittable(join(dir, "yarn.lock")) ? "yarn" : undefined;
}

function vercelDependsOnNames(resource: Resource): string[] {
  const entries = resource.config.dependsOn;
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => (typeof entry === "string" ? entry : record(entry).name))
    .filter((name): name is string => typeof name === "string" && name !== "");
}

/** The names to set in the Vercel project: service.json `env` and `secrets.required`. Never a value. */
export function vercelEnvNames(resource: Resource): string[] {
  return [...new Set([...envVarNames(resource), ...requiredSecretNames(resource)])].sort((x, y) =>
    x.localeCompare(y),
  );
}

/** The other export that accepts this resource, if any: neither render nor wrangler takes a type outside EXPORTABLE_TYPES. */
function otherExportHints(resource: Resource): string[] {
  if (!isExportable(resource)) return [];
  const deps = readPackageJson(resource.path)?.dependencies ?? {};
  // hono alone also runs on Node, so only the Cloudflare packages mark a Worker here.
  const isWorker =
    !dockerBuildOf(resource) && ("wrangler" in deps || "@cloudflare/workers-types" in deps);
  return [
    isWorker
      ? "Use `flisk export wrangler` for a Cloudflare Worker"
      : "Use `flisk export render` for a service that runs as a server",
  ];
}

/** The build config `flisk up` writes, which Flisk's default frontend scaffold builds with. */
const GENERATED_BUILD_CONFIG = ".autogenerated/vite.config.build.autogenerated.ts";
const SCAFFOLD_BUILD =
  /^(?:(tsc(?: --noEmit)?) && )?vite build --config \.autogenerated\/vite\.config\.build\.autogenerated\.ts$/;
// The whole script must be the guard, so a prebuild that does anything else is never skipped.
const SCAFFOLD_GUARD =
  /^bun -e 'if\(!require\("fs"\)\.existsSync\("\.autogenerated\/vite\.config\.build\.autogenerated\.ts"\)\)\{console\.error\("[^"'\\]*"\);process\.exit\(1\)\}'$/;

/** The file name of the committed Vite config that replaces the generated one on Vercel. */
export const VERCEL_VITE_CONFIG = "vite.config.vercel.mjs";

/** The Vite plugin of each Flisk frontend framework, as in the engine's generators/vite/frameworks/*.star. */
const FRAMEWORK_PLUGINS: Record<string, { name?: string; load?: string; call?: string }> = {
  react: {
    name: "@vitejs/plugin-react",
    load: 'import react from "@vitejs/plugin-react";',
    call: "react()",
  },
  vue: { name: "@vitejs/plugin-vue", load: 'import vue from "@vitejs/plugin-vue";', call: "vue()" },
  svelte: {
    name: "@sveltejs/vite-plugin-svelte",
    load: 'import { svelte } from "@sveltejs/vite-plugin-svelte";',
    call: "svelte()",
  },
  preact: {
    name: "@preact/preset-vite",
    load: 'import preact from "@preact/preset-vite";',
    call: "preact()",
  },
  solid: {
    name: "vite-plugin-solid",
    load: 'import solid from "vite-plugin-solid";',
    call: "solid()",
  },
  qwik: {
    name: "@builder.io/qwik",
    load: 'import { qwikVite } from "@builder.io/qwik/optimizer";',
    call: "qwikVite({ csr: true })",
  },
  lit: {},
  vanilla: {},
};
FRAMEWORK_PLUGINS["tanstack-router"] = FRAMEWORK_PLUGINS.react;

function viteConfigText(plugin: { load?: string; call?: string }): string {
  return `${[
    "// Written by `flisk export vercel`. It stands in for the git-ignored Vite config that `flisk up` writes.",
    'import { fileURLToPath } from "node:url";',
    ...(plugin.load ? [plugin.load] : []),
    'import { defineConfig } from "vite";',
    "",
    "export default defineConfig({",
    '  base: "/",',
    `  plugins: [${plugin.call ?? ""}],`,
    '  define: { global: "globalThis" },',
    '  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },',
    "});",
  ].join("\n")}\n`;
}

/** A source, HTML or tsconfig file that needs something only `flisk up` writes, relative to the resource. */
function usesGeneratedFiles(dir: string): string | undefined {
  const imports = /(?:\bfrom|\bimport)\s*(?:\(\s*)?["'][^"'\n]*(?:@\/|\.)autogenerated\b/;
  const sources = existsSync(join(dir, "src"))
    ? readdirSync(join(dir, "src"), { recursive: true, encoding: "utf-8" })
        .filter((file) => /\.(?:[cm]?[jt]sx?|vue|svelte)$/.test(file))
        .map((file) => join("src", file))
    : [];
  const checks: [string, RegExp][] = [
    ...sources.map((file): [string, RegExp] => [file, imports]),
    ["index.html", /\.autogenerated\//],
    ["tsconfig.json", /"extends"\s*:[^\n]*\.autogenerated\//],
  ];
  return checks.find(([file, pattern]) => {
    const path = join(dir, file);
    return existsSync(path) && pattern.test(readFileSync(path, "utf-8"));
  })?.[0];
}

export interface VercelFiles {
  vercelJson: string;
  /** VERCEL_VITE_CONFIG for the resource directory, only for Flisk's default Vite scaffold. */
  viteConfig?: string;
}

/**
 * A vercel.json for one frontend resource, read by Vercel when the resource directory is the project Root Directory.
 * Every key is in https://openapi.vercel.sh/vercel.json. The file holds no env name or value.
 */
export function buildVercelFiles(
  repoRoot: string,
  resource: Resource,
  options: RenderOptions = {},
): VercelFiles {
  const warn = (message: string) => options.warn?.(`${resource.name}: ${message}`);
  if (resource.type !== "frontend") {
    const what = resource.type ? `a ${resource.type}` : "a resource with no appType";
    throw new ExportError(
      `Resource "${resource.name}" is ${what}; the Vercel export only covers frontend resources, which build to a web app`,
      [...otherExportHints(resource), 'Set appType to "frontend" in its service.json if it is one'],
    );
  }
  const pkg = readPackageJson(resource.path);
  if (!pkg) {
    throw new ExportError(
      `Resource "${resource.name}" has no readable package.json, so there is nothing for Vercel to build`,
      ["Add a package.json to the resource directory"],
    );
  }

  const hasBuild = typeof pkg.scripts.build === "string";
  const buildScripts = new Set<string>();
  collectScriptWithHooks(pkg.scripts, "build", [], buildScripts);
  const buildTexts = [...buildScripts].map((name) => String(pkg.scripts[name]));
  const isVite =
    "vite" in pkg.dependencies && !VITE_META_FRAMEWORKS.some((n) => n in pkg.dependencies);
  const scaffold = SCAFFOLD_BUILD.exec(String(pkg.scripts.build ?? ""));
  const guarded = SCAFFOLD_GUARD.test(String(pkg.scripts.prebuild ?? ""));
  const generated = [...buildScripts].find(
    (name) =>
      String(pkg.scripts[name]).includes(".autogenerated/") &&
      !(scaffold && (name === "build" || (name === "prebuild" && guarded))),
  );
  const refuse = (what: string) =>
    new ExportError(
      `Resource "${resource.name}" ${what}, which only \`flisk up\` writes and git ignores, so the build would fail on Vercel`,
      [
        "Commit your own vite.config.ts (and any other file the build needs) outside .autogenerated/",
        'Then point the script at it, for example "build": "vite build", and run this export again',
      ],
    );
  if (generated) throw refuse(`script "${generated}" uses .autogenerated/`);

  let plugin: (typeof FRAMEWORK_PLUGINS)[string] | undefined;
  if (scaffold) {
    const file = usesGeneratedFiles(resource.path);
    if (file) throw refuse(`file "${file}" uses .autogenerated/`);
    const framework = resource.config.framework ?? "react";
    if (typeof framework === "string" && Object.hasOwn(FRAMEWORK_PLUGINS, framework)) {
      plugin = FRAMEWORK_PLUGINS[framework];
    }
    if (!plugin || !isVite) {
      throw refuse(
        `builds with ${GENERATED_BUILD_CONFIG} but is not a Vite app with a known service.json framework`,
      );
    }
    if (plugin.name && !(plugin.name in pkg.dependencies)) {
      warn(`${VERCEL_VITE_CONFIG} imports ${plugin.name}, which package.json does not list.`);
    }
  }

  // Flisk git-ignores the root package.json and lock files it writes, so Vercel never sees those.
  const workspace = workspaceRootOf(repoRoot, resource.path, isCommittable);
  // A workspace member usually has no lock file of its own: the package manager is the workspace root's.
  const ownsChoice =
    pkg.packageManager !== undefined ||
    [
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ].some((file) => isCommittable(join(resource.path, file)));
  const pmDir = workspace && !ownsChoice ? workspace : resource.path;
  const pmPkg = pmDir === resource.path ? pkg : (readPackageJson(pmDir) ?? pkg);

  const config: Record<string, unknown> = { $schema: "https://openapi.vercel.sh/vercel.json" };
  if (isVite) config.framework = "vite";

  const other = otherPackageManager(pmDir, pmPkg);
  let pm: string;
  if (other) {
    pm = other;
    warn(
      `uses ${other}, so ${scaffold ? "installCommand is" : "installCommand and buildCommand are"} left out for Vercel to detect from the lock file.`,
    );
  } else {
    const commands: string[] = [];
    if (hasBuild) collectScriptWithHooks(pkg.scripts, "build", commands, new Set());
    pm = selectPackageManager(pmDir, pmPkg, commands, isCommittable);
    if (pm === "bun") {
      // Vercel's documented way to pin the Bun release that installs; only an exact version can be written.
      const pinned = /^bun@(\d+\.\d+\.\d+)(?:\+.*)?$/.exec(pmPkg.packageManager ?? "")?.[1];
      const install = pinned ? `bunx bun@${pinned} install` : "bun install";
      // In a workspace Bun reads only the root's lock file; a member's own would make a frozen install fail.
      const locked = hasBunLockfile(workspace ?? pmDir, isCommittable);
      config.installCommand = locked ? `${install} --frozen-lockfile` : install;
    } else {
      config.installCommand = "npm install";
    }
    if (hasBuild) config.buildCommand = `${pm} run build`;
  }
  if (scaffold) {
    // The binaries are run directly, so the guard that waits for `flisk up` does not. Other hooks still run.
    const exec = { bun: "bunx", npm: "npx", pnpm: "pnpm exec", yarn: "yarn" }[pm];
    config.buildCommand = [
      typeof pkg.scripts.prebuild === "string" && !guarded ? `${pm} run prebuild` : undefined,
      scaffold[1] ? `${exec} ${scaffold[1]}` : undefined,
      `${exec} vite build --config ${VERCEL_VITE_CONFIG}`,
      typeof pkg.scripts.postbuild === "string" ? `${pm} run postbuild` : undefined,
    ]
      .filter(Boolean)
      .join(" && ");
  }

  if (isVite) {
    config.outputDirectory = "dist";
    // The scaffold build reads only VERCEL_VITE_CONFIG, so another Vite config does not matter there.
    const configs = (scaffold ? [] : VITE_CONFIGS)
      .map((file) => join(resource.path, file))
      .filter((file) => existsSync(file))
      .map((file) => readFileSync(file, "utf-8"));
    const customised = [String(pkg.scripts.build ?? ""), ...configs].some((text) =>
      /\boutDir\b|\broot\s*:/.test(text),
    );
    const bases = nonRootBases(buildTexts, configs);
    if (bases.length > 0) {
      warn(
        `Vite base is ${bases.map(quote).join(", ")}, not "/". Vercel serves "dist" from the site root, so asset URLs may not resolve; set base to "/" or adjust vercel.json.`,
      );
    }
    if (customised) {
      warn('the Vite config or build script sets outDir or root; check outputDirectory "dist".');
    }
    if (existsSync(join(resource.path, "index.html"))) {
      // Vercel serves existing files first, so this only catches client-side routes.
      config.rewrites = [{ source: "/(.*)", destination: "/index.html" }];
    } else {
      warn("no index.html in the resource directory, so no SPA rewrite was written.");
    }
  } else {
    warn(
      "not a plain Vite app, so framework, outputDirectory and SPA rewrites are left out. Check what Vercel detects.",
    );
  }

  if (dockerBuildOf(resource)) warn("Vercel does not use the Dockerfile for this build.");
  // Looked up on disk, ignored or not, so a dependency on a sibling package is still reported.
  const onDisk = workspaceRootOf(repoRoot, resource.path);
  const members = new Set(onDisk ? packageNamesUnder(onDisk) : []);
  const local = Object.entries(pkg.dependencies)
    .filter(
      ([name, spec]) =>
        members.has(name) ||
        (typeof spec === "string" && /^(workspace|file|link|portal):/.test(spec)),
    )
    .map(([name]) => name);
  if (local.length > 0 && onDisk && !workspace) {
    warn(
      `depends on workspace or local packages (local dependencies: ${local.join(", ")}), but git ignores the workspace root, so Vercel cannot resolve them. Commit the root package.json and lock file.`,
    );
  } else if (local.length > 0) {
    warn(
      `depends on workspace or local packages (local dependencies: ${local.join(", ")}). Keep "Include source files outside of the Root Directory in the Build Step" on, and check that those packages are built.`,
    );
  }
  const dependsOn = vercelDependsOnNames(resource);
  if (dependsOn.length > 0) {
    warn(
      `dependsOn ${dependsOn.join(", ")} is not part of the Vercel project. Deploy those separately and point this app at them.`,
    );
  }
  return {
    vercelJson: `${JSON.stringify(config, null, 2)}\n`,
    viteConfig: plugin && viteConfigText(plugin),
  };
}

/** The file name of the committed Vite config that replaces the generated one on Netlify. */
export const NETLIFY_VITE_CONFIG = "vite.config.netlify.mjs";

export interface NetlifyFiles {
  netlifyToml: string;
  viteConfig?: string;
}

// The checks are the Vercel ones; only the platform's own words differ.
function forNetlify(text: string): string {
  return text
    .replaceAll(VERCEL_VITE_CONFIG, NETLIFY_VITE_CONFIG)
    .replaceAll("flisk export vercel", "flisk export netlify")
    .replaceAll("vercel.json", "netlify.toml")
    .replaceAll("outputDirectory", "publish")
    .replaceAll("installCommand and buildCommand are", "the build command is")
    .replaceAll("installCommand is", "the install step is")
    .replaceAll("Root Directory", "base directory")
    .replace(/Keep "Include source files[^,]*, and check/, "Check")
    .replaceAll("Vercel", "Netlify");
}

/**
 * A netlify.toml for one frontend resource, read by Netlify when the resource directory is the base directory.
 * Netlify installs dependencies itself (npm unless a lock file says otherwise), so no install command is written.
 */
export function buildNetlifyFiles(
  repoRoot: string,
  resource: Resource,
  options: RenderOptions = {},
): NetlifyFiles {
  let files: VercelFiles;
  try {
    files = buildVercelFiles(repoRoot, resource, {
      warn: (message) => options.warn?.(forNetlify(message)),
    });
  } catch (error) {
    if (!(error instanceof ExportError)) throw error;
    throw new ExportError(forNetlify(error.message), error.hints.map(forNetlify));
  }
  const config = JSON.parse(files.vercelJson) as {
    installCommand?: string;
    buildCommand?: string;
    outputDirectory?: string;
    rewrites?: unknown;
  };
  let command = config.buildCommand && forNetlify(config.buildCommand);
  // Without a committed Bun lock file Netlify installs with npm and may not provide Bun at all.
  if (command && !config.installCommand?.endsWith("--frozen-lockfile")) {
    command = command.replace(/\bbunx /g, "npx ").replace(/\bbun run /g, "npm run ");
  }
  const lines = ["# Written by `flisk export netlify`. Nothing was deployed."];
  const build = [
    command && `  command = ${JSON.stringify(command)}`,
    config.outputDirectory && `  publish = ${JSON.stringify(config.outputDirectory)}`,
  ].filter(Boolean) as string[];
  if (build.length > 0) lines.push("", "[build]", ...build);
  if (config.rewrites) {
    // Netlify serves existing files first, so this only catches client-side routes.
    lines.push("", "[[redirects]]", '  from = "/*"', '  to = "/index.html"', "  status = 200");
  }
  return {
    netlifyToml: `${lines.join("\n")}\n`,
    viteConfig: files.viteConfig && forNetlify(files.viteConfig),
  };
}
