/**
 * MonitorRepo の D1 実装。
 * - userId を渡すと、その利用者のデータだけを読み書きする(画面からの API 用)
 * - userId なしは全利用者が対象(cron 用。削除はできない)
 */
import { EVENT_LIMIT, type MonitorRepo } from "../src/core/repo.ts";
import { isDue } from "../src/core/status.ts";
import type { CheckResult, Monitor, MonitorStatus, StatusEvent } from "../src/core/types.ts";

interface MonitorRow {
  id: string;
  user_id: string;
  name: string;
  url: string;
  interval_min: number;
  status: string;
  fail_count: number;
  last_checked_at: string | null;
  last_changed_at: string | null;
  created_at: string;
  history: string;
}

interface EventRow {
  id: string;
  user_id: string;
  monitor_id: string;
  kind: string;
  monitor_name: string;
  url: string;
  at: string;
  detail: string;
}

const MONITOR_COLUMNS =
  "id, user_id, name, url, interval_min, status, fail_count, last_checked_at, last_changed_at, created_at, history";

function toMonitor(r: MonitorRow): Monitor {
  let history: CheckResult[] = [];
  try {
    history = JSON.parse(r.history) as CheckResult[];
  } catch {
    // 壊れた履歴は捨てる(監視自体は続ける)
  }
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    url: r.url,
    intervalMin: r.interval_min,
    status: r.status as MonitorStatus,
    failCount: r.fail_count,
    lastCheckedAt: r.last_checked_at,
    lastChangedAt: r.last_changed_at,
    createdAt: r.created_at,
    history,
  };
}

function toEvent(r: EventRow): StatusEvent {
  return {
    id: r.id,
    userId: r.user_id,
    kind: r.kind as StatusEvent["kind"],
    monitorId: r.monitor_id,
    monitorName: r.monitor_name,
    url: r.url,
    at: r.at,
    detail: r.detail,
  };
}

/** 次にチェックする時刻。isDue と同じく 5 秒の余裕を持たせる */
export function nextCheckAt(m: Monitor): number {
  if (!m.lastCheckedAt) return 0;
  return Date.parse(m.lastCheckedAt) + m.intervalMin * 60_000 - 5_000;
}

export class D1Repo implements MonitorRepo {
  private db: D1Database;
  private userId?: string;

  constructor(db: D1Database, userId?: string) {
    this.db = db;
    this.userId = userId;
  }

  async listMonitors(): Promise<Monitor[]> {
    const stmt = this.userId
      ? this.db.prepare(`SELECT ${MONITOR_COLUMNS} FROM monitors WHERE user_id = ? ORDER BY created_at, id`).bind(this.userId)
      : this.db.prepare(`SELECT ${MONITOR_COLUMNS} FROM monitors ORDER BY created_at, id`);
    const { results } = await stmt.all<MonitorRow>();
    return results.map(toMonitor);
  }

  async listDueMonitors(nowMs: number, limit: number): Promise<Monitor[]> {
    const where = this.userId ? "WHERE next_check_at <= ? AND user_id = ?" : "WHERE next_check_at <= ?";
    const binds: unknown[] = this.userId ? [nowMs, this.userId, limit] : [nowMs, limit];
    const { results } = await this.db
      .prepare(`SELECT ${MONITOR_COLUMNS} FROM monitors ${where} ORDER BY next_check_at, id LIMIT ?`)
      .bind(...binds)
      .all<MonitorRow>();
    // 念のため判定ロジックと二重に確認する
    return results.map(toMonitor).filter((m) => isDue(m, nowMs));
  }

  async addMonitor(m: Monitor): Promise<void> {
    this.assertOwner(m.userId);
    await this.db
      .prepare(
        `INSERT INTO monitors (${MONITOR_COLUMNS}, next_check_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        m.id,
        m.userId,
        m.name,
        m.url,
        m.intervalMin,
        m.status,
        m.failCount,
        m.lastCheckedAt,
        m.lastChangedAt,
        m.createdAt,
        JSON.stringify(m.history),
        nextCheckAt(m),
      )
      .run();
  }

  async saveMonitor(m: Monitor): Promise<void> {
    this.assertOwner(m.userId);
    // UPDATE のみ。チェック中に削除されたものは 0 件更新で終わる(復活させない)
    await this.db
      .prepare(
        `UPDATE monitors SET name = ?, interval_min = ?, status = ?, fail_count = ?, last_checked_at = ?,
           last_changed_at = ?, history = ?, next_check_at = ?
         WHERE id = ? AND user_id = ?`,
      )
      .bind(
        m.name,
        m.intervalMin,
        m.status,
        m.failCount,
        m.lastCheckedAt,
        m.lastChangedAt,
        JSON.stringify(m.history),
        nextCheckAt(m),
        m.id,
        m.userId,
      )
      .run();
  }

  async removeMonitor(id: string): Promise<void> {
    if (!this.userId) throw new Error("利用者を指定しない D1Repo からは削除できません");
    await this.db.prepare("DELETE FROM monitors WHERE id = ? AND user_id = ?").bind(id, this.userId).run();
  }

  async listEvents(): Promise<StatusEvent[]> {
    const stmt = this.userId
      ? this.db.prepare("SELECT * FROM events WHERE user_id = ? ORDER BY at DESC, id LIMIT ?").bind(this.userId, EVENT_LIMIT)
      : this.db.prepare("SELECT * FROM events ORDER BY at DESC, id LIMIT ?").bind(EVENT_LIMIT);
    const { results } = await stmt.all<EventRow>();
    return results.map(toEvent);
  }

  async addEvent(e: StatusEvent): Promise<void> {
    this.assertOwner(e.userId);
    await this.db.batch([
      this.db
        .prepare(
          "INSERT INTO events (id, user_id, monitor_id, kind, monitor_name, url, at, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(e.id, e.userId, e.monitorId, e.kind, e.monitorName, e.url, e.at, e.detail),
      // 利用者ごとに新しい EVENT_LIMIT 件だけ残す
      this.db
        .prepare(
          `DELETE FROM events WHERE user_id = ? AND id NOT IN (
             SELECT id FROM events WHERE user_id = ? ORDER BY at DESC, id LIMIT ?)`,
        )
        .bind(e.userId, e.userId, EVENT_LIMIT),
    ]);
  }

  private assertOwner(userId: string) {
    if (this.userId && userId !== this.userId) throw new Error("他の利用者のデータは操作できません");
  }
}
