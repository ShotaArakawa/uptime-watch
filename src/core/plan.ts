import type { Monitor } from "./types.ts";

export type Plan = "free" | "pro";

export interface PlanLimit {
  label: string;
  maxMonitors: number;
  /** 設定できる最短のチェック間隔(分) */
  minIntervalMin: number;
}

export const PLANS: Record<Plan, PlanLimit> = {
  free: { label: "無料", maxMonitors: 3, minIntervalMin: 5 },
  // 課金は未実装。デモモードの切り替えと、将来の有料プランのための定義
  pro: { label: "有料(準備中)", maxMonitors: 50, minIntervalMin: 1 },
};

export function toPlan(value: string | null | undefined): Plan {
  return value === "pro" ? "pro" : "free";
}

export const INTERVAL_CHOICES = [1, 5, 10, 30, 60];

export interface NewMonitorInput {
  name: string;
  url: string;
  intervalMin: number;
}

export interface TargetOptions {
  /** localhost やプライベート IP を許可するか(ローカル検証用。本番では false) */
  allowPrivate: boolean;
}

/** 監視先 URL の検査。問題があればエラーメッセージを返す */
export function validateTarget(raw: string, options: TargetOptions): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return "URL の形式が正しくありません(https:// から入力してください)";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "http または https の URL のみ監視できます";
  }
  if (url.username || url.password) {
    return "ID・パスワード入りの URL は登録できません";
  }
  if (!options.allowPrivate && isPrivateHost(url.hostname)) {
    return "社内・ローカルのアドレスは監視できません";
  }
  return null;
}

/**
 * SSRF 対策の判定(ホスト名の文字列で判断する)。
 * 10 進数表記などの IPv4(例 2130706433)は URL の解析時に 127.0.0.1 へ正規化されるのでここで弾ける。
 * 名前解決後の IP までは見ていない。Workers の fetch は Cloudflare の外側から出ていくため
 * 運営者の内部ネットワークには届かないが、リダイレクト先は check.ts で毎回この判定をかける。
 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  if (h.includes(":")) {
    // IPv6。IPv4 埋め込み(::ffff:127.0.0.1 → ::ffff:7f00:1)は IPv4 として判定する
    const mapped = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      return isPrivateHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return h === "::" || h === "::1" || h.startsWith("::ffff:") || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  }
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** 通知用 Webhook として受け付けるホスト(任意の URL に POST させないため) */
export const WEBHOOK_HOSTS = ["hooks.slack.com", "discord.com", "discordapp.com"];

/** 通知先 Webhook URL の検査。空文字は「未設定」として OK */
export function validateWebhookUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Webhook URL の形式が正しくありません";
  }
  if (url.protocol !== "https:") return "Webhook URL は https:// で始まるものだけ使えます";
  if (!WEBHOOK_HOSTS.includes(url.hostname)) {
    return "Webhook は Slack(hooks.slack.com)か Discord(discord.com)の URL のみ対応しています";
  }
  if (url.hostname !== "hooks.slack.com" && !url.pathname.startsWith("/api/webhooks/")) {
    return "Discord の Webhook URL は https://discord.com/api/webhooks/... の形式です";
  }
  return null;
}

/** 入力を検査して新しい監視対象を作る。エラー時は文字列を返す */
export function createMonitor(
  input: NewMonitorInput,
  existing: Monitor[],
  plan: Plan,
  options: TargetOptions & { id: string; userId: string; now: Date },
): Monitor | string {
  const limit = PLANS[plan];
  if (existing.length >= limit.maxMonitors) {
    return `${limit.label}プランで監視できるのは ${limit.maxMonitors} 件までです`;
  }
  const error = validateTarget(input.url, options);
  if (error) return error;
  const url = new URL(input.url.trim()).toString();
  if (existing.some((m) => m.url === url)) return "この URL はすでに登録されています";
  if (!INTERVAL_CHOICES.includes(input.intervalMin)) return "チェック間隔が不正です";
  if (input.intervalMin < limit.minIntervalMin) {
    return `${limit.label}プランのチェック間隔は ${limit.minIntervalMin} 分以上です`;
  }
  const name = input.name.trim() || new URL(url).hostname;
  if (name.length > 80) return "名前は 80 文字以内にしてください";
  if (url.length > 2000) return "URL が長すぎます";
  return {
    id: options.id,
    userId: options.userId,
    name,
    url,
    intervalMin: input.intervalMin,
    status: "pending",
    failCount: 0,
    lastCheckedAt: null,
    lastChangedAt: null,
    createdAt: options.now.toISOString(),
    history: [],
  };
}
