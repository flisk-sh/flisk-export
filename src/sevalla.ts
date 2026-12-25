/**
 * Builds Terraform for the `sevalla/sevalla` provider from Flisk service.json files. Sevalla has no repository config
 * file (nothing like render.yaml), so Terraform is the only declarative format it reads.
 *
 * These functions only return text. Nothing here deploys or calls the Sevalla API: the user runs `terraform apply`.
 * No environment value is ever written: every env name, secret and database password becomes a `sensitive` Terraform
 * variable with no default, so its value comes from `TF_VAR_<name>` or a tfvars file the user does not commit.
 *
 * Every resource, data source and attribute below is in the provider's v1.2.1 schema
 * (https://github.com/sevalla/terraform-provider-sevalla/tree/v1.2.1/docs).
 */
import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import type { Resource } from "./discover.js";
import { ExportError } from "./errors.js";
import {
  assertUniqueDeployNames,
  dependsOnNames,
  deployName,
  dockerBuildOf,
  imageOf,
  readPackageJson,
  relPath,
  servicePort,
  vercelEnvNames,
} from "./generate.js";

/** The appTypes that become a Sevalla application, whose one `web` process serves HTTP. */
export const SEVALLA_APP_TYPES: readonly string[] = ["backend", "agent", "mcp", "bring-your-own"];

/** The port Sevalla sets in PORT and routes traffic to unless the web process is given another one. */
export const SEVALLA_DEFAULT_PORT = 8080;

interface Engine {
  /** `type` of `sevalla_database`. */
  type: string;
  /** The default version in Sevalla's create form (docs.sevalla.com/databases/overview), overridable per database. */
  version: string;
  /** The env name a dependent service reads when service.json `provides` names none, as Flisk hands it locally. */
  env: string;
  /** Redis and Valkey have no database name or user in their URL. */
  keyValue: boolean;
}

const ENGINES: Record<string, Engine> = {
  postgres: { type: "postgresql", version: "18", env: "DATABASE_URL", keyValue: false },
  mysql: { type: "mysql", version: "8.0", env: "MYSQL_URL", keyValue: false },
  mariadb: { type: "mariadb", version: "11.8", env: "MYSQL_URL", keyValue: false },
  redis: { type: "redis", version: "8.6", env: "REDIS_URL", keyValue: true },
  valkey: { type: "valkey", version: "9.0", env: "REDIS_URL", keyValue: true },
};
ENGINES.postgresql = ENGINES.postgres;

/** dependsOn names that mean the project's shared Postgres, as in generate.ts. */
const SHARED_POSTGRES_NAMES: readonly string[] = ["postgres", "database-management"];

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A Sevalla cluster location such as eu-frankfurt-1: checked so it cannot add HCL.
const LOCATION = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// The local images `flisk up` builds as golden layers (`<base>-l1` .. `-l4`, no registry), which no registry holds.
export const GOLDEN_FROM =
  /^FROM\s+(?:--platform=\S+\s+)?([a-z0-9._-]+-l[1-4](?:-[a-z]+)*)(?::\S+)?(?:\s|$)/im;
const SCAFFOLD_DOCKERFILE = /^# Scaffolded by `flisk resource`/;

/** The database engine of a `database` resource: `framework`, else the image name, else Flisk's default Postgres. */
function engineName(resource: Resource): string {
  const framework = resource.config.framework;
  if (typeof framework === "string" && framework) return framework.toLowerCase();
  const image = imageOf(resource);
  if (image === undefined) return "postgres";
  const repo = image.split("@")[0].split(":")[0].split("/").pop() ?? "";
  return repo.toLowerCase();
}

function engineOf(resource: Resource): Engine | undefined {
  return Object.hasOwn(ENGINES, engineName(resource)) ? ENGINES[engineName(resource)] : undefined;
}

/** What to tell the user about a resource the Sevalla export leaves out. */
export function sevallaSkipAdvice(resource: Resource): string {
  switch (resource.type) {
    case undefined:
      return "set appType in its service.json; only applications and databases are exported";
    case "database":
      return `Sevalla has no managed ${engineName(resource)} (only PostgreSQL, MySQL, MariaDB, Redis and Valkey); host it elsewhere and set its URL on the services that read it`;
    case "frontend":
      return "not exported to Sevalla yet; add it as a Sevalla static site by hand, or use `flisk export vercel` or `flisk export netlify`";
    case "worker":
      return 'add a sevalla_application_process with type = "worker" to the application that builds its code, by hand';
    case "migrator":
      return 'add a sevalla_application_process with type = "job" and job_start_policy = "beforeDeployment" to the application that builds its code, by hand';
    default:
      return `Sevalla exports cover ${SEVALLA_APP_TYPES.join(", ")} and database resources`;
  }
}

