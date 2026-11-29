import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AuthRequiredError, createApi, HttpApi, LocalApi, type Account, type MonitorApi, type Snapshot } from "./api.ts";
import { INTERVAL_CHOICES, PLANS, type Plan } from "./core/plan.ts";
import { averageResponseMs, uptimePercent } from "./core/status.ts";
import type { Monitor, MonitorStatus } from "./core/types.ts";

/** 画面を開いている間の更新間隔。本番のチェック自体は Workers の cron が行う */
const REFRESH_MS = 30_000;
const SETTINGS_KEY = "uptime-watch:settings";

const STATUS_LABEL: Record<MonitorStatus, string> = { up: "正常", down: "停止", pending: "確認待ち" };

function formatTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function App() {
  const api = useMemo(createApi, []);
  return api instanceof LocalApi ? <DemoApp api={api} /> : <LiveApp api={api as HttpApi} />;
}

// ---------------------------------------------------------------- デモモード

interface DemoSettings {
  plan: Plan;
  email: string;
  webhook: string;
}

const DEFAULT_DEMO_SETTINGS: DemoSettings = { plan: "free", email: "", webhook: "" };

function loadDemoSettings(): DemoSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...DEFAULT_DEMO_SETTINGS, ...(JSON.parse(raw) as Partial<DemoSettings>) } : DEFAULT_DEMO_SETTINGS;
  } catch {
    return DEFAULT_DEMO_SETTINGS;
  }
}

function DemoApp({ api }: { api: LocalApi }) {
  const [settings, setSettings] = useState<DemoSettings>(loadDemoSettings);

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // 保存できなくても画面は使える
    }
  }, [settings]);

  return (
    <Shell
      badge={<span className="mode mode-local">デモモード(ブラウザ内で模擬チェック)</span>}
      side={
        <label className="plan">
          <input
            type="checkbox"
            checked={settings.plan === "pro"}
            onChange={(e) => setSettings({ ...settings, plan: e.target.checked ? "pro" : "free" })}
          />
          有料プラン(モック)
        </label>
      }
    >
      <Dashboard
        api={api}
        plan={settings.plan}
        autoCheck
        aside={
          <section className="panel">
            <h2>通知先</h2>
            <label className="stack">
              メール
              <input
                type="email"
                value={settings.email}
                placeholder="you@example.com"
                onChange={(e) => setSettings({ ...settings, email: e.target.value })}
              />
            </label>
            <label className="stack">
              Slack / Discord の Webhook URL
              <input
                value={settings.webhook}
                placeholder="https://hooks.slack.com/..."
                onChange={(e) => setSettings({ ...settings, webhook: e.target.value })}
              />
            </label>
            <p className="muted small">デモモードでは実際には送信しません(通知はコンソール出力のモック)。</p>
          </section>
        }
      />
    </Shell>
  );
}

// ---------------------------------------------------------------- 本番(ログインあり)

