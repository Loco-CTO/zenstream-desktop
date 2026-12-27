const strings = {
  en: {
    available: ["Download update", "Download the new version to get it ready to install."],
    downloading: ["Downloading update", "You can keep using ZenStream while the download finishes."],
    ready: ["Update ready to install", "The download has been verified. ZenStream will close and reopen to finish updating."],
    preparing: ["Preparing the update", "Checking the installer and preparing the application files."],
    waiting: ["Waiting for ZenStream to close", "Save your work before ZenStream closes to install the update."],
    installing: ["Installing update", "Replacing the ZenStream application files."],
    restarting: ["Restarting ZenStream", "Opening the updated version."],
    verifying: ["Checking the new version", "Waiting for ZenStream to finish starting."],
    restoring: ["Restoring the previous version", "The update could not finish. Restoring ZenStream so you can use it again."],
    restored: ["Previous version restored", "The update could not finish. You can continue using the previous version."],
    complete: ["Update installed", "The new version of ZenStream started successfully."],
    failed: ["Update could not finish", "Close this window and check Versions before retrying."],
    "install-failed": ["Update could not start", "Return to Versions and check for a compatible update."],
    "download-failed": ["Download couldn’t finish", "Check your connection and try again."],
    space: "Free up disk space and try the download again.",
    unavailable: ["Update unavailable", "Return to Versions to check for updates."],
    current: "Installed version", target: "New version", channel: "Channel",
    stable: "Stable", preview: "Preview", download: "Download", retry: "Retry", cancel: "Cancel download", close: "Close", install: "Install and restart",
  },
  ja: {
    available: ["アップデートをダウンロード", "新しいバージョンをダウンロードして、インストールの準備をします。"],
    downloading: ["アップデートをダウンロード中", "ダウンロードが完了するまで、引き続き ZenStream をご利用いただけます。"],
    ready: ["インストールの準備ができました", "ダウンロードの検証が完了しました。更新を完了するために ZenStream を再起動します。"],
    preparing: ["アップデートを準備中", "インストーラーを検証し、アプリのファイルを準備しています。"],
    waiting: ["ZenStream の終了を待機中", "インストールのために ZenStream が終了する前に、作業を保存してください。"],
    installing: ["アップデートをインストール中", "ZenStream のアプリファイルを置き換えています。"],
    restarting: ["ZenStream を再起動中", "更新されたバージョンを開いています。"],
    verifying: ["新しいバージョンを確認中", "ZenStream の起動が完了するまでお待ちください。"],
    restoring: ["以前のバージョンを復元中", "更新が完了しなかったため、ZenStream を利用できる状態に戻しています。"],
    restored: ["以前のバージョンを復元しました", "更新が完了しませんでした。引き続き以前のバージョンをご利用いただけます。"],
    complete: ["アップデートをインストールしました", "新しいバージョンの ZenStream が正常に起動しました。"],
    failed: ["アップデートを完了できませんでした", "このウィンドウを閉じて、「バージョン」を確認してから再試行してください。"],
    "install-failed": ["アップデートを開始できませんでした", "「バージョン」に戻り、対応するアップデートを確認してください。"],
    "download-failed": ["ダウンロードを完了できませんでした", "接続を確認して、もう一度お試しください。"],
    space: "ディスクの空き容量を確保して、もう一度お試しください。",
    unavailable: ["アップデートを利用できません", "「バージョン」に戻ってアップデートを確認してください。"],
    current: "インストール済み", target: "新しいバージョン", channel: "チャンネル",
    stable: "安定版", preview: "プレビュー", download: "ダウンロード", retry: "再試行", cancel: "ダウンロードを中止", close: "閉じる", install: "インストールして再起動",
  },
};

const api = window.updateUI;
const locale = api.locale === "ja" ? "ja" : "en";
const copy = strings[locale];
document.documentElement.lang = locale;
const element = (id) => document.getElementById(id);
const progress = document.querySelector("progress");
const busyPhases = new Set(["preparing", "waiting", "installing", "restarting", "verifying", "restoring"]);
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
  const working = busyPhases.has(phase);
  element("meter").hidden = !downloading && !working;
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
  } else if (phase === "ready") {
    button("secondary", copy.close, api.close);
    button("primary", copy.install, () => perform(api.apply));
  } else if (working) {
    button("primary", undefined, null);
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
  const locking = action === api.download || action === api.apply;
  if (locking && actionPending) return;
  if (locking) actionPending = true;
  try {
    render(await action());
  } catch {
    render({ status: "unavailable" });
  } finally {
    if (locking) actionPending = false;
    await refresh();
  }
}

void refresh();
api.subscribe(render);
setInterval(refresh, 350);