function isSevallaApp(resource: Resource): boolean {
  return resource.type !== undefined && SEVALLA_APP_TYPES.includes(resource.type);
}

function isSevallaDatabase(resource: Resource): boolean {
  return resource.type === "database" && engineOf(resource) !== undefined;
}

/** A Terraform identifier for a resource: its deploy name with underscores, never starting with a digit. */
function ident(resource: Resource): string {
  const name = deployName(resource.name).replaceAll("-", "_");
  return /^[0-9]/.test(name) ? `r_${name}` : name;
}

/** A display name Sevalla accepts (2-64 characters). */
function displayName(resource: Resource, kind: string): string {
  const name = deployName(resource.name);
  return (name.length < 2 ? `${name}-${kind}` : name).slice(0, 64);
}

/** A double-quoted HCL string: JSON quoting, with `${` and `%{` escaped so nothing in it is a template. */
function hcl(value: string): string {
  return JSON.stringify(value).replaceAll("${", "$${").replaceAll("%{", "%%{");
}

/** A Terraform interpolation inside a string template. */
function interp(expression: string): string {
  return `\${${expression}}`;
}

/** Attribute lines with their `=` aligned the way `terraform fmt` writes them. */
function attrs(pairs: readonly (readonly [string, string])[], indent = "  "): string[] {
  const width = Math.max(...pairs.map(([key]) => key.length));
  return pairs.map(([key, value]) => `${indent}${key.padEnd(width)} = ${value}`);
}

/** A path relative to the git repository root with forward slashes, which is how Sevalla reads build paths. */
function repoRel(repoRoot: string, absolute: string): string {
  return relPath(repoRoot, absolute) || ".";
}

/** An application Sevalla runs from its prebuilt image: it has no Dockerfile and no package.json to build. */
function isImageApp(resource: Resource): boolean {
  return (
    dockerBuildOf(resource) === null &&
    readPackageJson(resource.path) === null &&
    imageOf(resource) !== undefined
  );
}

/** Why an application cannot be built on Sevalla, or undefined when it can. */
function unbuildableReason(repoRoot: string, resource: Resource): string | undefined {
  const docker = dockerBuildOf(resource);
  if (docker) {
    if (relative(repoRoot, docker.dockerfile).split(sep).includes(".autogenerated")) {
      return "its Dockerfile is under .autogenerated/, which Flisk generates and git ignores, so Sevalla never sees it";
    }
    const golden = GOLDEN_FROM.exec(readFileSync(docker.dockerfile, "utf-8"));
    if (golden) {
      return `its Dockerfile builds FROM ${golden[1]}, a Flisk golden-layer image that only exists on the machine that ran flisk up`;
    }
    return undefined;
  }
  const pkg = readPackageJson(resource.path);
  if (pkg) {
    return typeof pkg.scripts.start === "string"
      ? undefined
      : "it has no Dockerfile and no start script, so Sevalla has nothing to start";
  }
  const image = imageOf(resource);
  if (image !== undefined) {
    return image.includes("${")
      ? `its image ${JSON.stringify(image)} still has Compose variables, which Terraform cannot resolve`
      : undefined;
  }
  return "it has neither a Dockerfile, a package.json nor an image, so Sevalla has nothing to build";
}

export interface SevallaOptions {
  /** Export only this resource, plus the databases it reads. */
  resource?: string;
  /** Sevalla cluster location such as eu-frankfurt-1, written as the default of `var.location`. */
  location?: string;
  warn?: (message: string) => void;
}

export interface SevallaFiles {
  mainTf: string;
  variablesTf: string;
  readme: string;
  /** The resources that became Sevalla applications. */
  apps: Resource[];
}

interface Variable {
  name: string;
  description: string;
  sensitive?: boolean;
  default?: string;
  validation?: { condition: string; message: string };
}

interface Wiring {
  database: Resource;
  env: string;
}

