/**
 * aiserver.v1.InAppAdService — In-app advertising service

 *
 * 3 methods:

 *   - HasSeenAd (unary) — Check if the user has seen the specified ad (e.g. composer_1_5_launch_ad)

 *   - MarkAdAsSeen (unary) — mark an ad as read

 *   - ResetUserAdViews (unary) — Reset ad viewing history

 *
 * Transport: backendUrl (api2.cursor.sh)
 *
 * BYOK: Return hasSeen=true to skip all ads

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { InAppAdService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(InAppAdService, {
        hasSeenAd: async () => ({ hasSeen: true }),
        markAdAsSeen: async () => ({}),
    });
};
