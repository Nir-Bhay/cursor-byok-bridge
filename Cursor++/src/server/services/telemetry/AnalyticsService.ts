/**
 * aiserver.v1.AnalyticsService — Analytics/telemetry service

 *
 * 7 methods:

 *   - Batch (unary) — batch event reporting

 *   - BootstrapStatsig (unary) — Get Statsig feature flag configuration (239KB JSON)

 *   - TrackEvents (unary) — event tracking

 *   - TrackMachineEvents (unary) — machine-level events

 *   - SubmitClientLogBatch (unary) — client log batch submission

 *   - BatchNonAuth (unary) — Unauthenticated batch reporting

 *   - GetStatsigClientKey (unary) — Get Statsig client key

 *
 * Transport: backendUrl (api2.cursor.sh)
 *
 * BYOK: Batch returns empty confirmation, BootstrapStatsig returns empty configuration (all feature flags use default values)

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { AnalyticsService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(AnalyticsService, {
        batch: async () => ({}),
        bootstrapStatsig: async () => ({ config: '{}' }),
    });
};
