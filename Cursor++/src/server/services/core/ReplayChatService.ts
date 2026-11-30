/**
 * aiserver.v1.ReplayChatService — Conversation replay service

 *
 * Only 1 method:

 *   - StreamReplayChat — for debugging, replay the entire conversation using historical conversationId

 *
 * Transport: backendUrl (api2.cursor.sh)
 * We do not implement any methods - the entire service is released to the official direct route through the routes.json whitelist.

 * Leave the registration empty here just to keep the services directory structure intact.

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { ReplayChatService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(ReplayChatService, {});
};
