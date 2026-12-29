import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const src = fileURLToPath(new URL("./src", import.meta.url));

// 开发时前端跑在 5173，/api 转给本机后端。
// 不改写 Host（changeOrigin: false），这样后端的 Host/Origin 同源检查在开发时也照常生效。
export default defineConfig({
  plugins: [react()],
  resolve: {
    // 从 pi-web 搬来的组件用 @/ 引用 src，还引用了 next/image、next/navigation，这里换成本地的小替身。
    alias: [
      { find: /^next\/image$/, replacement: `${src}/shims/next-image.tsx` },
      { find: /^next\/navigation$/, replacement: `${src}/shims/next-navigation.ts` },
      { find: /^@\//, replacement: `${src}/` },
    ],
  },
  server: {
    port: 5273,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:30280", changeOrigin: false },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
