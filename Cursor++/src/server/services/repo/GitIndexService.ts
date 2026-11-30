/**
 * aiserver.v1.GitIndexService — Git index service

 *
 * 6 methods:

 *   - GitIndexExchange, GitIndexRepoStatus — Git index exchange/status

 *   - GitIndexPushChanges, GitIndexGetTrackedRepos — push changes/get tracked repositories

 *   - GitIndexRegisterRepos, GitIndexUnregisterRepos — Register/unregister the warehouse

 *
 * Transport: repoTransport (repoBackendUrl, repo42.cursor.sh)
 *   Without going through api2, BYOK does not intercept. Register as fallback.

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { GitIndexService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(GitIndexService, {});
};