function LiveApp({ api }: { api: HttpApi }) {
  /** undefined = 確認中 */
  const [account, setAccount] = useState<Account | null | undefined>(undefined);
  const [loginError, setLoginError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // メールのログインリンク(/#login=トークン)から来た場合
      const m = window.location.hash.match(/^#login=([\w-]+)$/);
      if (m) {
        history.replaceState(null, "", window.location.pathname + window.location.search);
        try {
          const user = await api.verifyLogin(m[1]);
          if (!cancelled) setAccount(user);
          return;
        } catch (e) {
          if (!cancelled) setLoginError(errorMessage(e));
        }
      }
      try {
        const user = await api.me();
        if (!cancelled) setAccount(user);
      } catch (e) {
        if (!cancelled) {
          setLoginError(`サーバーに接続できませんでした: ${errorMessage(e)}`);
          setAccount(null);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api]);

  if (account === undefined) {
    return (
      <Shell>
        <p className="muted">読み込み中…</p>
      </Shell>
    );
  }

  if (account === null) {
    return (
      <Shell>
        <LoginView api={api} initialError={loginError} />
      </Shell>
    );
  }

  return (
    <Shell
      side={
        <span className="account">
          <span className="muted small">{account.email}</span>
          <button
            type="button"
            className="link"
            onClick={async () => {
              await api.logout().catch(() => {});
              setAccount(null);
            }}
          >
            ログアウト
          </button>
        </span>
      }
    >
      <Dashboard
        api={api}
        plan={account.plan}
        onAuthLost={() => setAccount(null)}
        aside={
          <>
            <NotificationPanel api={api} account={account} onSaved={setAccount} />
            <AccountPanel api={api} onDeleted={() => setAccount(null)} />
          </>
        }
      />
    </Shell>
  );
}

function LoginView({ api, initialError }: { api: HttpApi; initialError: string | null }) {
  const [email, setEmail] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [state, setState] = useState<{ kind: "idle" | "sending" | "sent"; devLink?: string }>({ kind: "idle" });
  const [error, setError] = useState<string | null>(initialError);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setState({ kind: "sending" });
    try {
      const r = await api.requestLogin(email);
      setState({ kind: "sent", devLink: r.devLink });
    } catch (err) {
      setError(errorMessage(err));
      setState({ kind: "idle" });
    }
  }

  return (
    <div className="login">
      <section className="panel">
        <h2>ログイン / 新規登録</h2>
        <p className="muted small">
          メールアドレスにログイン用のリンクを送ります。パスワードは不要です。初めての方はそのまま登録になります(無料)。
        </p>
        {state.kind === "sent" ? (
          <div className="notice" role="status">
            <p>
              <strong>{email}</strong> にログインリンクを送りました。15 分以内にメールのリンクを開いてください。
            </p>
            <p className="muted small">届かない場合は迷惑メールフォルダを確認するか、少し待ってからもう一度お試しください。</p>
            {state.devLink && (
              <p className="small">
                開発用(メール未設定): <a href={state.devLink} onClick={() => setTimeout(() => location.reload(), 0)}>ログインリンクを開く</a>
              </p>
            )}
            <button type="button" className="link" onClick={() => setState({ kind: "idle" })}>
              別のアドレスで送り直す
            </button>
          </div>
        ) : (
          <form className="stack-form" onSubmit={onSubmit}>
            <label className="stack">
              メールアドレス
              <input type="email" required value={email} autoComplete="email" placeholder="you@example.com" onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label className="check">
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
              <span>
                <a href="/terms.html" target="_blank" rel="noopener">利用規約</a>と
                <a href="/privacy.html" target="_blank" rel="noopener">プライバシーポリシー</a>に同意する
              </span>
            </label>
            <button type="submit" disabled={!agreed || state.kind === "sending"}>
              {state.kind === "sending" ? "送信中…" : "ログインリンクを送る"}
            </button>
          </form>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
      <section className="panel">
        <h2>できること(無料プラン)</h2>
        <ul className="features">
          <li>URL を {PLANS.free.maxMonitors} 件まで登録し、{PLANS.free.minIntervalMin} 分ごとに自動で確認</li>
          <li>2 回続けて失敗したら「停止」としてメールで通知、復旧したら停止時間つきで通知</li>
          <li>Slack / Discord の Webhook にも通知できます</li>
          <li>稼働率・平均応答時間・直近の結果をひと目で確認</li>
        </ul>
      </section>
    </div>
  );
}

function NotificationPanel({ api, account, onSaved }: { api: HttpApi; account: Account; onSaved: (a: Account) => void }) {
  const [notifyEmail, setNotifyEmail] = useState(account.notifyEmail);
  const [webhookUrl, setWebhookUrl] = useState(account.webhookUrl);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const dirty = notifyEmail !== account.notifyEmail || webhookUrl !== account.webhookUrl;

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setMessage(null);
    try {
      setMessage({ ok: true, text: await action() });
    } catch (e) {
      setMessage({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>通知先</h2>
      <label className="check">
        <input type="checkbox" checked={notifyEmail} onChange={(e) => setNotifyEmail(e.target.checked)} />
        <span>
          メールで通知する <span className="muted small">({account.email})</span>
        </span>
      </label>
      <label className="stack">
        Slack / Discord の Webhook URL(任意)
        <input value={webhookUrl} placeholder="https://hooks.slack.com/services/..." onChange={(e) => setWebhookUrl(e.target.value)} />
      </label>
      <div className="row-buttons">
        <button
          type="button"
          disabled={!dirty || busy}
          onClick={() =>
            void run(async () => {
              onSaved(await api.saveSettings({ notifyEmail, webhookUrl }));
              return "保存しました";
            })
          }
        >
          保存
        </button>
        <button
          type="button"
          className="secondary"
          disabled={dirty || busy}
          title={dirty ? "先に保存してください" : undefined}
          onClick={() =>
            void run(async () => {
              await api.testNotify();
              return "テスト通知を送りました";
            })
          }
        >
          テスト送信
        </button>
      </div>
      {message && (
        <p className={message.ok ? "muted small" : "error"} role={message.ok ? "status" : "alert"}>
          {message.text}
        </p>
      )}
    </section>
  );
}

function AccountPanel({ api, onDeleted }: { api: HttpApi; onDeleted: () => void }) {
  return (
    <section className="panel">
      <h2>アカウント</h2>
      <p className="muted small">退会すると、登録した URL・通知履歴・通知設定がすべて削除されます。</p>
      <button
        type="button"
        className="link danger-link"
        onClick={async () => {
          if (!confirm("退会してすべてのデータを削除しますか?この操作は取り消せません。")) return;
          try {
            await api.deleteAccount();
            onDeleted();
          } catch (e) {
            alert(errorMessage(e));
          }
        }}
      >
        退会する
      </button>
    </section>
  );
}

// ---------------------------------------------------------------- 共通

function Shell({ badge, side, children }: { badge?: ReactNode; side?: ReactNode; children: ReactNode }) {
  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>かんたん死活監視</h1>
          <p className="lead">URL を登録すると定期的に確認し、落ちたら通知します。</p>
        </div>
        <div className="header-side">
          {badge}
          {side}
        </div>
      </header>
      {children}
      <footer className="footer muted small">
        <a href="/terms.html">利用規約</a>
        <a href="/privacy.html">プライバシーポリシー</a>
      </footer>
    </div>
  );
}

interface DashboardProps {
  api: MonitorApi;
  plan: Plan;
  aside: ReactNode;
  /** true なら画面側で定期的にチェックを回す(デモ用)。false なら一覧の再読み込みだけ */
  autoCheck?: boolean;
  onAuthLost?: () => void;
}

function Dashboard({ api, plan, aside, autoCheck = false, onAuthLost }: DashboardProps) {
  const [data, setData] = useState<Snapshot>({ monitors: [], events: [] });
  const [form, setForm] = useState({ name: "", url: "", intervalMin: PLANS[plan].minIntervalMin });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);

  const handleError = useCallback(
    (e: unknown, prefix: string) => {
      if (e instanceof AuthRequiredError) {
        onAuthLost?.();
        return;
      }
      setError(`${prefix}: ${errorMessage(e)}`);
    },
    [onAuthLost],
  );

  const refresh = useCallback(async () => {
    try {
      setData(await api.load());
    } catch (e) {
      handleError(e, "データを読み込めませんでした");
    }
  }, [api, handleError]);

  const check = useCallback(
    async (force: boolean) => {
      setBusy(true);
      try {
        await api.checkAll(force);
        await refresh();
      } catch (e) {
        handleError(e, "チェックに失敗しました");
      } finally {
        setBusy(false);
      }
    },
    [api, refresh, handleError],
  );

  useEffect(() => {
    const tick = () => void (autoCheck ? check(false) : refresh());
    tick();
    const id = setInterval(tick, REFRESH_MS);
    return () => clearInterval(id);
  }, [autoCheck, check, refresh]);

  const limit = PLANS[plan];
  const counts = useMemo(() => {
    const c = { up: 0, down: 0, pending: 0 };
    for (const m of data.monitors) c[m.status]++;
    return c;
  }, [data.monitors]);

  async function onAdd(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const message = await api.add(form, plan);
      if (message) {
        setError(message);
        return;
      }
    } catch (err) {
      handleError(err, "登録に失敗しました");
      return;
    }
    setForm({ name: "", url: "", intervalMin: Math.max(form.intervalMin, limit.minIntervalMin) });
    // 本番では登録直後に 1 回チェックして状態を出す(以降は cron)
    await check(false);
  }

  async function onRemove(m: Monitor) {
    if (!confirm(`「${m.name}」の監視をやめますか?`)) return;
    try {
      await api.remove(m.id);
    } catch (e) {
      handleError(e, "削除に失敗しました");
    }
    await refresh();
  }

  function toggleSimulated(m: Monitor) {
    if (!(api instanceof LocalApi)) return;
    api.setSimulatedDown(m.id, !api.isSimulatedDown(m.id));
    setTick((t) => t + 1);
  }

  return (
    <>
      <section className="tiles" aria-label="概要">
        <div className="tile">
          <span className="tile-label">監視中</span>
          <strong>
            {data.monitors.length}
            <small> / {limit.maxMonitors}</small>
          </strong>
        </div>
        <div className="tile tile-up">
          <span className="tile-label">正常</span>
          <strong>{counts.up}</strong>
        </div>
        <div className="tile tile-down">
          <span className="tile-label">停止</span>
          <strong>{counts.down}</strong>
        </div>
        <div className="tile">
          <span className="tile-label">確認待ち</span>
          <strong>{counts.pending}</strong>
        </div>
      </section>

      <div className="layout">
        <main>
          <section className="panel">
            <h2>URL を登録</h2>
            <form className="add-form" onSubmit={onAdd}>
              <label>
                名前(任意)
                <input value={form.name} maxLength={80} placeholder="公式サイト" onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </label>
              <label className="grow">
                URL
                <input
                  value={form.url}
                  placeholder="https://example.com/"
                  required
                  inputMode="url"
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                />
              </label>
              <label>
                間隔
                <select value={form.intervalMin} onChange={(e) => setForm({ ...form, intervalMin: Number(e.target.value) })}>
                  {INTERVAL_CHOICES.map((n) => (
                    <option key={n} value={n} disabled={n < limit.minIntervalMin}>
                      {n} 分{n < limit.minIntervalMin ? "(有料)" : ""}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit">登録</button>
            </form>
            {error && <p className="error" role="alert">{error}</p>}
            <p className="muted small">
              {limit.label}プラン: {limit.maxMonitors} 件まで、最短 {limit.minIntervalMin} 分間隔。2 回続けて失敗したら「停止」と判定します。
            </p>
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>ステータス</h2>
              <button type="button" className="secondary" disabled={busy} onClick={() => void check(true)}>
                {busy ? "確認中…" : "今すぐ全部チェック"}
              </button>
            </div>
            {data.monitors.length === 0 ? (
              <p className="muted">まだ登録がありません。上のフォームから URL を追加してください。</p>
            ) : (
              <ul className="monitors">
                {data.monitors.map((m) => (
                  <MonitorRow
                    key={m.id}
                    monitor={m}
                    simulated={api instanceof LocalApi ? api.isSimulatedDown(m.id) : null}
                    onToggleSimulated={() => toggleSimulated(m)}
                    onRemove={() => void onRemove(m)}
                  />
                ))}
              </ul>
            )}
          </section>
        </main>

        <aside>
          {aside}

          <section className="panel">
            <h2>通知履歴</h2>
            {data.events.length === 0 ? (
              <p className="muted small">停止・復旧があるとここに表示されます。</p>
            ) : (
              <ol className="events">
                {data.events.slice(0, 20).map((e) => (
                  <li key={e.id} className={`event event-${e.kind}`}>
                    <span className="event-kind">{e.kind === "down" ? "停止" : "復旧"}</span>
                    <span className="event-name">{e.monitorName}</span>
                    <span className="muted small">
                      {formatTime(e.at)} ・ {e.detail}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}

interface RowProps {
  monitor: Monitor;
  /** デモモード以外では null */
  simulated: boolean | null;
  onToggleSimulated: () => void;
  onRemove: () => void;
}

function MonitorRow({ monitor: m, simulated, onToggleSimulated, onRemove }: RowProps) {
  const uptime = uptimePercent(m.history);
  const avg = averageResponseMs(m.history);
  const last = m.history[0];
  // 古い順に並べ、右端を最新にする
  const bars = [...m.history].slice(0, 30).reverse();

  return (
    <li className={`monitor monitor-${m.status}`}>
      <div className="monitor-main">
        <span className={`badge badge-${m.status}`}>{STATUS_LABEL[m.status]}</span>
        <div className="monitor-title">
          <strong>{m.name}</strong>
          <a href={m.url} target="_blank" rel="noreferrer noopener" className="muted small">
            {m.url}
          </a>
        </div>
        <div className="monitor-actions">
          {simulated !== null && (
            <button type="button" className={simulated ? "danger" : "secondary"} onClick={onToggleSimulated}>
              {simulated ? "模擬障害を解除" : "障害を模擬"}
            </button>
          )}
          <button type="button" className="link" onClick={onRemove}>
            削除
          </button>
        </div>
      </div>
      <div className="history" aria-label="直近のチェック結果">
        {bars.length === 0 && <span className="muted small">まだチェックしていません</span>}
        {bars.map((h, i) => (
          <span key={i} className={`bar ${h.ok ? "bar-ok" : "bar-ng"}`} title={`${formatTime(h.at)} ${h.ok ? `${h.responseMs}ms` : h.error}`} />
        ))}
      </div>
      <dl className="stats">
        <div>
          <dt>稼働率</dt>
          <dd>{uptime === null ? "—" : `${uptime}%`}</dd>
        </div>
        <div>
          <dt>平均応答</dt>
          <dd>{avg === null ? "—" : `${avg}ms`}</dd>
        </div>
        <div>
          <dt>最終チェック</dt>
          <dd>{formatTime(m.lastCheckedAt)}</dd>
        </div>
        <div>
          <dt>結果</dt>
          <dd>{last ? (last.ok ? `HTTP ${last.statusCode}` : last.error) : "—"}</dd>
        </div>
        <div>
          <dt>間隔</dt>
          <dd>{m.intervalMin} 分</dd>
        </div>
      </dl>
    </li>
  );
}
