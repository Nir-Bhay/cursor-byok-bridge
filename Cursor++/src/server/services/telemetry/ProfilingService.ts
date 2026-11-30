/**
 * aiserver.v1.ProfilingService — performance analysis reporting

 *
 * 1 method:

 *   - SubmitProfile (unary) — Submit profiling data

 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { ProfilingService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(ProfilingService, {});
};
