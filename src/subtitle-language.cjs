const languageNames = require("./subtitle-language-names.json");

function languageCode(value) {
  if (typeof value !== "string") return undefined;
  const raw = value.trim().replaceAll("_", "-");
  const aliases = { zhtw: "zh-TW", zht: "zh-TW", jap: "ja" };
  const candidate = aliases[raw.toLowerCase()] ?? raw;
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(candidate)) return undefined;
  try {
    return Intl.getCanonicalLocales(candidate)[0].toLowerCase();
  } catch {
    return undefined;
  }
}

function languageName(code) {
  if (!code || code === "und") return undefined;
  if (languageNames[code]) return languageNames[code];
  try {
    const names = new Intl.DisplayNames(["en"], {
      type: "language",
      languageDisplay: "standard",
      fallback: "none",
    });
    return names.of(code);
  } catch {
    return undefined;
  }
}

// Preserve explicit track titles and use the online language labels for code-only tracks.
function subtitleLabel(title, language) {
  const explicit = typeof title === "string" ? title.trim() : "";
  const code = languageCode(language);
  const titleCode = languageCode(explicit);
  if (explicit && !(/^subtitles?$/i.test(explicit) && languageName(code))) {
    if (titleCode && (!code || titleCode === code))
      return languageName(titleCode) ?? explicit;
    return explicit;
  }
  return languageName(code) ?? (typeof language === "string" && language.trim() ? language.trim() : "Subtitle");
}

module.exports = { subtitleLabel };
