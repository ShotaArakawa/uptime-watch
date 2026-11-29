/**
 * Cloudflare Workers のエントリ。画面(静的アセット)・API・cron を 1 つの Worker で配信する。
 * - /api/*  : この fetch ハンドラが処理する(ログイン、監視対象、通知設定)
 * - それ以外: wrangler.toml の [assets] が dist/ の画面を返す(SPA)
 * - scheduled: cron で毎分起動し、期限が来た URL をチェックする
 *
 * 画面と API が同じオリジンなので、ログインは HttpOnly Cookie で扱い、CORS は許可しない。
 */
import { createHttpChecker } from "../src/core/check.ts";
import { createMonitor, PLANS, toPlan, validateTarget, validateWebhookUrl, type NewMonitorInput } from "../src/core/plan.ts";
import { runDueChecks } from "../src/core/service.ts";
import type { Monitor, StatusEvent } from "../src/core/types.ts";
import {
  clearSessionCookie,
  consumeLoginLink,
  deleteSession,
  deleteUser,
  purgeExpired,
  readCookie,
  requestLoginLink,
  SESSION_COOKIE,
  sessionCookie,
  updateNotificationSettings,
  userFromSession,
  type User,
} from "./auth.ts";
import { D1Repo } from "./d1repo.ts";
import { createMailer, createUserNotifier, loginMail, mailConfigured } from "./mail.ts";

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  /** "1" のとき localhost などへの監視を許可する(ローカル検証専用) */
  ALLOW_PRIVATE_HOSTS?: string;
  /** "1" のときメール未設定でもコンソール出力で済ませる(ローカル開発専用。本番では設定しない) */
  DEV_MODE?: string;
  /** 秘密情報。`wrangler secret put RESEND_API_KEY` で設定する */
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  /** 公開 URL(例 https://uptime.example.com)。メール内のリンクに使う */
  APP_URL?: string;
  /** cron 1 回でチェックする最大件数(Workers の外部リクエスト数の上限対策) */
  MAX_CHECKS_PER_RUN?: string;
}

/** 手動の「今すぐチェック」で、直近この時間内にチェックしたものは飛ばす(連打で外部に負荷をかけないため) */
const MANUAL_CHECK_MIN_AGE_MS = 60_000;
const TEST_NOTIFY_INTERVAL_MS = 30_000;
const lastTestNotify = new Map<string, number>();

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function appUrl(env: Env, req?: Request): string {
  if (env.APP_URL) return env.APP_URL.replace(/\/$/, "");
  return req ? new URL(req.url).origin : "";
}

function isLocalhost(req: Request): boolean {
  const h = new URL(req.url).hostname;
  return h === "localhost" || h === "127.0.0.1";
}

async function readJson<T>(req: Request): Promise<Partial<T> | null> {
  const text = await req.text();
  if (text.length > 10_000) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" ? (v as Partial<T>) : null;
  } catch {
    return null;
  }
}

function publicUser(user: User) {
  const plan = toPlan(user.plan);
  return { email: user.email, plan, limits: PLANS[plan], notifyEmail: user.notifyEmail, webhookUrl: user.webhookUrl ?? "" };
}

/** 「今すぐチェック」用: 直近にチェックしたものを除く */
class ManualCheckRepo extends D1Repo {
  private nowMs: number;

  constructor(db: D1Database, userId: string, nowMs: number) {
    super(db, userId);
    this.nowMs = nowMs;
  }
  override async listMonitors(): Promise<Monitor[]> {
    return (await super.listMonitors()).filter(
      (m) => !m.lastCheckedAt || this.nowMs - Date.parse(m.lastCheckedAt) >= MANUAL_CHECK_MIN_AGE_MS,
    );
  }
}

function checkerFor(env: Env) {
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "1";
  return createHttpChecker({ validateUrl: (u) => validateTarget(u, { allowPrivate }) });
}

