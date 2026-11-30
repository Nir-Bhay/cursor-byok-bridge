/**
 * aiserver.v1.ServerConfigService — Server configuration service

 *
 * 1 method:

 *   - GetServerConfig (unary) — Get server configuration

 *     Returns: BugConfig, IndexingConfig, ChatConfig, Http2Config, ProfilingConfig,

 *           MetricsConfig, BackgroundComposerConfig, AutoContextConfig,
 *           ModelMigrations, MemoryMonitorConfig, FolderSizeLimit, etc.

 *
 * Transport: backendUrl (api2.cursor.sh)
 *
 * The configuration content refers to the actual return value of the official server and is constructed by handlers/server/config.ts.

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { ServerConfigService } from '../../gen/aiserver_v1_pb';
import { buildServerConfig } from '../../handlers/server/config';

export default (router: ConnectRouter) => {
    router.service(ServerConfigService, {
        getServerConfig: async () => buildServerConfig(),
    });
};
