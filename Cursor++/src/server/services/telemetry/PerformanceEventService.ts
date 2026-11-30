/**
 * aiserver.v1.PerformanceEventService — performance event reporting

 *
 * 1 method:

 *   - SubmitPerformanceEvents (unary) — Submit performance events (start time, rendering delay, etc.)

 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { PerformanceEventService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(PerformanceEventService, {});
};
