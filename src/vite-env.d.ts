/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" のときブラウザ内で完結するデモモードで動く(npm run dev は .env.demo で自動設定) */
  readonly VITE_DEMO?: string;
  /** API の URL。通常は空(画面と同じオリジンの /api を使う。ログイン Cookie のため別オリジンは非推奨) */
  readonly VITE_API_BASE?: string;
}