/** The databases `app` reads, through dependsOn on a database, a migrator that depends on one, or the shared Postgres. */
function databasesRead(app: Resource, all: readonly Resource[]): Resource[] {
  const byName = new Map(all.map((resource) => [resource.name, resource]));
  const postgres = all.filter(
    (resource) => resource.type === "database" && engineOf(resource) === ENGINES.postgres,
  );
  const found: Resource[] = [];
  const add = (name: string, depth: number) => {
    const target = byName.get(name);
    if (target?.type === "database") {
      found.push(target);
    } else if (target?.type === "migrator" && depth === 0) {
      for (const next of dependsOnNames(target.config)) add(next, 1);
    } else if (
      target === undefined &&
      SHARED_POSTGRES_NAMES.includes(name) &&
      postgres.length === 1
    ) {
      found.push(postgres[0]);
    }
  };
  for (const name of dependsOnNames(app.config)) add(name, 0);
  return [...new Set(found)];
}

/** The env name a database is read through: the first valid `provides` key in its service.json, else its engine's. */
function connectionEnv(database: Resource): string {
  const provides = database.config.provides;
  if (provides && typeof provides === "object" && !Array.isArray(provides)) {
    const name = Object.keys(provides).find((key) => ENV_NAME.test(key));
    if (name !== undefined) return name;
  }
  return (engineOf(database) as Engine).env;
}

/** The DB user: 2-32 characters and never `root` or `postgres`, which Sevalla refuses. */
function dbUser(database: Resource): string {
  const name = ident(database).slice(0, 32);
  if (name === "root" || name === "postgres") return `${name}_user`;
  return name.length < 2 ? `${name}_user` : name;
}

function dbName(database: Resource): string {
  const name = ident(database).slice(0, 100);
  return name.length < 2 ? `${name}_db` : name;
}

/**
 * Terraform for the `sevalla/sevalla` provider: an application per backend, agent, mcp or bring-your-own resource, and
 * a database, an internal connection and a URL env var per supported database it reads. Resources that do not map are
 * reported through `warn` as `skipped <name> (<appType>): <advice>`.
 */
