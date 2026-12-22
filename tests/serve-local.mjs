#!/usr/bin/env node
/**
 * Serve the real worker on localhost, over a temporary database, so the HTTP suites in this repo can
 * run without Cloudflare, staging or production.
 *
 *   node tests/serve-local.mjs 8787
 *   BASE=http://127.0.0.1:8787 TR_SECRET_KEY=... ADMIN_TOKEN=... node tests/critical.mjs
 *
 * It is a test server and nothing else: one database in the OS temp directory, deleted on exit.
 */
import { createServer } from "node:http";
import { makeEnv } from "./harness.mjs";
import worker from "../_worker.js";

const port = Number(process.argv[2] || 8787);
const h = makeEnv({
  // The suites create several accounts from one address and fund them generously; the production
  // numbers would (correctly) stop them. These overrides exist only in this process.
  SIGNUP_IP_CAP: "1000",
  SURVEY_WALL_OPEN: process.env.WALL || "1",
  TR_MAX_POINTS: "250000",
  TR_DAILY_POINTS_CAP: "1000000",
  TR_MAX_PER_HOUR: "1000",
});

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const url = `http://127.0.0.1:${port}${req.url}`;
  const headers = { ...req.headers };
  delete headers.host;
  if (!headers["cf-connecting-ip"]) headers["cf-connecting-ip"] = "41.65.100.7";
  const request = new Request(url, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    redirect: "manual",
  });
  request.cf = { asn: 36935, asOrganization: "Vodafone Egypt", country: "EG" };
  const out = await worker.fetch(request, h.env, { waitUntil() {}, passThroughOnException() {} });
  res.statusCode = out.status;
  out.headers.forEach((v, k) => {
    if (k.toLowerCase() === "set-cookie") return;
    res.setHeader(k, v);
  });
  const cookies = out.headers.getSetCookie ? out.headers.getSetCookie() : [];
  if (cookies.length) res.setHeader("set-cookie", cookies);
  const buf = Buffer.from(await out.arrayBuffer());
  res.end(buf);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`mintkash test server on http://127.0.0.1:${port} (temporary database)`);
});

const stop = () => { try { server.close(); } catch (_) {} h.close(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
