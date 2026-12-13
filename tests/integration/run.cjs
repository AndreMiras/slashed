// Owns only a unique disposable Compose project. Never loads application .env.
const { spawnSync } = require("node:child_process");
const { randomUUID, createHmac } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

const root = path.resolve(__dirname, "../..");
const project =
  process.env.TEST_COMPOSE_PROJECT ??
  `slashed-catchup-${randomUUID().slice(0, 8)}`;
if (!/^slashed-catchup-[a-z0-9-]+$/.test(project))
  throw new Error("Invalid disposable Compose project");
const composeArgs = [
  "compose",
  "-f",
  path.join(__dirname, "compose.yml"),
  "-p",
  project,
];
const databaseUrl =
  "postgres://postgres:disposable-catchup-only@127.0.0.1:55422/slashed_catchup_test";
const apiUrl = "http://127.0.0.1:55421";
const jwt = (role) => {
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    role,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
  return `${body}.${createHmac(
    "sha256",
    "local-disposable-catchup-jwt-secret-at-least-32-characters",
  )
    .update(body)
    .digest("base64url")}`;
};
const run = (command, args, env = process.env) => {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} exited ${result.status}`);
};

async function main() {
  try {
    run("docker", [
      ...composeArgs,
      "up",
      "-d",
      "--wait",
      "--wait-timeout",
      "90",
      "db",
    ]);
    const admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    try {
      await admin.query(
        readFileSync(path.join(__dirname, "bootstrap.sql"), "utf8"),
      );
    } finally {
      await admin.end();
    }
    run("docker", [...composeArgs, "up", "-d", "api"]);
    const env = {
      ...process.env,
      SUPABASE_PROJECT_ID: "",
      SUPABASE_URL: apiUrl,
      SUPABASE_SERVICE_ROLE_KEY: jwt("service_role"),
      TEST_ANON_KEY: jwt("anon"),
      TEST_AUTHENTICATED_KEY: jwt("authenticated"),
      TEST_DATABASE_URL: databaseUrl,
      TS_NODE_PROJECT: "tests/integration/tsconfig.json",
    };
    run(
      process.execPath,
      [
        "node_modules/mocha/bin/mocha.js",
        "--require",
        "ts-node/register",
        "--timeout",
        "15000",
        "tests/integration/*.test.ts",
      ],
      env,
    );
    const generated = spawnSync(
      path.join(root, "node_modules/.bin/supabase"),
      [
        "gen",
        "types",
        "typescript",
        "--db-url",
        databaseUrl,
        "--schema",
        "public",
      ],
      { cwd: root, encoding: "utf8" },
    );
    if (generated.status !== 0)
      throw new Error(generated.stderr || "Local type generation failed");
    const prettier = require("prettier");
    const formatted = await prettier.format(generated.stdout, {
      ...(await prettier.resolveConfig(root)),
      parser: "typescript",
    });
    const destination = path.join(root, "src/supabase/database.types.ts");
    if (process.argv.includes("--write-types"))
      writeFileSync(destination, formatted);
    else if (readFileSync(destination, "utf8") !== formatted)
      throw new Error(
        "Generated local types differ; run npm run test:integration -- --write-types",
      );
    if (process.argv.includes("--review")) {
      console.log(
        `Disposable review project: ${project}\nAPI: ${apiUrl}\nLocal service JWT: ${env.SUPABASE_SERVICE_ROLE_KEY}\nSQL: docker compose -f tests/integration/compose.yml -p ${project} exec db psql -U postgres -d slashed_catchup_test\nPress Ctrl-C to remove this stack.`,
      );
      await new Promise((resolve) => {
        const timer = setInterval(() => {}, 5000);
        const stop = () => {
          clearInterval(timer);
          process.removeListener("SIGINT", stop);
          process.removeListener("SIGTERM", stop);
          resolve();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    }
  } catch (error) {
    spawnSync("docker", [...composeArgs, "logs", "--no-color"], {
      cwd: root,
      stdio: "inherit",
    });
    throw error;
  } finally {
    run("docker", [...composeArgs, "down", "--volumes", "--remove-orphans"]);
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
