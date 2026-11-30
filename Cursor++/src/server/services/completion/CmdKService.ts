/**
 * aiserver.v1.CmdKService — Cmd+K inline editing service

 *
 * 6 methods:

 *   - StreamCmdK (server_streaming) — Cmd+K code editing stream

 *   - StreamHypermode (server_streaming) — Hypermode Editor

 *   - RerankCmdKContext (unary) — CmdK context reordering

 *   - StreamTerminalCmdK (server_streaming) — Terminal CmdK

 *   - RerankTerminalCmdKContext (unary) — terminal context reordering

 *   - GetRelevantChunks (unary) — Get relevant code chunks

 *
 * Transport: cmdkTransport (cmdkBackendUrl, api3.cursor.sh)
 *   Without going through api2, BYOK does not intercept. Register as fallback.

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { CmdKService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(CmdKService, {});
};
