/**
 * aiserver.v1.MetricsService — indicator reporting service

 *
 * 4 methods:

 *   - ReportIncrement / ReportDecrement (unary) — Counter increment and decrement

 *   - ReportDistribution (unary) — distribution reporting

 *   - ReportGauge (unary) — Gauge indicator reporting

 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { MetricsService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(MetricsService, {});
};
