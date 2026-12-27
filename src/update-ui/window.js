const strings = {
  en: {
    available: ["Download update", "Download the new version to get it ready to install."],
    downloading: ["Downloading update", "You can keep using ZenStream while the download finishes."],
    ready: ["Update ready to install", "The download has been verified. Return to Versions when you’re ready to install it."],
    "download-failed": ["Download couldn’t finish", "Check your connection and try again."],
    space: "Free up disk space and try the download again.",
    unavailable: ["Update unavailable", "Return to Versions to check for updates."],
    current: "Installed version", target: "New version", channel: "Channel",
    stable: "Stable", preview: "Preview", download: "Download", retry: "Retry", cancel: "Cancel download", close: "Close",
  },
  ja: {
    available: ["アップデートをダウンロード", "新しいバージョンをダウンロードして、インストールの準備をします。"],
    downloading: ["アップデートをダウンロード中", "ダウンロードが完了するまで、引き続き ZenStream をご利用いただけます。"],
    ready: ["インストールの準備ができました", "ダウンロードの検証が完了しました。インストールするには「バージョン」に戻ってください。"],
    "download-failed": ["ダウンロードを完了できませんでした", "接続を確認して、もう一度お試しください。"],
    space: "ディスクの空き容量を確保して、もう一度お試しください。",
    unavailable: ["アップデートを利用できません", "「バージョン」に戻ってアップデートを確認してください。"],
    current: "インストール済み", target: "新しいバージョン", channel: "チャンネル",
    stable: "安定版", preview: "プレビュー", download: "ダウンロード", retry: "再試行", cancel: "ダウンロードを中止", close: "閉じる",
  },
};

const api = window.updateUI;
const locale = api.locale === "ja" ? "ja" : "en";
const copy = strings[locale];
document.documentElement.lang = locale;
const element = (id) => document.getElementById(id);
const progress = document.querySelector("progress");
let actionPending = false;

function button(id, label, action) {
  const control = element(id);
  control.hidden = !label;
  if (!label) return;
  if (control.textContent !== label) control.textContent = label;
  control.disabled = actionPending && label !== copy.close && label !== copy.cancel;
  control.onclick = action;
}

function text(id, value) {
  const target = element(id);
  if (target.textContent !== value) target.textContent = value;
}

function render(state) {
  const phase = Array.isArray(copy[state.status]) ? state.status : "unavailable";
  const [title, detail] = copy[phase];
  text("heading", title);
  text("description", state.error === "space" ? copy.space : detail);
  element("versions").hidden = !state.available;
  text("current-label", copy.current);
  text("target-label", copy.target);
  text("channel-label", copy.channel);
  text("current", state.installedVersion ?? "");
  text("target", state.available ?? "");
  text("channel", state.channel === "preview" ? copy.preview : copy.stable);

  const downloading = phase === "downloading";
  element("meter").hidden = !downloading;
  if (downloading && state.total > 0) {
    const percent = Math.min(100, (100 * state.received) / state.total);
    progress.value = percent;
    text("bytes", new Intl.NumberFormat(locale, { style: "percent" }).format(percent / 100));
  } else {
    progress.removeAttribute("value");
    text("bytes", "");
  }

  const download = () => perform(api.download);
  button("secondary", downloading ? copy.cancel : undefined, () => perform(api.cancel));
  if (phase === "available" || phase === "download-failed") {
    button("secondary", copy.close, api.close);
    button("primary", phase === "available" ? copy.download : copy.retry, download);
  } else {
    button("primary", copy.close, api.close);
  }
}

async function refresh() {
  try {
    render(await api.snapshot());
  } catch {
    render({ status: "unavailable" });
  }
}

async function perform(action) {
  const isDownload = action === api.download;
  if (isDownload && actionPending) return;
  if (isDownload) actionPending = true;
  try {
    render(await action());
  } catch {
    render({ status: "unavailable" });
  } finally {
    if (isDownload) actionPending = false;
    await refresh();
  }
}

void refresh();
setInterval(refresh, 350);
