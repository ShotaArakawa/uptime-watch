import type { CheckResult } from "./types.ts";

/** URL を 1 回チェックする関数。本番は HTTP、デモ・テストはモックに差し替える */
export type Checker = (url: string) => Promise<CheckResult>;

export interface HttpCheckerOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /**
   * リダイレクト先を検査する関数。エラーメッセージを返すとそこで失敗扱いにする。
   * 「公開 URL を登録 → 社内アドレスへリダイレクト」で SSRF の検査をすり抜けられないようにする
   */
  validateUrl?: (url: string) => string | null;
  maxRedirects?: number;
}

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_REDIRECTS = 3;

/** 2xx / 3xx を正常とみなす(リダイレクトは追従後のステータスで判定。Location のない 3xx はそのまま正常) */
export function isHealthyStatus(code: number): boolean {
  return code >= 200 && code < 400;
}

export function createHttpChecker(options: HttpCheckerOptions = {}): Checker {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  return async (url) => {
    const started = now();
    const at = new Date(started).toISOString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const fail = (error: string, statusCode: number | null = null): CheckResult => ({
      at,
      ok: false,
      statusCode,
      responseMs: null,
      error,
    });
    try {
      let current = url;
      for (let hop = 0; ; hop++) {
        const res = await fetchFn(current, {
          method: "GET",
          // 追従は自前で行い、リダイレクト先ごとに検査する
          redirect: "manual",
          signal: controller.signal,
          headers: { "user-agent": "uptime-watch/0.2 (+monitor)" },
        });
        // 本文は使わないので読み捨てて接続を解放する
        await res.body?.cancel();
        const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
        if (location) {
          if (hop >= maxRedirects) return fail(`リダイレクトが多すぎます(${maxRedirects} 回まで)`, res.status);
          let next: string;
          try {
            next = new URL(location, current).toString();
          } catch {
            return fail("リダイレクト先の URL が不正です", res.status);
          }
          const problem = options.validateUrl?.(next);
          if (problem) return fail(`リダイレクト先を確認できません: ${problem}`, res.status);
          current = next;
          continue;
        }
        const ok = isHealthyStatus(res.status);
        return {
          at,
          ok,
          statusCode: res.status,
          responseMs: now() - started,
          error: ok ? undefined : `HTTP ${res.status}`,
        };
      }
    } catch (e) {
      const aborted = controller.signal.aborted;
      return {
        at,
        ok: false,
        statusCode: null,
        responseMs: aborted ? timeoutMs : null,
        error: aborted ? `タイムアウト(${timeoutMs / 1000}秒)` : `接続失敗: ${(e as Error).message}`,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * デモ用のチェッカー。ブラウザからは CORS で任意の URL を確認できないため、
 * isDown が true の URL を失敗、それ以外を成功として返す。
 */
export function createMockChecker(isDown: (url: string) => boolean, now: () => number = Date.now): Checker {
  return async (url) => {
    const at = new Date(now()).toISOString();
    if (isDown(url) || new URL(url).hostname.endsWith(".invalid")) {
      return { at, ok: false, statusCode: 503, responseMs: 120, error: "HTTP 503(模擬障害)" };
    }
    // 長さに応じて少しばらつく応答時間(見た目用)
    const responseMs = 80 + ((url.length * 37 + Math.floor(now() / 1000)) % 220);
    return { at, ok: true, statusCode: 200, responseMs };
  };
}
