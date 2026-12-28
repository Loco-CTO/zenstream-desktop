const strings = {
  en: {
    minimizeWindow: "Minimize",
    "setup-welcome": ["Install ZenStream Desktop", "Connect to your server, stream your library, and play saved downloads."],
    "setup-options": ["Installation options", "Choose where to install ZenStream Desktop."],
    "setup-checking": ["Preparing installation", "Checking the destination and package."],
    "setup-installing": ["Installing ZenStream Desktop", "Copying the application files and registering ZenStream with Windows."],
    "setup-verifying": ["Verifying installation", "Checking the installed application and Windows registration."],
    "setup-complete": ["ZenStream Desktop is ready", "Installation finished successfully."],
    "setup-error": ["Setup can’t continue", "Windows has both a per-user and an all-users ZenStream installation. Resolve the duplicate registration before retrying."],
    existing: "Setup found an existing installation. It will use the same location and installation scope.",
    next: "Continue", finish: "Finish", startSetup: "Install", cancelSetup: "Cancel", launchSetup: "Launch ZenStream Desktop", scopeLabel: "Install for", user: "Only me", machine: "Anyone using this computer", directory: "Installation folder", version: "Version",
    setupErrors: { destination: "Choose an empty application folder outside Windows and Setup directories.", data: "Choose a destination outside your ZenStream profile and download folders.", busy: "Another ZenStream installation or update is running. Wait for it to finish and try again.", installation: "Setup couldn’t verify the installation. Check disk space and permissions, then retry." },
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
    space: "Free up disk space and try again.",
    failures: { manual: "This release requires the official installer. Close ZenStream and run Setup in place.", integrity: "The update could not be verified. Download it again or use the official installer.", publisher: "Windows could not verify the required publisher. Use the official installer or contact support.", network: "The update server could not be reached. Check your connection and try again.", permissions: "Windows could not access the installation. Check permissions and close other ZenStream processes.", extraction: "The installer could not unpack the update. Check disk space and try again.", startup: "The updated app did not start successfully.", registration: "Windows could not confirm the installation registration.", replacement: "The application files could not be replaced or restored.", unexpected: "The update could not finish. Check the Desktop diagnostics before retrying." },
    "check-failed": ["Update check failed", "Check your connection and try again."],
    unavailable: ["Update unavailable", "Return to Versions to check for updates."],
    current: "Installed version", target: "New version", channel: "Channel",
    stable: "Stable", preview: "Preview", download: "Download", retry: "Retry", cancel: "Cancel download", close: "Close", install: "Install and restart",
  },
  ja: {
    minimizeWindow: "最小化",
    "setup-welcome": ["ZenStream Desktop をインストール", "サーバーに接続して、ライブラリやダウンロード済みの作品を再生できます。"],
    "setup-options": ["インストールの設定", "ZenStream Desktop のインストール先を選択してください。"],
    "setup-checking": ["インストールの準備中", "インストール先とパッケージを確認しています。"],
    "setup-installing": ["ZenStream Desktop をインストール中", "アプリのファイルをコピーし、ZenStream を Windows に登録しています。"],
    "setup-verifying": ["インストールを確認中", "インストールされたアプリと Windows の登録を確認しています。"],
    "setup-complete": ["ZenStream Desktop の準備ができました", "インストールが正常に完了しました。"],
    "setup-error": ["セットアップを続行できません", "現在のユーザー用とすべてのユーザー用の ZenStream が登録されています。重複する登録を解消してから再試行してください。"],
    existing: "既存のインストールが見つかりました。同じインストール先と対象ユーザーを使用します。",
    next: "続ける", finish: "完了", startSetup: "インストール", cancelSetup: "キャンセル", launchSetup: "ZenStream Desktop を起動", scopeLabel: "対象ユーザー", user: "現在のユーザーのみ", machine: "このコンピューターのすべてのユーザー", directory: "インストール先", version: "バージョン",
    setupErrors: { destination: "Windows やセットアップのフォルダー以外の空のフォルダーを選んでください。", data: "プロファイルやダウンロード先とは別のフォルダーを選んでください。", busy: "別の ZenStream のインストールまたは更新が実行中です。完了してから再試行してください。", installation: "インストールを確認できませんでした。空き容量と権限を確認して、再試行してください。" },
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
    failures: { manual: "この更新には公式インストーラーが必要です。ZenStream を終了して、同じ場所にインストールしてください。", integrity: "更新を検証できませんでした。再ダウンロードするか、公式インストーラーを使用してください。", publisher: "Windows で発行元を確認できませんでした。公式インストーラーを使用するか、サポートにお問い合わせください。", network: "更新サーバーに接続できませんでした。接続を確認して再試行してください。", permissions: "インストール先にアクセスできません。権限を確認し、他の ZenStream を終了してください。", extraction: "更新を展開できませんでした。空き容量を確認して再試行してください。", startup: "更新後のアプリを起動できませんでした。", registration: "Windows のインストール登録を確認できませんでした。", replacement: "アプリのファイルを置き換えたり復元したりできませんでした。", unexpected: "更新を完了できませんでした。診断ログを確認してください。" },
    "check-failed": ["更新を確認できませんでした", "接続を確認して、もう一度お試しください。"],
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
const windowClose = element("window-close");
const windowMinimize = element("window-minimize");
const layout = document.querySelector(".window-body");
const content = document.querySelector("main");
const layoutObserver = new ResizeObserver(() => {
  const extra = Math.ceil(content.getBoundingClientRect().height - layout.clientHeight);
  if (extra > 1) void api.fit(window.innerHeight + extra + 2).then((fits) => {
    if (!fits) layout.classList.add("compact");
  }).catch(() => {});
});
layoutObserver.observe(layout);
layoutObserver.observe(content);
windowClose.onclick = api.close;
windowClose.title = copy.close;
windowClose.setAttribute("aria-label", copy.close);
windowMinimize.onclick = api.minimize;
windowMinimize.title = copy.minimizeWindow;
windowMinimize.setAttribute("aria-label", copy.minimizeWindow);
let actionPending = false;
let previousSetupPhase;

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

function renderSetup(state) {
  const phase = state.status;
  const [title, detail] = copy[phase];
  const working = ["setup-checking", "setup-installing", "setup-verifying"].includes(phase);
  windowClose.disabled = working;
  const options = phase === "setup-options";
  text("heading", title);
  text("description", state.existing && ["setup-options", "setup-welcome"].includes(phase) ? copy.existing : detail);
  element("versions").hidden = false;
  element("current-label").parentElement.hidden = true;
  element("channel-label").parentElement.hidden = true;
  text("target-label", copy.version);
  text("target", state.available);
  element("meter").hidden = !working;
  element("setup-fields").hidden = !options;
  element("setup-launch").hidden = phase !== "setup-complete";
  element("setup-error").hidden = !options || !state.error;
  text("setup-error", copy.setupErrors[state.error] ?? "");
  text("scope-label", copy.scopeLabel);
  text("scope-user", copy.user);
  text("scope-machine", copy.machine);
  text("directory-label", copy.directory);
  text("launch-label", copy.launchSetup);
  const scope = element("scope");
  const destination = element("directory");
  if (options && previousSetupPhase !== phase && !state.error) {
    scope.value = state.scope;
    destination.value = state.directory;
  }
  previousSetupPhase = phase;
  scope.disabled = state.existing;
  destination.readOnly = state.existing;
  scope.onchange = () => { destination.value = scope.value === "HKLM" ? state.systemDirectory : state.defaultDirectory; };
  button("secondary", working || phase === "setup-complete" ? undefined : copy.cancelSetup, api.close);
  if (phase === "setup-welcome") button("primary", copy.next, () => perform(api.configureSetup));
  else if (options) button("primary", copy.startSetup, () => perform(() => api.installSetup({ scope: scope.value, directory: destination.value })));
  else if (phase === "setup-complete") button("primary", copy.finish, () => perform(() => api.finishSetup(element("launch").checked)));
  else button("primary", undefined, null);
}

function render(state) {
  if (state.setup) return renderSetup(state);
  const phase = Array.isArray(copy[state.status]) ? state.status : "unavailable";
  const [title, detail] = copy[phase];
  text("heading", title);
  const failure = state.error === "space" ? copy.space : copy.failures[state.error];
  text("description", failure && ["restored", "failed"].includes(phase)
    ? `${detail} ${failure}` : failure ?? detail);
  element("versions").hidden = !state.available;
  text("current-label", copy.current);
  text("target-label", copy.target);
  text("channel-label", copy.channel);
  text("current", state.installedVersion ?? "");
  text("target", state.available ?? "");
  text("channel", state.channel === "preview" ? copy.preview : copy.stable);

  const downloading = phase === "downloading";
  const working = busyPhases.has(phase);
  windowClose.disabled = working;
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
