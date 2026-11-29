/**
 * メール送信と、利用者ごとの通知先への振り分け。
 * メールは Resend の HTTP API を使う(API キーは `wrangler secret put RESEND_API_KEY` で設定し、コードには書かない)。
 */
import { createWebhookNotifier, formatMessage, type Notifier } from "../src/core/notifier.ts";
import { validateWebhookUrl } from "../src/core/plan.ts";
import type { StatusEvent } from "../src/core/types.ts";
import { findUserById } from "./auth.ts";

export interface MailEnv {
  RESEND_API_KEY?: string;
  /** 差出人。例: "かんたん死活監視 <alert@example.com>"(Resend で認証したドメイン) */
  MAIL_FROM?: string;
  /** "1" のとき、メール送信の設定がなくてもコンソールに出すだけで成功扱いにする(ローカル開発用) */
  DEV_MODE?: string;
}

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export type Mailer = (mail: Mail) => Promise<void>;

export function mailConfigured(env: MailEnv): boolean {
  return Boolean(env.RESEND_API_KEY && env.MAIL_FROM);
}

export function createMailer(env: MailEnv, fetchFn: typeof fetch = fetch): Mailer {
  return async (mail) => {
    if (!mailConfigured(env)) {
      if (env.DEV_MODE === "1") {
        console.log(`[mail:dev] to=${mail.to} subject=${mail.subject}\n${mail.text}`);
        return;
      }
      throw new Error("メール送信が設定されていません(RESEND_API_KEY と MAIL_FROM)");
    }
    const res = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [mail.to], subject: mail.subject, text: mail.text }),
    });
    if (!res.ok) throw new Error(`mail failed: HTTP ${res.status}`);
  };
}

export function loginMail(to: string, link: string): Mail {
  return {
    to,
    subject: "【かんたん死活監視】ログインリンク",
    text: [
      "かんたん死活監視へのログインリンクです。15 分以内に開いてください(1 回だけ使えます)。",
      "",
      link,
      "",
      "このメールに心当たりがない場合は、何もせず破棄してください。",
    ].join("\n"),
  };
}

export function eventMail(to: string, e: StatusEvent, appUrl: string): Mail {
  const subject = e.kind === "down" ? `【停止】${e.monitorName}` : `【復旧】${e.monitorName}`;
  return {
    to,
    subject: `${subject} - かんたん死活監視`,
    text: `${formatMessage(e)}\n\n管理画面: ${appUrl}\n通知の設定は管理画面の「通知先」から変更できます。`,
  };
}

/**
 * イベントの持ち主の設定を見て、メール・Webhook に送る。
 * 送れなかったものはエラーにまとめて投げる(呼び出し側の service.ts が記録して監視は続ける)。
 */
export function createUserNotifier(db: D1Database, mailer: Mailer, appUrl: string, fetchFn: typeof fetch = fetch): Notifier {
  return {
    async notify(e) {
      const user = await findUserById(db, e.userId);
      if (!user) return;
      const jobs: Promise<void>[] = [];
      if (user.notifyEmail) jobs.push(mailer(eventMail(user.email, e, appUrl)));
      // 保存時に検査済みだが、送信前にも確認する
      if (user.webhookUrl && validateWebhookUrl(user.webhookUrl) === null) {
        jobs.push(createWebhookNotifier(user.webhookUrl, fetchFn).notify(e));
      }
      const results = await Promise.allSettled(jobs);
      const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => String(r.reason));
      if (errors.length > 0) throw new Error(`notify failed (user=${user.id}): ${errors.join(", ")}`);
    },
  };
}
