import assert from "node:assert/strict";
import { test } from "node:test";
import { consumeLoginLink, isValidEmail, requestLoginLink, LINKS_PER_EMAIL_PER_HOUR } from "./auth.ts";
import { D1Repo } from "./d1repo.ts";
import worker, { type Env } from "./index.ts";
import { createFakeD1 } from "./testing/fakeD1.ts";

const BASE = "http://localhost:8787";

function setup(overrides: Partial<Env> = {}) {
  const env: Env = { DB: createFakeD1(), DEV_MODE: "1", ...overrides };
  const call = async (path: string, init: RequestInit & { cookie?: string; csrf?: boolean; base?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (init.csrf !== false && init.method && init.method !== "GET") headers.set("x-uw-csrf", "1");
    if (init.body) headers.set("content-type", "application/json");
    const res = await worker.fetch!(new Request(`${init.base ?? BASE}${path}`, { ...init, headers }) as never, env, {} as never);
    return { res, body: (await res.json()) as Record<string, any> };
  };
  const login = async (email: string) => {
    const r = await call("/api/auth/request", { method: "POST", body: JSON.stringify({ email }) });
    assert.equal(r.res.status, 200, JSON.stringify(r.body));
    const token = new URL(r.body.devLink).hash.replace("#login=", "");
    const v = await call("/api/auth/verify", { method: "POST", body: JSON.stringify({ token }) });
    assert.equal(v.res.status, 200);
    const cookie = v.res.headers.get("set-cookie")!.split(";")[0];
    return { cookie, token };
  };
  return { env, call, login };
}

function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const { log, error } = console;
  console.log = () => {};
  console.error = process.env.DEBUG ? error : () => {};
  return fn().finally(() => {
    console.log = log;
    console.error = error;
  });
}

test("メールアドレスの形式チェック", () => {
  assert.equal(isValidEmail("a.b+c@example.co.jp"), true);
  for (const bad of ["", "a@", "@example.com", "a b@example.com", "a@example", "a@-x.com"]) {
    assert.equal(isValidEmail(bad), false, bad);
  }
});

test("ログイン → 監視登録 → 利用者ごとのデータ分離 → 退会", async () => {
  await quiet(async () => {
    const { call, login, env } = setup();

    assert.equal((await call("/api/me")).res.status, 401);
    assert.equal((await call("/api/monitors")).res.status, 401);

    // CSRF ヘッダーのない変更系は拒否
    const noCsrf = await call("/api/auth/request", { method: "POST", csrf: false, body: JSON.stringify({ email: "a@example.com" }) });
    assert.equal(noCsrf.res.status, 403);

    const alice = await login("Alice@Example.com");
    assert.match((await call("/api/auth/verify", { method: "POST", body: JSON.stringify({ token: alice.token }) })).body.error, /無効/, "リンクは 1 回限り");

    const me = await call("/api/me", { cookie: alice.cookie });
    assert.equal(me.body.user.email, "alice@example.com");
    assert.equal(me.body.user.plan, "free");

    const add = (cookie: string, url: string, intervalMin = 5) =>
      call("/api/monitors", { method: "POST", cookie, body: JSON.stringify({ name: "", url, intervalMin }) });
    assert.equal((await add(alice.cookie, "https://a.example/")).res.status, 201);
    assert.match((await add(alice.cookie, "https://b.example/", 1)).body.error, /5 分以上/);
    assert.match((await add(alice.cookie, "https://a.example")).body.error, /すでに/);
    assert.equal((await add(alice.cookie, "https://b.example/")).res.status, 201);
    assert.equal((await add(alice.cookie, "https://c.example/")).res.status, 201);
    assert.match((await add(alice.cookie, "https://d.example/")).body.error, /3 件まで/);
    // ALLOW_PRIVATE_HOSTS なしではローカルは不可
    const bob = await login("bob@example.com");
    assert.match((await add(bob.cookie, "http://127.0.0.1/")).body.error, /ローカル/);

    // 別の利用者からは見えず、消せない
    assert.equal((await call("/api/monitors", { cookie: bob.cookie })).body.monitors.length, 0);
    const aliceMonitors = (await call("/api/monitors", { cookie: alice.cookie })).body.monitors as { id: string }[];
    assert.equal(aliceMonitors.length, 3);
    await call(`/api/monitors/${aliceMonitors[0].id}`, { method: "DELETE", cookie: bob.cookie });
    assert.equal((await call("/api/monitors", { cookie: alice.cookie })).body.monitors.length, 3);

    // 通知設定
    const bad = await call("/api/settings", { method: "PUT", cookie: alice.cookie, body: JSON.stringify({ notifyEmail: true, webhookUrl: "https://evil.example/" }) });
    assert.equal(bad.res.status, 400);
    const ok = await call("/api/settings", {
      method: "PUT",
      cookie: alice.cookie,
      body: JSON.stringify({ notifyEmail: false, webhookUrl: "https://hooks.slack.com/services/T/B/x" }),
    });
    assert.equal(ok.res.status, 200);
    assert.equal((await call("/api/me", { cookie: alice.cookie })).body.user.notifyEmail, false);

    // ログアウトでセッションが無効になる
    await call("/api/auth/logout", { method: "POST", cookie: bob.cookie });
    assert.equal((await call("/api/me", { cookie: bob.cookie })).res.status, 401);

    // 退会でデータが消える
    assert.equal((await call("/api/me", { method: "DELETE", cookie: alice.cookie })).res.status, 200);
    assert.equal((await call("/api/me", { cookie: alice.cookie })).res.status, 401);
    assert.equal((await new D1Repo(env.DB).listMonitors()).length, 0);
  });
});

