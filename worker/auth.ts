/**
 * メールのログインリンク方式(パスワードなし)の認証。
 *
 * 1. requestLoginLink: メールアドレス宛てに 1 回限り・15 分有効のトークンを発行する
 * 2. consumeLoginLink: リンクのトークンを確認し、初回ならユーザーを作り、セッションを発行する
 * 3. セッションは HttpOnly Cookie。D1 にはトークンの SHA-256 だけを保存する
 *
 * パスワード方式にしない理由: Workers 無料プランの CPU 時間(10ms)では安全な強度のパスワードハッシュが
 * 回せないこと、メールアドレスの持ち主確認を兼ねられる(他人のアドレスに通知を送りつけられない)こと。
 */

export const LOGIN_TOKEN_TTL_MS = 15 * 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
export const SESSION_COOKIE = "uw_session";
/** 1 時間あたりのログインリンク送信上限 */
export const LINKS_PER_EMAIL_PER_HOUR = 5;
export const LINKS_PER_IP_PER_HOUR = 20;

export interface User {
  id: string;
  email: string;
  plan: string;
  notifyEmail: boolean;
  webhookUrl: string | null;
  createdAt: string;
}

interface UserRow {
  id: string;
  email: string;
  plan: string;
  notify_email: number;
  webhook_url: string | null;
  created_at: string;
}

function toUser(r: UserRow): User {
  return {
    id: r.id,
    email: r.email,
    plan: r.plan,
    notifyEmail: r.notify_email === 1,
    webhookUrl: r.webhook_url,
    createdAt: r.created_at,
  };
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** 実用上の簡易チェック(厳密な RFC 準拠ではない)。実在確認はログインリンクで行う */
export function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@"<>(),;:\\[\]]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email);
}

export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type LoginRequestResult = { ok: true; token: string } | { ok: false; error: string; status: number };

export async function requestLoginLink(db: D1Database, rawEmail: string, ip: string | null, now: number): Promise<LoginRequestResult> {
  const email = normalizeEmail(rawEmail);
  if (!isValidEmail(email)) return { ok: false, error: "メールアドレスの形式が正しくありません", status: 400 };

  const since = now - 60 * 60_000;
  const byEmail = await db
    .prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE email = ? AND created_at > ?")
    .bind(email, since)
    .first<{ n: number }>();
  if ((byEmail?.n ?? 0) >= LINKS_PER_EMAIL_PER_HOUR) {
    return { ok: false, error: "ログインリンクの送信が多すぎます。しばらく待ってからお試しください", status: 429 };
  }
  if (ip) {
    const byIp = await db
      .prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE ip = ? AND created_at > ?")
      .bind(ip, since)
      .first<{ n: number }>();
    if ((byIp?.n ?? 0) >= LINKS_PER_IP_PER_HOUR) {
      return { ok: false, error: "ログインリンクの送信が多すぎます。しばらく待ってからお試しください", status: 429 };
    }
  }

  const token = randomToken();
  await db
    .prepare("INSERT INTO login_tokens (token_hash, email, ip, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), email, ip, now + LOGIN_TOKEN_TTL_MS, now)
    .run();
  return { ok: true, token };
}

export type ConsumeResult = { ok: true; user: User; sessionToken: string } | { ok: false; error: string };

export async function consumeLoginLink(db: D1Database, token: string, now: number): Promise<ConsumeResult> {
  const invalid: ConsumeResult = { ok: false, error: "ログインリンクが無効か、期限切れです。もう一度メールを送ってください" };
  if (!token || token.length > 200) return invalid;
  const hash = await sha256Hex(token);
  // 使用済みにするのと同時に取り出す(同じリンクを 2 回使えないように)
  const row = await db
    .prepare("UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email")
    .bind(now, hash, now)
    .first<{ email: string }>();
  if (!row) return invalid;

  let user = await findUserByEmail(db, row.email);
  if (!user) {
    await db
      .prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING")
      .bind(crypto.randomUUID(), row.email, new Date(now).toISOString())
      .run();
    user = await findUserByEmail(db, row.email);
    if (!user) return invalid;
  }

  const sessionToken = randomToken();
  await db
    .prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(sessionToken), user.id, now + SESSION_TTL_MS, now)
    .run();
  return { ok: true, user, sessionToken };
}

export async function findUserByEmail(db: D1Database, email: string): Promise<User | null> {
  const r = await db.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>();
  return r ? toUser(r) : null;
}

export async function findUserById(db: D1Database, id: string): Promise<User | null> {
  const r = await db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
  return r ? toUser(r) : null;
}

export async function userFromSession(db: D1Database, sessionToken: string | null, now: number): Promise<User | null> {
  if (!sessionToken || sessionToken.length > 200) return null;
  const r = await db
    .prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .bind(await sha256Hex(sessionToken), now)
    .first<UserRow>();
  return r ? toUser(r) : null;
}

export async function deleteSession(db: D1Database, sessionToken: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(sessionToken)).run();
}

/** 退会: その利用者のデータをすべて消す */
export async function deleteUser(db: D1Database, user: User): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM events WHERE user_id = ?").bind(user.id),
    db.prepare("DELETE FROM monitors WHERE user_id = ?").bind(user.id),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
    db.prepare("DELETE FROM login_tokens WHERE email = ?").bind(user.email),
    db.prepare("DELETE FROM users WHERE id = ?").bind(user.id),
  ]);
}

export async function updateNotificationSettings(
  db: D1Database,
  userId: string,
  settings: { notifyEmail: boolean; webhookUrl: string | null },
): Promise<void> {
  await db
    .prepare("UPDATE users SET notify_email = ?, webhook_url = ? WHERE id = ?")
    .bind(settings.notifyEmail ? 1 : 0, settings.webhookUrl, userId)
    .run();
}

/** 期限切れのセッション・ログインリンクを掃除する(cron から 1 時間に 1 回) */
export async function purgeExpired(db: D1Database, now: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
    // 送信回数の制限に使うので 1 日は残す
    db.prepare("DELETE FROM login_tokens WHERE created_at <= ?").bind(now - 24 * 60 * 60_000),
  ]);
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

export function sessionCookie(token: string, secure: boolean, maxAgeSec = SESSION_TTL_MS / 1000): string {
  const attrs = [`${SESSION_COOKIE}=${token}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSec}`];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  return sessionCookie("", secure, 0);
}