export function buildSevallaFiles(
  repoRoot: string,
  all: readonly Resource[],
  options: SevallaOptions = {},
): SevallaFiles {
  const warn = (message: string) => options.warn?.(message);
  if (options.location !== undefined && !LOCATION.test(options.location)) {
    throw new ExportError(
      `--location must be a Sevalla cluster location such as eu-frankfurt-1, got "${options.location}"`,
      ["The sevalla_clusters data source lists each cluster's location"],
    );
  }

  let apps: Resource[];
  let databases: Resource[];
  if (options.resource !== undefined) {
    const chosen = all.find((resource) => resource.name === options.resource);
    if (chosen === undefined) {
      throw new ExportError(`No resource named "${options.resource}" was found`, [
        `Resources found: ${all.map((resource) => resource.name).join(", ") || "none"}`,
      ]);
    }
    if (isSevallaDatabase(chosen)) {
      apps = [];
      databases = [chosen];
    } else if (isSevallaApp(chosen)) {
      const reason = unbuildableReason(repoRoot, chosen);
      if (reason !== undefined) {
        throw new ExportError(`Resource "${chosen.name}" is not exported to Sevalla: ${reason}`, [
          "Commit a Dockerfile that builds from public images and set dockerfile in service.json",
          "Or set image in service.json to a published image reference",
        ]);
      }
      apps = [chosen];
      databases = [];
      for (const database of databasesRead(chosen, all)) {
        if (isSevallaDatabase(database)) databases.push(database);
        else warn(`skipped ${database.name} (database): ${sevallaSkipAdvice(database)}`);
      }
    } else {
      throw new ExportError(
        `Resource "${chosen.name}" (${chosen.type ?? "no appType"}) is not exported to Sevalla: ${sevallaSkipAdvice(chosen)}`,
        [`Exported types: ${SEVALLA_APP_TYPES.join(", ")}, database`],
      );
    }
  } else {
    apps = [];
    databases = [];
    for (const resource of all) {
      if (isSevallaDatabase(resource)) {
        databases.push(resource);
      } else if (isSevallaApp(resource)) {
        const reason = unbuildableReason(repoRoot, resource);
        if (reason === undefined) apps.push(resource);
        else warn(`skipped ${resource.name} (${resource.type}): ${reason}`);
      } else {
        warn(
          `skipped ${resource.name} (${resource.type ?? "no appType"}): ${sevallaSkipAdvice(resource)}`,
        );
      }
    }
    if (apps.length === 0 && databases.length === 0) {
      throw new ExportError("No resource was found to export to Sevalla", [
        `Exported types: ${SEVALLA_APP_TYPES.join(", ")}, database (PostgreSQL, MySQL, MariaDB, Redis, Valkey)`,
      ]);
    }
  }
  assertUniqueDeployNames([...apps, ...databases]);
  // Distinct deploy names can still share a Terraform identifier (`1` and `r-1` both become `r_1`), which would emit
  // two blocks with one address.
  const idents = new Map<string, string>();
  for (const resource of [...apps, ...databases]) {
    const id = ident(resource);
    const other = idents.get(id);
    if (other !== undefined) {
      throw new ExportError(
        `Resources "${other}" and "${resource.name}" both become the Terraform name "${id}"`,
        ["Rename one of them (appName in service.json)", "Or export one with --resource <name>"],
      );
    }
    idents.set(id, resource.name);
  }

  const variables: Variable[] = [
    {
      name: "location",
      description:
        "Location of the Sevalla cluster to create everything in, such as eu-frankfurt-1 (the sevalla_clusters data source lists them).",
      default: options.location,
    },
  ];
  const usesGit = apps.some((app) => !isImageApp(app));
  if (usesGit) {
    variables.push(
      {
        name: "repo_url",
        description: "URL of the git repository Sevalla builds the applications from.",
      },
      { name: "branch", description: "Branch Sevalla builds.", default: "main" },
      {
        name: "git_source",
        description:
          "publicGit for a public repository, or privateGit for a private one (needs Sevalla's GitHub, GitLab or Bitbucket app on the repository).",
        default: "publicGit",
        validation: {
          condition: 'contains(["publicGit", "privateGit"], var.git_source)',
          message: "git_source must be publicGit or privateGit.",
        },
      },
      {
        name: "git_type",
        description: "Git provider of a privateGit repository: github, gitlab or bitbucket.",
        default: "github",
      },
    );
  }
  if (databases.length > 0) {
    variables.push({
      name: "database_resource_type",
      description:
        "Size of every database, by name (the sevalla_database_resource_types data source lists them).",
      default: "db1",
    });
  }

  const main: string[] = [
    "# Written by `flisk export sevalla` from service.json. Nothing was deployed and no Sevalla API was called.",
    "# `terraform apply` creates these resources and starts each application's first deployment. Values come from",
    "# variables.tf; no secret value is in these files, but the Terraform state holds them in plain text.",
    "terraform {",
    "  required_providers {",
    "    sevalla = {",
    '      source  = "sevalla/sevalla"',
    '      version = "~> 1.2"',
    "    }",
    "  }",
    "}",
    "",
    "# Reads the API key from SEVALLA_API_KEY.",
    'provider "sevalla" {}',
    "",
    'data "sevalla_clusters" "all" {}',
  ];
  if (databases.length > 0) main.push('data "sevalla_database_resource_types" "all" {}');
  // Every block's address, so two that would share one are refused instead of written.
  const addresses = new Set<string>();
  const header = (type: string, label: string): string => {
    const address = `${type}.${label}`;
    if (addresses.has(address)) {
      throw new ExportError(`Two values both become the Terraform resource "${address}"`, [
        "Rename one of the resources (appName in service.json) or env names, or export one with --resource <name>",
      ]);
    }
    addresses.add(address);
    return `resource "${type}" ${hcl(label)} {`;
  };
  const locals: [string, string][] = [
    [
      "cluster_id",
      "one([for c in data.sevalla_clusters.all.clusters : c.id if c.location == var.location])",
    ],
  ];
  if (databases.length > 0) {
    locals.push([
      "database_resource_type_id",
      "one([for t in data.sevalla_database_resource_types.all.database_resource_types : t.id if t.name == var.database_resource_type])",
    ]);
  }
  main.push("", "locals {", ...attrs(locals), "}");

  for (const database of databases) {
    const engine = engineOf(database) as Engine;
    const id = ident(database);
    variables.push(
      {
        name: `${id}__version`,
        description: `${engine.type} version of ${database.name}. The versions offered depend on the location.`,
        default: engine.version,
      },
      {
        name: `${id}__db_password`,
        description: `Password of the ${database.name} database (4-100 characters).`,
        sensitive: true,
      },
    );
    const pairs: [string, string][] = [
      ["display_name", hcl(displayName(database, "db"))],
      ["type", hcl(engine.type)],
      ["version", `var.${id}__version`],
      ["cluster_id", "local.cluster_id"],
      ["resource_type_id", "local.database_resource_type_id"],
      ["db_name", hcl(dbName(database))],
    ];
    if (!engine.keyValue) pairs.push(["db_user", hcl(dbUser(database))]);
    pairs.push(["db_password", `var.${id}__db_password`]);
    main.push("", header("sevalla_database", id), ...attrs(pairs), "}");
  }

  for (const app of apps) {
    const id = ident(app);
    const docker = dockerBuildOf(app);
    const pairs: [string, string][] = [
      ["display_name", hcl(displayName(app, "app"))],
      ["cluster_id", "local.cluster_id"],
    ];
    if (isImageApp(app)) {
      pairs.push(["source", '"dockerImage"'], ["docker_image", hcl(imageOf(app) as string)]);
    } else {
      pairs.push(
        ["source", "var.git_source"],
        ["git_type", 'var.git_source == "privateGit" ? var.git_type : null'],
        ["repo_url", "var.repo_url"],
        ["default_branch", "var.branch"],
      );
      if (docker) {
        const dockerfile = readFileSync(docker.dockerfile, "utf-8");
        if (SCAFFOLD_DOCKERFILE.test(dockerfile)) {
          warn(
            `${app.name}: its Dockerfile is the starting point \`flisk resource\` wrote, which \`flisk up\` does not build; check that it builds and starts the service before you apply`,
          );
        }
        pairs.push(
          ["build_type", '"dockerfile"'],
          ["dockerfile_path", hcl(relPath(repoRoot, docker.dockerfile))],
          ["docker_context", hcl(repoRel(repoRoot, docker.context))],
        );
      } else {
        // Railpack builds Node and Bun from package.json. Sevalla's default builder, Ingot, is not a build_type the
        // provider accepts (v1.2.1 takes dockerfile, pack, nixpacks or railpack).
        pairs.push(["build_type", '"railpack"'], ["build_path", hcl(repoRel(repoRoot, app.path))]);
      }
    }
    main.push("", header("sevalla_application", id), ...attrs(pairs), "}");

    const port = servicePort(app);
    if (port !== undefined && port !== SEVALLA_DEFAULT_PORT) {
      warn(
        `${app.name}: service.json port is ${port}, but Sevalla sends traffic to $PORT (${SEVALLA_DEFAULT_PORT} unless you change the web process port on the Networking tab); make the service listen on PORT`,
      );
    }

    const wiring: Wiring[] = [];
    for (const database of databasesRead(app, all)) {
      if (!databases.includes(database)) continue;
      const env = connectionEnv(database);
      const taken = wiring.find((wired) => wired.env === env);
      if (taken !== undefined) {
        warn(
          `${app.name}: ${env} is set from ${taken.database.name}; ${database.name} is connected but its URL is not set. Add it by hand under another name`,
        );
      }
      wiring.push({ database, env: taken === undefined ? env : "" });
    }
    const wiredNames = new Set(wiring.map((wired) => wired.env).filter((env) => env !== ""));
    // Sevalla sets PORT itself, to the web process port.
    const names = vercelEnvNames(app).filter((name) => name !== "PORT" && !wiredNames.has(name));

    const dependsOn: string[] = [];
    for (const { database, env } of wiring) {
      const db = ident(database);
      const label = `${id}__${db}`;
      main.push(
        "",
        header("sevalla_database_internal_connection", label),
        ...attrs([
          ["database_id", `sevalla_database.${db}.id`],
          ["target_id", `sevalla_application.${id}.id`],
          ["target_type", '"app"'],
        ]),
        "}",
      );
      dependsOn.push(`sevalla_database_internal_connection.${label}`);
      if (env === "") continue;
      const engine = engineOf(database) as Engine;
      const ref = `sevalla_database.${db}`;
      // urlencode() is form encoding: a space becomes `+`, which URL userinfo keeps as a literal plus. A literal `+` is
      // already `%2B` by then, so every `+` left is a space and becomes `%20`.
      const password = interp(`replace(urlencode(var.${db}__db_password), "+", "%20")`);
      const host = `${interp(`${ref}.internal_hostname`)}:${interp(`${ref}.internal_port`)}`;
      const scheme =
        engine.type === "postgresql" ? "postgres" : engine.keyValue ? "redis" : "mysql";
      const url = engine.keyValue
        ? `redis://:${password}@${host}/0`
        : `${scheme}://${interp(`${ref}.db_user`)}:${password}@${host}/${interp(`${ref}.db_name`)}`;
      const envLabel = `${id}__${env}`;
      main.push(
        "",
        header("sevalla_application_environment_variable", envLabel),
        ...attrs([
          ["application_id", `sevalla_application.${id}.id`],
          ["key", hcl(env)],
          ["value", `"${url}"`],
        ]),
        "}",
      );
      dependsOn.push(`sevalla_application_environment_variable.${envLabel}`);
    }

    for (const name of names) {
      const variable = `${id}__${name}`;
      variables.push({
        name: variable,
        description: `${name} of ${app.name}, from its service.json.`,
        sensitive: true,
      });
      main.push(
        "",
        header("sevalla_application_environment_variable", variable),
        ...attrs([
          ["application_id", `sevalla_application.${id}.id`],
          ["key", hcl(name)],
          ["value", `var.${variable}`],
        ]),
        "}",
      );
      dependsOn.push(`sevalla_application_environment_variable.${variable}`);
    }

    main.push(
      "",
      "# Creating an application does not build it: this starts its first deployment, once its variables are set.",
      header("sevalla_application_deployment", id),
      ...attrs([
        ["application_id", `sevalla_application.${id}.id`],
        ["is_restart", "false"],
      ]),
    );
    if (dependsOn.length > 0) {
      main.push("", "  depends_on = [", ...dependsOn.map((ref) => `    ${ref},`), "  ]");
    }
    main.push("}");
  }

  const seen = new Set<string>();
  for (const variable of variables) {
    if (seen.has(variable.name)) {
      throw new ExportError(`Two values both become the Terraform variable "${variable.name}"`, [
        "Rename one of the resources (appName in service.json), or export one with --resource <name>",
      ]);
    }
    seen.add(variable.name);
  }

  const variablesTf: string[] = [
    "# Written by `flisk export sevalla`. Set the sensitive ones with TF_VAR_<name> or a *.tfvars file you do not commit.",
  ];
  for (const variable of variables) {
    const pairs: [string, string][] = [
      ["type", "string"],
      ["description", hcl(variable.description)],
    ];
    if (variable.sensitive) pairs.push(["sensitive", "true"]);
    if (variable.default !== undefined) pairs.push(["default", hcl(variable.default)]);
    variablesTf.push("", `variable ${hcl(variable.name)} {`, ...attrs(pairs));
    if (variable.validation !== undefined) {
      variablesTf.push(
        "",
        "  validation {",
        `    condition     = ${variable.validation.condition}`,
        `    error_message = ${hcl(variable.validation.message)}`,
        "  }",
      );
    }
    variablesTf.push("}");
  }

  const required = variables.filter((variable) => variable.default === undefined);
  const readme = [
    "# Sevalla",
    "",
    "Written by `flisk export sevalla` from service.json. Nothing was deployed. Sevalla has no repository config file,",
    "so this is Terraform for the [`sevalla/sevalla`](https://registry.terraform.io/providers/sevalla/sevalla/latest) provider.",
    "",
    "```sh",
    "export SEVALLA_API_KEY=...   # an API key that can create applications and databases",
    ...required.map((variable) => `export TF_VAR_${variable.name}=...`),
    "terraform init",
    "terraform plan",
    "terraform apply             # creates the resources and starts each application's first deployment",
    "```",
    "",
    "- Variables with no default must be set; the sensitive ones are secrets and are never written here.",
    "- The Terraform state holds every value, secrets included, in plain text. Keep it in an encrypted backend.",
    ...(apps.length > 0
      ? [
          `- Applications listen on \`$PORT\` (8080 by default)${usesGit ? " and build from `var.repo_url` at `var.branch`" : ""}.`,
        ]
      : []),
    "- Workers, migrators, frontends and other resources are not exported; the command listed each one it skipped.",
    "- Not tested against a real Sevalla account. Check the result with Sevalla's go-live checklist:",
    "  https://docs.sevalla.com/applications/go-live-checklist",
    "",
  ];

  return {
    mainTf: `${main.join("\n")}\n`,
    variablesTf: `${variablesTf.join("\n")}\n`,
    readme: readme.join("\n"),
    apps,
  };
}