test("本番相当(localhost 以外・メール未設定)ではログインリンクを画面に返さない", async () => {
  await quiet(async () => {
    const { call } = setup({ DEV_MODE: "1" });
    // DEV_MODE が残っていても、localhost 以外ではリンクを返さない(メールはコンソール出力のみ)
    const r = await call("/api/auth/request", { method: "POST", base: "https://uptime.example.com", body: JSON.stringify({ email: "a@example.com" }) });
    assert.equal(r.body.devLink, undefined);

    const prod = setup({ DEV_MODE: undefined });
    const r2 = await prod.call("/api/auth/request", { method: "POST", body: JSON.stringify({ email: "a@example.com" }) });
    assert.equal(r2.body.devLink, undefined);
    assert.equal(r2.res.status, 503);
  });
});

test("メール設定済みなら Resend にログインリンクを送り、Secure Cookie を返す", async () => {
  const sent: { url: string; body: any; auth: string | null }[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    const { call } = setup({ DEV_MODE: undefined, RESEND_API_KEY: "test-key", MAIL_FROM: "監視 <a@mail.example>", APP_URL: "https://uptime.example.com" });
    const base = "https://uptime.example.com";
    const r = await call("/api/auth/request", { method: "POST", base, body: JSON.stringify({ email: "a@example.com" }) });
    assert.equal(r.res.status, 200);
    assert.equal(r.body.devLink, undefined);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "https://api.resend.com/emails");
    assert.equal(sent[0].auth, "Bearer test-key");
    const link = /https:\/\/uptime\.example\.com\/#login=([\w-]+)/.exec(sent[0].body.text)!;
    const v = await call("/api/auth/verify", { method: "POST", base, body: JSON.stringify({ token: link[1] }) });
    assert.match(v.res.headers.get("set-cookie")!, /HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("ログインリンクの期限切れと送信回数の制限", async () => {
  const db = createFakeD1();
  const t = Date.parse("2026-11-01T00:00:00Z");
  const r = await requestLoginLink(db, "a@example.com", "1.1.1.1", t);
  assert.equal(r.ok, true);
  const late = await consumeLoginLink(db, (r as { token: string }).token, t + 16 * 60_000);
  assert.equal(late.ok, false, "15 分を過ぎたら使えない");

  for (let i = 1; i < LINKS_PER_EMAIL_PER_HOUR; i++) await requestLoginLink(db, "a@example.com", "1.1.1.1", t + i);
  const over = await requestLoginLink(db, "a@example.com", "1.1.1.1", t + 100);
  assert.equal(over.ok, false);
  assert.equal((over as { status: number }).status, 429);
  assert.equal((await requestLoginLink(db, "a@example.com", "1.1.1.1", t + 61 * 60_000)).ok, true, "1 時間たてば送れる");
});

test("cron: 期限が来たものをチェックし、停止を持ち主の Webhook に通知する", async () => {
  await quiet(async () => {
    const { call, login, env } = setup({ MAX_CHECKS_PER_RUN: "10" });
    const alice = await login("alice@example.com");
    await call("/api/monitors", { method: "POST", cookie: alice.cookie, body: JSON.stringify({ name: "店", url: "https://shop.example/", intervalMin: 5 }) });
    await call("/api/settings", {
      method: "PUT",
      cookie: alice.cookie,
      body: JSON.stringify({ notifyEmail: true, webhookUrl: "https://discord.com/api/webhooks/1/abc" }),
    });

    const hooks: any[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).startsWith("https://discord.com/")) {
        hooks.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 204 });
      }
      return new Response("down", { status: 503 });
    }) as typeof fetch;
    const runCron = async () => {
      const waits: Promise<unknown>[] = [];
      await worker.scheduled!({ scheduledTime: Date.now(), cron: "* * * * *" } as never, env, { waitUntil: (p: Promise<unknown>) => waits.push(p) } as never);
      await Promise.all(waits);
    };
    try {
      await runCron();
      assert.equal(hooks.length, 0, "1 回目の失敗では通知しない");
      await runCron();
      assert.equal(hooks.length, 0, "次のチェック時刻前なので何もしない");
      // 時間がたったことにする
      const past = new Date(Date.now() - 6 * 60_000).toISOString();
      await env.DB.prepare("UPDATE monitors SET next_check_at = 0, last_checked_at = ?").bind(past).run();
      await runCron();
      assert.equal(hooks.length, 1);
      assert.match(hooks[0].content, /【停止】店/);
    } finally {
      globalThis.fetch = origFetch;
    }
    const events = (await call("/api/events", { cookie: alice.cookie })).body.events;
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "down");
    const [m] = (await call("/api/monitors", { cookie: alice.cookie })).body.monitors;
    assert.equal(m.status, "down");
    assert.equal(m.history.length, 2);
  });
});

