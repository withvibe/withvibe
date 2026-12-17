#!/usr/bin/env node
// Checks the actual app started in THIS session, through normal authentication.
// Requires a private local owner created in the real registration UI. Never
// creates an environment or calls AWS; managed configuration must be blocked.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createHmac, timingSafeEqual } from "node:crypto";
const directory = process.argv[2];
if (!directory || !existsSync(path.join(directory, "ISOLATED_PRODUCT_DATABASE"))) throw new Error("Explicit isolated product directory required");
const env = JSON.parse(readFileSync(path.join(directory, "operator-env.json"), "utf8"));
if (env.WITHVIBE_ISOLATED_DEV !== "true" || env.API_HOST !== "127.0.0.1" || env.API_PORT !== "4001" || !env.DATABASE_URL.includes(encodeURIComponent(path.join(directory, "socket")))) throw new Error("Isolated target validation failed");
const owner = JSON.parse(readFileSync("/private/tmp/withvibe-local-owner.json", "utf8"));
const base = "http://127.0.0.1:4001/api";
const login = await fetch(`${base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: owner.email, password: owner.password }), redirect: "error" });
assert.equal(login.status, 200);
const cookie = login.headers.get("set-cookie")?.split(";")[0]; assert.ok(cookie);
const token = cookie.slice(cookie.indexOf("=") + 1); const [header, payload, signature] = token.split(".");
const expected = createHmac("sha256", env.INTERNAL_JWT_SECRET).update(`${header}.${payload}`).digest();
assert.ok(timingSafeEqual(expected, Buffer.from(signature, "base64url")), "Server must belong to this isolated session before any mutation check");
const request = (endpoint, init = {}) => fetch(`${base}${endpoint}`, { ...init, headers: { cookie, "content-type": "application/json", ...init.headers }, redirect: "error" });
const workspaces = await (await request("/workspaces")).json();
assert.equal(workspaces.memberships.length, 1); const id = workspaces.memberships[0].workspaceId;
assert.equal((await fetch(`${base}/workspaces/${id}/compute/managed`)).status, 401);
const optionsResponse = await request(`/workspaces/${id}/compute/managed`); assert.equal(optionsResponse.status, 200);
const options = await optionsResponse.json(); assert.equal(options.ready, false); assert.deepEqual(options.sizes, []);
const before = await (await request(`/workspaces/${id}/envs`)).json(); assert.equal(before.length, 0);
const refused = await request(`/workspaces/${id}/envs`, { method: "POST", body: JSON.stringify({ title: "Blocked managed admission verification", computeTarget: "fargate", fargateDestination: "managed", managedSizeId: "unapproved", routingMode: "subdomain" }) });
assert.equal(refused.status, 400);
const after = await (await request(`/workspaces/${id}/envs`)).json(); assert.equal(after.length, 0);
const usage = await (await request(`/workspaces/${id}/compute/managed/usage`)).json(); assert.deepEqual(usage.environments, []);
assert.equal((await request(`/workspaces/another-workspace/compute/managed`)).status, 403);
console.log(`Actual isolated product HTTP checks passed: real login/admin workspace, anonymous/cross-workspace refusal, missing-policy options, managed create refused without persisting env, actual empty usage. Workspace: http://localhost:3001/workspaces/${id}`);
