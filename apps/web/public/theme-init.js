// 首屏绘制前按用户选择或系统设置定好深浅色，避免闪烁。放外部文件是因为 CSP 不允许内联脚本。
// 存储键和取值与 hooks/useTheme.ts（取自 pi-web）一致："light" / "dark" / "auto"，"auto" 跟随系统。
// 管理后台 apps/admin/public/theme-init.js 是同一份，改的时候两边一起改。
(function () {
  var KEY = "pi-theme";
  var media = window.matchMedia("(prefers-color-scheme: dark)");
  function preference() {
    try {
      var saved = localStorage.getItem(KEY);
      if (saved === "light" || saved === "dark") return saved;
    } catch (e) {}
    return "auto";
  }
  function apply() {
    var pref = preference();
    var theme = pref === "auto" ? (media.matches ? "dark" : "light") : pref;
    var root = document.documentElement;
    root.dataset.theme = theme;
    root.classList.toggle("dark", theme === "dark");
  }
  apply();
  // 页面加载后由 useTheme 接管；这里只在偏好是"跟随系统"时跟着系统切换。
  media.addEventListener("change", function () {
    if (preference() === "auto") apply();
  });
})();
