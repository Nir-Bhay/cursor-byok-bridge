/**
 * aiserver.v1.FileSyncService — File synchronization service (tab completion context)

 *
 * 9 methods:

 *   - FSIsEnabledForUser (unary) — Checks whether the user has file sync enabled

 *   - FSConfig (unary) — Get file synchronization configuration

 *   - FSSyncFile / FSUploadFile (unary) — synchronize/upload file content to the server

 *   - FSGetFileContents / FSGetMultiFileContents (unary) — Get synchronized files

 *   - FSInternal* — Internal sync/upload/health check

 *
 * Transport: geoCppTransport (geoCppBackendUrl, gcpp.cursor.sh)
 *   It does not go through api2, but may fall back to api2 under some configurations.

 *   FSIsEnabledForUser returns enabled=true to keep tab completion file context intact.

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { FileSyncService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(FileSyncService, {
        fSIsEnabledForUser: async () => ({ enabled: true }),
    });
};