async function handleApi(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  const now = Date.now();
  const secure = url.protocol === "https:";

  if (path === "/api/health") return json({ ok: true });

  // CSRF 対策: 変更系は独自ヘッダー必須(別サイトのフォームや単純リクエストからは付けられない)。
  // SameSite=Lax の Cookie と合わせて二重に防ぐ
  if (method !== "GET" && method !== "HEAD" && req.headers.get("x-uw-csrf") !== "1") {
    return json({ error: "不正なリクエストです" }, 403);
  }

  // ---- ログイン(未ログインでも呼べる) ----
  if (path === "/api/auth/request" && method === "POST") {
    const body = await readJson<{ email: string }>(req);
    if (typeof body?.email !== "string") return json({ error: "メールアドレスを入力してください" }, 400);
    const ip = req.headers.get("cf-connecting-ip");
    const result = await requestLoginLink(env.DB, body.email, ip, now);
    if (!result.ok) return json({ error: result.error }, result.status);
    const link = `${appUrl(env, req)}/#login=${result.token}`;
    const email = body.email.trim().toLowerCase();
    // ローカル開発でメール未設定なら、画面にリンクを返す(localhost のときだけ。本番では絶対に返さない)
    if (env.DEV_MODE === "1" && !mailConfigured(env) && isLocalhost(req)) {
      console.log(`[auth:dev] login link for ${email}: ${link}`);
      return json({ ok: true, devLink: link });
    }
    try {
      await createMailer(env)(loginMail(email, link));
    } catch (e) {
      console.error("[auth] login mail failed:", e);
      return json({ error: "メールを送信できませんでした。時間をおいてお試しください" }, 503);
    }
    return json({ ok: true });
  }

  if (path === "/api/auth/verify" && method === "POST") {
    const body = await readJson<{ token: string }>(req);
    const result = await consumeLoginLink(env.DB, typeof body?.token === "string" ? body.token : "", now);
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ user: publicUser(result.user) }, 200, { "set-cookie": sessionCookie(result.sessionToken, secure) });
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const token = readCookie(req, SESSION_COOKIE);
    if (token) await deleteSession(env.DB, token);
    return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(secure) });
  }

  // ---- ここから下はログイン必須 ----
  const user = await userFromSession(env.DB, readCookie(req, SESSION_COOKIE), now);
  if (!user) return json({ error: "ログインしてください" }, 401);
  const repo = new D1Repo(env.DB, user.id);
  const plan = toPlan(user.plan);

  if (path === "/api/me" && method === "GET") return json({ user: publicUser(user) });

  if (path === "/api/me" && method === "DELETE") {
    await deleteUser(env.DB, user);
    return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(secure) });
  }

  if (path === "/api/monitors" && method === "GET") {
    return json({ monitors: await repo.listMonitors() });
  }

  if (path === "/api/monitors" && method === "POST") {
    const body = await readJson<NewMonitorInput>(req);
    if (typeof body?.url !== "string") return json({ error: "URL は必須です" }, 400);
    const created = createMonitor(
      { name: typeof body.name === "string" ? body.name : "", url: body.url, intervalMin: Number(body.intervalMin ?? 5) },
      await repo.listMonitors(),
      plan,
      { allowPrivate: env.ALLOW_PRIVATE_HOSTS === "1", id: crypto.randomUUID(), userId: user.id, now: new Date(now) },
    );
    if (typeof created === "string") return json({ error: created }, 400);
    try {
      await repo.addMonitor(created);
    } catch {
      // 同時に同じ URL を登録した場合など(UNIQUE 制約)
      return json({ error: "この URL はすでに登録されています" }, 409);
    }
    return json({ monitor: created }, 201);
  }

  const del = path.match(/^\/api\/monitors\/([\w-]{1,64})$/);
  if (del && method === "DELETE") {
    await repo.removeMonitor(del[1]);
    return json({ ok: true });
  }

  if (path === "/api/check" && method === "POST") {
    const summary = await runDueChecks({
      repo: new ManualCheckRepo(env.DB, user.id, now),
      checker: checkerFor(env),
      notifier: createUserNotifier(env.DB, createMailer(env), appUrl(env, req)),
      force: true,
    });
    return json(summary);
  }

  if (path === "/api/events" && method === "GET") {
    return json({ events: await repo.listEvents() });
  }

  if (path === "/api/settings" && method === "PUT") {
    const body = await readJson<{ notifyEmail: boolean; webhookUrl: string }>(req);
    if (!body) return json({ error: "不正なリクエストです" }, 400);
    const webhookUrl = typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : "";
    const problem = validateWebhookUrl(webhookUrl);
    if (problem) return json({ error: problem }, 400);
    await updateNotificationSettings(env.DB, user.id, { notifyEmail: body.notifyEmail !== false, webhookUrl: webhookUrl || null });
    return json({ user: publicUser({ ...user, notifyEmail: body.notifyEmail !== false, webhookUrl: webhookUrl || null }) });
  }

  if (path === "/api/settings/test" && method === "POST") {
    const last = lastTestNotify.get(user.id) ?? 0;
    if (now - last < TEST_NOTIFY_INTERVAL_MS) return json({ error: "テスト送信は 30 秒に 1 回までです" }, 429);
    lastTestNotify.set(user.id, now);
    const event: StatusEvent = {
      id: crypto.randomUUID(),
      userId: user.id,
      kind: "recovered",
      monitorId: "test",
      monitorName: "テスト通知",
      url: appUrl(env, req),
      at: new Date(now).toISOString(),
      detail: "通知先の設定を確認するためのテストです",
    };
    try {
      await createUserNotifier(env.DB, createMailer(env), appUrl(env, req)).notify(event);
    } catch (e) {
      console.error("[notify:test]", e);
      return json({ error: "送信に失敗した通知先があります。Webhook URL を確認してください" }, 502);
    }
    return json({ ok: true });
  }

  return json({ error: "not found" }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(req, env);
      } catch (e) {
        console.error("[api] unexpected error:", e);
        return json({ error: "サーバーでエラーが起きました" }, 500);
      }
    }
    // 通常は [assets] が先に返すのでここには来ない(run_worker_first は /api/* のみ)
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response("not found", { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    const maxPerRun = Math.max(1, Number(env.MAX_CHECKS_PER_RUN ?? 10) || 10);
    ctx.waitUntil(
      (async () => {
        const s = await runDueChecks({
          repo: new D1Repo(env.DB),
          checker: checkerFor(env),
          notifier: createUserNotifier(env.DB, createMailer(env), appUrl(env)),
          maxPerRun,
        });
        console.log(`[cron] checked=${s.checked} events=${s.events.length}`);
        if (new Date(controller.scheduledTime).getUTCMinutes() === 0) await purgeExpired(env.DB, Date.now());
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
