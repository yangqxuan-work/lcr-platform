import path from "node:path";
import { bootstrapAgentEnv } from "./agent/bootstrap.ts";
import { ChatAuditStore } from "./audit/maintenance.ts";
import { loadConfig } from "./config.ts";

// Pi 和 pi-web-access 在加载时就读环境变量和配置路径，所以先准备好环境，再动态导入其余模块。
const config = loadConfig();
bootstrapAgentEnv(config.systemDir);

const [{ buildApp }, { purgeExpiredSessions, listUsers }, { openDatabase }, { loadCatalog }, { AgentRegistry }, { closeAllAgentEventStreams }, { closeAllFileWatches }, { createErfClient }] =
  await Promise.all([
    import("./app.ts"),
    import("./auth/store.ts"),
    import("./db.ts"),
    import("./agent/catalog.ts"),
    import("./agent/registry.ts"),
    import("./agent/sse.ts"),
    import("./agent/files.ts"),
    import("./legal/client.ts"),
  ]);

const db = openDatabase(config.databaseFile);
purgeExpiredSessions(db);

const catalog = loadCatalog(path.join(config.systemDir, "providers.json"));
const auditStore = new ChatAuditStore({ db, auditDir: path.join(config.systemDir, "audit") });
auditStore.startMaintenance();
const erf = createErfClient(config.erfUrl);
const { createPkulawClient } = await import("./pkulaw/client.ts");
const pkulaw = config.pkulawConfigFile
  ? createPkulawClient({ configFile: config.pkulawConfigFile, maxCallsPerHour: config.pkulawMaxCallsPerHour })
  : undefined;
const agent = new AgentRegistry({ config, catalog, db, erf, pkulaw, auditStore });

const app = await buildApp({ db, config, logger: true, agent, erf, pkulaw });
const purgeTimer = setInterval(() => purgeExpiredSessions(db), 60 * 60_000);
purgeTimer.unref();

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    closeAllAgentEventStreams();
    closeAllFileWatches();
    auditStore.stopMaintenance();
    agent
      .disposeAll()
      .then(() => app.close())
      .finally(() => {
        db.close();
        process.exit(0);
      });
  });
}

await app.listen({ host: config.host, port: config.port });

if (!listUsers(db).some((user) => user.role === "admin" && user.status === "active")) {
  app.log.warn("还没有管理员账号：npm run admin -- create-admin --email <邮箱> --name <名字>");
}
if (catalog.providers.length === 0) {
  app.log.warn(`还没有配置模型目录：${path.join(config.systemDir, "providers.json")}`);
}
if (!["127.0.0.1", "::1", "localhost"].includes(config.host)) {
  app.log.warn(`服务监听在 ${config.host}，局域网内其他机器可以访问；当前没有 HTTPS，密码和会话以明文传输。`);
}
