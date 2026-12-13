import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { createClient } from "@supabase/supabase-js";
import { Client } from "pg";

import { Database } from "../../src/supabase/database.types";

// Validate BEFORE any connection or dotenv-backed application import.
export const localEnvironment = () => {
  const api = new URL(process.env.SUPABASE_URL ?? "https://invalid");
  const db = new URL(process.env.TEST_DATABASE_URL ?? "https://invalid");
  const hosts = ["127.0.0.1", "localhost"];
  assert.ok(
    hosts.includes(api.hostname) &&
      api.protocol === "http:" &&
      api.port === "55421" &&
      api.pathname === "/",
  );
  assert.ok(
    hosts.includes(db.hostname) &&
      db.protocol === "postgres:" &&
      db.port === "55422" &&
      db.pathname === "/slashed_catchup_test" &&
      db.username === "postgres",
  );
  assert.ok(!process.env.SUPABASE_PROJECT_ID);
  for (const name of [
    "SUPABASE_SERVICE_ROLE_KEY",
    "TEST_ANON_KEY",
    "TEST_AUTHENTICATED_KEY",
  ]) {
    const token = process.env[name];
    assert.ok(token);
    const claims = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString(),
    );
    assert.ok(
      !claims.ref &&
        ["service_role", "anon", "authenticated"].includes(claims.role),
    );
  }
  return { apiUrl: api.origin, databaseUrl: db.href };
};

export const connectAdmin = async () => {
  const { databaseUrl } = localEnvironment();
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  const { rows } = await client.query(
    "select current_setting('slashed.test_stack',true) as marker, current_database() as db, current_setting('server_version_num')::int as version",
  );
  assert.equal(rows[0].marker, "cosmoshub-catchup-disposable");
  assert.equal(rows[0].db, "slashed_catchup_test");
  assert.ok(rows[0].version >= 150000 && rows[0].version < 160000);
  return client;
};

export const serviceClient = (
  key = process.env.SUPABASE_SERVICE_ROLE_KEY!,
  onResponse?: (
    response: Response,
    url: URL,
    init?: RequestInit,
  ) => Promise<Response>,
) => {
  const { apiUrl } = localEnvironment();
  return createClient<Database>(apiUrl, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        assert.equal(url.origin, apiUrl);
        // Standalone PostgREST is the same API without Supabase's gateway prefix.
        url.pathname = url.pathname.replace(/^\/rest\/v1\//, "/");
        const response = await fetch(url, init);
        return onResponse ? onResponse(response, url, init) : response;
      },
    },
  });
};

export const migrationsPath = resolve(
  __dirname,
  "../../src/supabase/migrations",
);
export const migrationSql = (name: string) =>
  readFileSync(resolve(migrationsPath, name), "utf8");
export const protocolMigration = "20261214000000_add_catchup_protocol.sql";
export const activationMigration =
  "20261214000001_activate_cosmoshub_catchup.sql";

export const installLegacySchema = async (admin: Client) => {
  for (const name of readdirSync(migrationsPath)
    .sort()
    .filter((name) => name.endsWith(".sql") && name < protocolMigration)) {
    await admin.query(migrationSql(name));
  }
};
export const waitForApi = async () => {
  const { apiUrl } = localEnvironment();
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(`${apiUrl}/`, {
        headers: {
          Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
        },
      });
      if (
        response.ok &&
        JSON.stringify(await response.json()).includes("read_chain_work")
      ) {
        const probe = await fetch(`${apiUrl}/rpc/read_chain_work`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ p_chain_id: 1 }),
        });
        if (probe.ok) return;
      }
    } catch {
      /* PostgREST may be reconnecting after role configuration changes. */
    }
    await sleep(100);
  }
  throw new Error("Disposable PostgREST schema did not become ready");
};

export const rawRpc = async (
  name: string,
  args: unknown,
  key = process.env.SUPABASE_SERVICE_ROLE_KEY!,
  budget = 30000,
) => {
  const { apiUrl } = localEnvironment();
  const response = await fetch(`${apiUrl}/rpc/${name}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "x-catchup-budget-ms": String(budget),
    },
    body: JSON.stringify(args),
  });
  const body = await response.json();
  return { status: response.status, body };
};
