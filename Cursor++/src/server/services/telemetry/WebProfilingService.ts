/**
 * aiserver.v1.WebProfilingService — Web-side performance analysis reporting

 *
 * 1 method:

 *   - SubmitInteractionWindow (unary) — Submit interaction window performance data

 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { WebProfilingService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(WebProfilingService, {});
};
