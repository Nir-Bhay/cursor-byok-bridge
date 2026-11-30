/**
 * aiserver.v1.ChatRequestEventService — Reporting dialogue request events

 *
 * 1 method:

 *   - SubmitChatRequestEvents (unary) — Submit chat request events (delay, model, state, etc.)

 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { ChatRequestEventService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(ChatRequestEventService, {});
};
