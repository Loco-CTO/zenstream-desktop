const { join, relative, sep, isAbsolute } = require("node:path");
const { constants } = require("node:fs");
const {
  access,
  lstat,
  mkdir,
  copyFile,
  unlink,
  rmdir,
  statfs,
  realpath,
  readdir,
} = require("node:fs/promises");

async function chooseFolder(service, dialog, window, locale) {
  const ja = locale === "ja";
  const { canceled, filePaths } = await dialog.showOpenDialog(window, {
    properties: ["openDirectory", "createDirectory"],
  });
  if (canceled || !filePaths[0] || service.stopped) return;
  const folder = filePaths[0];
  if (!relative(service.preferences.folder, folder)) return;
  if (service.store.db.prepare("SELECT 1 FROM downloads LIMIT 1").get()) {
    const { response } = await dialog.showMessageBox(window, {
      type: "question",
      title: "ZenStream",
      message: ja
        ? "既存のダウンロードも移動しますか？"
        : "Move existing downloads too?",
      detail:
        (ja
          ? "この端末のすべてのサーバーとアカウントのダウンロードが対象です。移動中は転送を一時停止します。現在の場所に残す場合は、新しいダウンロードのみ保存先が変わります。"
          : "This includes downloads from all servers and accounts on this device. Transfers pause during the move. Keep files in place to use this folder only for new downloads.") +
        "\n\n" +
        folder,
      buttons: ja
        ? ["移動する", "現在の場所に残す", "キャンセル"]
        : ["Move downloads", "Keep in place", "Cancel"],
      defaultId: 1,
      cancelId: 2,
      noLink: true,
    });
    if (service.stopped || (response !== 0 && response !== 1)) return;
    if (response === 0) {
      try {
        const cleaned = await service.moveDownloads(folder);
        if (!cleaned)
          await dialog.showMessageBox(window, {
            type: "warning",
            message: ja
              ? "移動しましたが、元のファイルが一部残っています。"
              : "Downloads moved, but some original files could not be removed.",
          });
      } catch {
        await dialog.showMessageBox(window, {
          type: "error",
          message: ja
            ? "移動できませんでした。保存先は変更されていません。"
            : "Could not move downloads. The original location is unchanged.",
          detail: ja
            ? "空き容量、接続、フォルダーのアクセス権を確認してください。"
            : "Check available space, drive connections and folder permissions. Choose a destination without conflicting files.",
        });
      }
      return;
    }
  }
  service.setDownloadFolder(folder);
}

async function optionalStat(file) {
  try {
    return await lstat(file);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}

// Only remove files owned by this migration. Never recursively delete a user-selected folder.
async function clean(plans, side) {
  let ok = true;
  for (const plan of plans) {
    if (!plan.created) continue;
    for (const file of plan.files) {
      if (side === "target" && !file.copied) continue;
      try {
        await unlink(join(plan[side], file.name));
      } catch (error) {
        if (error.code !== "ENOENT") ok = false;
      }
    }
    try {
      await rmdir(plan[side]);
    } catch (error) {
      if (!["ENOTEMPTY", "ENOENT"].includes(error.code)) ok = false;
    }
  }
  return ok;
}

async function relocate(service, folder) {
  const { store } = service;
  await access(folder, constants.W_OK);
  const destination = await realpath(folder);
  const plans = [];
  let bytes = 0;
  for (const row of store.db.prepare("SELECT id,data FROM downloads").all()) {
    const entry = JSON.parse(row.data);
    if (!/^[a-f0-9-]{36}$/i.test(row.id)) throw Error("Invalid download ID");
    const source = store.folder(row.id, entry.root);
    const target = store.folder(row.id, folder);
    if (!relative(source, target)) continue;
    const info = await optionalStat(source);
    if (!info) {
      if (await optionalStat(target)) throw Error("Destination already exists");
      if (entry.status === "saved" || entry.received || entry.attachmentBytes)
        throw Error("Missing source");
      continue;
    }
    if (!info.isDirectory()) throw Error("Unexpected source");
    const actual = await realpath(source);
    if (!relative(actual, join(destination, row.id))) continue;
    const nested = relative(actual, destination);
    if (
      !nested ||
      (!isAbsolute(nested) && nested !== ".." && !nested.startsWith(".." + sep))
    )
      throw Error("Nested folder");
    const files = [];
    for (const name of await readdir(source)) {
      if (!/^(media|partial|artwork|backdrop|parent-artwork|parent-backdrop|season-artwork|sub-\d+\.vtt)$/.test(name)) continue;
      const stat = await lstat(join(source, name));
      if (!stat.isFile()) throw Error("Unexpected file");
      files.push({ name, size: stat.size });
      bytes += stat.size;
    }
    if (
      entry.status === "saved" &&
      !files.some((f) => f.name === "media" && f.size === entry.total)
    )
      throw Error("Missing media");
    plans.push({ source, target, files });
  }
  const disk = await statfs(folder);
  if (bytes && disk.bavail * disk.bsize < bytes + 64 * 1024 * 1024)
    throw Error("Not enough space");
  try {
    for (const plan of plans) {
      await mkdir(plan.target);
      plan.created = true;
      for (const file of plan.files) {
        const dest = join(plan.target, file.name);
        await copyFile(
          join(plan.source, file.name),
          dest,
          constants.COPYFILE_EXCL,
        );
        file.copied = true;
        if ((await lstat(dest)).size !== file.size)
          throw Error("Incomplete copy");
      }
    }
    if (service.stopped) throw Error("Stopped");
    const prefs = { ...service.preferences, folder };
    store.transaction(() => {
      // Update only the root, retaining checkpoints saved while the copy was running.
      store.db
        .prepare("UPDATE downloads SET data=json_set(data,'$.root',?)")
        .run(folder);
      store.set("download-storage", prefs);
    });
    service.preferences = prefs;
  } catch (error) {
    await clean(plans, "target");
    throw error;
  }
  return clean(plans, "source");
}
module.exports = { chooseFolder, relocate };