test("D1Repo: 期限順の取り出しと、削除済みを復活させない保存", async () => {
  const db = createFakeD1();
  await db.prepare("INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@example.com', 'x')").run();
  const repo = new D1Repo(db, "u1");
  const base = { userId: "u1", name: "x", intervalMin: 5, status: "up" as const, failCount: 0, lastChangedAt: null, createdAt: "2026-11-01T00:00:00.000Z", history: [] };
  await repo.addMonitor({ ...base, id: "a", url: "https://a.example/", lastCheckedAt: "2026-11-01T00:10:00.000Z" });
  await repo.addMonitor({ ...base, id: "b", url: "https://b.example/", lastCheckedAt: "2026-11-01T00:00:00.000Z" });
  await repo.addMonitor({ ...base, id: "c", url: "https://c.example/", lastCheckedAt: "2026-11-01T00:59:00.000Z" });
  const due = await new D1Repo(db).listDueMonitors(Date.parse("2026-11-01T01:00:00.000Z"), 5);
  assert.deepEqual(due.map((m) => m.id), ["b", "a"]);
  assert.deepEqual((await new D1Repo(db).listDueMonitors(Date.parse("2026-11-01T01:00:00.000Z"), 1)).map((m) => m.id), ["b"]);

  await repo.removeMonitor("a");
  await repo.saveMonitor({ ...base, id: "a", url: "https://a.example/", lastCheckedAt: "2026-11-01T01:00:00.000Z" });
  assert.deepEqual((await repo.listMonitors()).map((m) => m.id), ["b", "c"]);

  // 他人の repo からは保存できない
  await assert.rejects(new D1Repo(db, "u2").saveMonitor({ ...base, id: "b", url: "https://b.example/", lastCheckedAt: null }));
});
