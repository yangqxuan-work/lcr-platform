// pi-web-access 只发布了 JS，这里补上我们用到的默认导出的类型。
declare module "pi-web-access/dist/index.js" {
  import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
  const factory: ExtensionFactory;
  export default factory;
}
