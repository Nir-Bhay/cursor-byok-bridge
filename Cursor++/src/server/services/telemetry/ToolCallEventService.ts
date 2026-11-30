/**
 * aiserver.v1.ToolCallEventService — tool call event reporting

 *
 * 1 method:

 *   - SubmitToolCallEvents (unary) — Submit tool call events (shell, edit, grep, etc.)

 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { ToolCallEventService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(ToolCallEventService, {});
};
