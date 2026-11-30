/**
 * aiserver.v1.HealthService — health check/heartbeat service

 *
 * 7 methods:

 *   - Ping (unary) — simple ping

 *   - PingAuth (unary) — authenticate ping

 *   - StreamBidi (bidi) — bidirectional streaming heartbeat (connection keepalive)

 *   - StreamBidiSSE/StreamBidiPoll — SSE/polling downgrade

 *   - StreamTimingTest (server_streaming) — latency test

 *   - ReportTimingTest (unary) — report latency test results

 *
 * Transport: agentBidiTransport (*.api5.cursor.sh)
 *   Without going through api2, register as fallback.

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { HealthService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(HealthService, {});
};
