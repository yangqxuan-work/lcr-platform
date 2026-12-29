import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
// 顺序有讲究：tokens.css 先引，globals.css（pi-web 的配色）后引，同名变量以 pi-web 为准；
// tokens.css 只补 globals.css 没有的变量（danger、success 等），并给管理后台用。
import "katex/dist/katex.min.css";
import "./styles/tokens.css";
import "./app/globals.css";
import "./app/settings.css";
import "./styles/controls.css";
import "./styles/auth.css";
import "./styles/pages.css";
import "./styles/skills.css";
import "./styles/onboarding.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
