/**
 * aiserver.v1.TraceService — distributed tracing reporting

 *
 * 1 method:

 *   - SubmitSpans (unary) — Submit OpenTelemetry spans

 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { TraceService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(TraceService, {});
};
