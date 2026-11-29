import { createMockChecker } from "./core/check.ts";
import { consoleNotifier } from "./core/notifier.ts";
import { createMonitor, type NewMonitorInput, type Plan, type PlanLimit } from "./core/plan.ts";
import { MemoryRepo, type RepoSnapshot } from "./core/repo.ts";
import { runDueChecks, type RunSummary } from "./core/service.ts";
import type { Monitor, StatusEvent } from "./core/types.ts";

export interface Snapshot {
  monitors: Monitor[];
  events: StatusEvent[];
}

/**
 * 画面から見たデータの出入り口。
 * - LocalApi: ブラウザ内で完結するデモ(localStorage 保存 + 模擬チェッカー)
 * - HttpApi: Workers の /api を呼ぶ(本番ビルド、または npm run dev:api)
 */
export interface MonitorApi {
  readonly mode: "local" | "http";
  load(): Promise<Snapshot>;
  /** 失敗時はエラーメッセージを返す */
  add(input: NewMonitorInput, plan: Plan): Promise<string | null>;
  remove(id: string): Promise<void>;
  checkAll(force: boolean): Promise<RunSummary>;
}

interface LocalState extends RepoSnapshot {
  simulatedDown: string[];
}

const KEY = "uptime-watch:v1";
const LOCAL_USER = "local";

export class LocalApi implements MonitorApi {
  readonly mode = "local";
  private state: LocalState;
  private repo: MemoryRepo;

  constructor() {
    this.state = loadLocal();
    const { monitors, events } = this.state;
    this.repo = new MemoryRepo({ monitors, events }, (snapshot) => {
      // simulatedDown は repo の外で持つので、monitors と events だけ取り込む
      this.state = { ...this.state, monitors: snapshot.monitors, events: snapshot.events };
      saveLocal(this.state);
    });
  }

  async load() {
    return { monitors: await this.repo.listMonitors(), events: await this.repo.listEvents() };
  }

  async add(input: NewMonitorInput, plan: Plan) {
    const created = createMonitor(input, await this.repo.listMonitors(), plan, {
      // デモは実際に通信しないので、ローカルのアドレスも登録できるようにしている
      allowPrivate: true,
      id: crypto.randomUUID(),
      userId: LOCAL_USER,
      now: new Date(),
    });
    if (typeof created === "string") return created;
    await this.repo.addMonitor(created);
    return null;
  }

  async remove(id: string) {
    this.setSimulatedDown(id, false);
    await this.repo.removeMonitor(id);
  }

  checkAll(force: boolean) {
    const monitors = this.state.monitors;
    const downUrls = new Set(monitors.filter((m) => this.state.simulatedDown.includes(m.id)).map((m) => m.url));
    return runDueChecks({
      repo: this.repo,
      checker: createMockChecker((url) => downUrls.has(url)),
      notifier: consoleNotifier,
      force,
    });
  }

  /** デモ専用: 障害を起こしたことにする */
  setSimulatedDown(id: string, down: boolean) {
    const rest = this.state.simulatedDown.filter((x) => x !== id);
    this.state = { ...this.state, simulatedDown: down ? [...rest, id] : rest };
    saveLocal(this.state);
  }

  isSimulatedDown(id: string) {
    return this.state.simulatedDown.includes(id);
  }
}

function loadLocal(): LocalState {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LocalState>;
      // 旧バージョンの保存データには userId がないので補う
      const monitors = (parsed.monitors ?? []).map((m) => ({ ...m, userId: m.userId ?? LOCAL_USER }));
      const events = (parsed.events ?? []).map((e) => ({ ...e, userId: e.userId ?? LOCAL_USER }));
      return { monitors, events, simulatedDown: parsed.simulatedDown ?? [] };
    }
  } catch {
    // 壊れたデータは捨てて初期状態から始める
  }
  return { monitors: seedMonitors(), events: [], simulatedDown: [] };
}

function saveLocal(state: LocalState) {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    // 容量超過やプライベートモードでは保存しない(動作は続ける)
  }
}

function seedMonitors(): Monitor[] {
  const now = new Date();
  const seeds: NewMonitorInput[] = [
    { name: "公式サイト", url: "https://example.com/", intervalMin: 5 },
    { name: "予約ページ", url: "https://reserve.example.com/", intervalMin: 5 },
  ];
  const list: Monitor[] = [];
  for (const s of seeds) {
    const m = createMonitor(s, list, "free", { allowPrivate: true, id: crypto.randomUUID(), userId: LOCAL_USER, now });
    if (typeof m !== "string") list.push(m);
  }
  return list;
}

/** ログインが切れている(401)ことを画面に伝えるためのエラー */
export class AuthRequiredError extends Error {
  constructor() {
    super("ログインしてください");
  }
}

export interface Account {
  email: string;
  plan: Plan;
  limits: PlanLimit;
  notifyEmail: boolean;
  webhookUrl: string;
}

export interface NotificationSettings {
  notifyEmail: boolean;
  webhookUrl: string;
}

export class HttpApi implements MonitorApi {
  readonly mode = "http";
  private base: string;

  constructor(base = "") {
    this.base = base.replace(/\/$/, "");
  }

  async load() {
    const [m, e] = await Promise.all([
      this.request<{ monitors: Monitor[] }>("GET", "/api/monitors"),
      this.request<{ events: StatusEvent[] }>("GET", "/api/events"),
    ]);
    return { monitors: m.monitors, events: e.events };
  }

  async add(input: NewMonitorInput) {
    try {
      await this.request("POST", "/api/monitors", input);
      return null;
    } catch (e) {
      if (e instanceof AuthRequiredError) throw e;
      return (e as Error).message;
    }
  }

  async remove(id: string) {
    await this.request("DELETE", `/api/monitors/${encodeURIComponent(id)}`);
  }

  async checkAll() {
    return this.request<RunSummary>("POST", "/api/check");
  }

  // ---- アカウント ----

  /** 未ログインなら null */
  async me(): Promise<Account | null> {
    try {
      return (await this.request<{ user: Account }>("GET", "/api/me")).user;
    } catch (e) {
      if (e instanceof AuthRequiredError) return null;
      throw e;
    }
  }

  /** ログインリンクをメールで送る。ローカル開発時だけ devLink が返る */
  async requestLogin(email: string): Promise<{ devLink?: string }> {
    return this.request("POST", "/api/auth/request", { email });
  }

  async verifyLogin(token: string): Promise<Account> {
    return (await this.request<{ user: Account }>("POST", "/api/auth/verify", { token })).user;
  }

  async logout(): Promise<void> {
    await this.request("POST", "/api/auth/logout");
  }

  async deleteAccount(): Promise<void> {
    await this.request("DELETE", "/api/me");
  }

  async saveSettings(settings: NotificationSettings): Promise<Account> {
    return (await this.request<{ user: Account }>("PUT", "/api/settings", settings)).user;
  }

  async testNotify(): Promise<void> {
    await this.request("POST", "/api/settings/test");
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (method !== "GET") headers["x-uw-csrf"] = "1";
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers,
      credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (res.status === 401) throw new AuthRequiredError();
    if (!res.ok) throw new Error(data.error ?? `通信に失敗しました(HTTP ${res.status})`);
    return data;
  }
}

/**
 * デモモード(ブラウザ内で完結)は `npm run dev`(--mode demo)のときだけ。
 * 本番ビルドと `npm run dev:api` は同じオリジンの /api を使う
 */
export function createApi(): MonitorApi {
  if (import.meta.env.VITE_DEMO === "1") return new LocalApi();
  return new HttpApi(import.meta.env.VITE_API_BASE ?? "");
}
